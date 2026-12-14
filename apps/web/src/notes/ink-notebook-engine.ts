import {
  INK_PAGE_COORD_MAX_PT,
  INK_PAGE_COORD_MIN_PT,
  INK_PAGE_SCHEMA_VERSION,
  MAX_INK_PAGE_BYTES,
  MAX_INK_PAGE_STROKES,
  canonicalizeInkNotebookPoint,
  canonicalizeInkNotebookStroke,
  generateUlid,
  measureInkNotebookPageBytes,
  type InkNotebookPageData,
  type InkNotebookPoint,
  type InkNotebookSticker,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
  type InkNotebookTextBox,
  type InkNotebookTool,
} from '@pocketagent/protocol';
import { INK_COLOR_PALETTE } from './ink-engine.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Vector ink engine for PDF-backed
 * notebooks using Schema v2 absolute page coordinates (pt) with pressure, tilt,
 * and per-point timestamps.
 *
 * Reuses palette concepts and quadratic-ribbon geometry from `ink-engine.ts`
 * (PA-285) while adding:
 * - Two-layer Canvas 2D rendering (cached committed strokes + live/predicted top canvas)
 * - Coalesced + predicted PointerEvent sampling (`getCoalescedEvents` + `getPredictedEvents`)
 * - Whole-stroke eraser AND true partial eraser (geometric stroke splitting)
 * - Lasso selection -> move, resize, recolor, delete (with tombstones)
 * - Notebook-level undo / redo history that bumps `updatedAt` / `deletedAt` for sync
 * - Palm rejection & Pencil-always-writes vs finger-follows-link input routing
 */

export type NotebookTool =
  | 'hand'
  | 'pen'
  | 'highlighter'
  | 'stroke_eraser'
  | 'partial_eraser'
  | 'lasso'
  | 'text';

export type NotebookInkWidthPresetId = 'XS' | 'S' | 'M' | 'L';

export const NOTEBOOK_PEN_COLORS = [
  ...INK_COLOR_PALETTE.map((c) => ({ id: c.id, label: c.label, hex: c.hex })),
  { id: 'teal', label: 'Teal', hex: '#0d9488' },
  { id: 'brown', label: 'Sepia', hex: '#78350f' },
] as const;

export const NOTEBOOK_HIGHLIGHTER_COLORS = [
  { id: 'yellow', label: 'Yellow', hex: '#fde047' },
  { id: 'green', label: 'Mint', hex: '#86efac' },
  { id: 'blue', label: 'Sky', hex: '#93c5fd' },
  { id: 'pink', label: 'Rose', hex: '#f9a8d4' },
  { id: 'orange', label: 'Peach', hex: '#fdba74' },
  { id: 'purple', label: 'Lavender', hex: '#d8b4fe' },
] as const;

/**
 * Width presets in PDF points (pt), computed cleanly relative to a reference
 * US-Letter width (`612 pt`) so a `2048 pt` iPad planner gets proportionally
 * legible default stroke widths while still storing true absolute `widthPt`.
 */
export function notebookWidthPresetsForPage(
  tool: InkNotebookTool,
  pageWidthPt: number,
): Record<NotebookInkWidthPresetId, number> {
  const factor = Math.max(0.75, Math.min(3.5, (Number.isFinite(pageWidthPt) && pageWidthPt > 0 ? pageWidthPt : 612) / 612));
  const round1 = (v: number) => Math.round(v * factor * 10) / 10;
  if (tool === 'highlighter') {
    return {
      XS: round1(8),
      S: round1(14),
      M: round1(22),
      L: round1(34),
    };
  }
  return {
    XS: round1(1.0),
    S: round1(1.8),
    M: round1(3.0),
    L: round1(5.2),
  };
}

export const NOTEBOOK_DEFAULT_OPACITY: Record<InkNotebookTool, number> = {
  pen: 1,
  highlighter: 0.45,
};

export const DEFAULT_NOTEBOOK_RDP_EPSILON_PT = 0.35;
const CLIENT_PAGE_BYTE_BUDGET = MAX_INK_PAGE_BYTES - 1024;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function roundTo(v: number, decimals: number): number {
  const f = 10 ** decimals;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function createNotebookStrokeId(): string {
  return generateUlid();
}

export function createEmptyNotebookPage(
  page: number,
  widthPt: number,
  heightPt: number,
  nowIso = new Date().toISOString(),
): InkNotebookPageData {
  return {
    version: INK_PAGE_SCHEMA_VERSION,
    page,
    widthPt: roundTo(Math.max(1, widthPt), 2),
    heightPt: roundTo(Math.max(1, heightPt), 2),
    strokes: [],
    updatedAt: nowIso,
  };
}

// ---------------------------------------------------------------------------
// Input routing & palm rejection (Pencil always writes; finger follows links)

export type NotebookPointerAction = 'ink' | 'link_or_scroll' | 'ignore';

/**
 * Classifies how a pointer event should be routed on a notebook page:
 * - Stylus (`pen`) ALWAYS executes ink (pen / highlighter / eraser / lasso),
 *   even when toolbar is in `'hand'` mode — it never triggers PDF links.
 * - Touch (`touch`) follows links / scrolls / pinch-zooms when `touchDraw` is
 *   `false` (palm rejection / iPad mode) or when tool is `'hand'`.
 * - Mouse (`mouse`) follows links when tool is `'hand'` (or with Alt/Meta modifier),
 *   and executes ink tools otherwise (left button only).
 */
export function classifyNotebookPointerInput(opts: {
  pointerType: string;
  button?: number;
  tool: NotebookTool;
  touchDraw: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): NotebookPointerAction {
  const { pointerType, button, tool, touchDraw, altKey, metaKey } = opts;

  if (pointerType === 'mouse' && button !== undefined && button !== 0) {
    return 'ignore';
  }

  // Text tool: tapping/clicking with mouse, touch, or pen places a text box.
  if (tool === 'text') {
    return 'ink';
  }

  // Apple Pencil / stylus ALWAYS writes (never follows PDF links).
  if (pointerType === 'pen') {
    return 'ink';
  }

  if (pointerType === 'touch') {
    if (!touchDraw || tool === 'hand') {
      return 'link_or_scroll';
    }
    return 'ink';
  }

  // Desktop mouse: Hand tool or Alt/Meta+click follows PDF links; ink tools draw.
  if (tool === 'hand' || altKey || metaKey) {
    return 'link_or_scroll';
  }
  return 'ink';
}

/**
 * Determines whether a raw `touchstart`/`touchmove` event should call
 * `preventDefault()` on iPadOS Safari so Apple Pencil writes smoothly while
 * fingers continue to scroll, pinch-zoom, and tap links.
 */
export function shouldNotebookPreventTouch(opts: {
  tool: NotebookTool;
  touchDraw: boolean;
  touchCount: number;
  touchType?: string;
}): boolean {
  if (opts.tool === 'text') return false;
  if (opts.touchCount !== 1) return false;
  if (opts.touchType === 'stylus') return true;
  if (opts.touchDraw && opts.tool !== 'hand') return true;
  return false;
}

// ---------------------------------------------------------------------------
// PointerEvent sampling (coalesced + predicted events)

export interface PageBoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function clientToPagePt(
  clientX: number,
  clientY: number,
  rect: PageBoxRect,
  pageWidthPt: number,
  pageHeightPt: number,
): [number, number] {
  const w = rect.width > 0 ? rect.width : 1;
  const h = rect.height > 0 ? rect.height : 1;
  const xPt = clamp(((clientX - rect.left) / w) * pageWidthPt, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT);
  const yPt = clamp(((clientY - rect.top) / h) * pageHeightPt, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT);
  return [xPt, yPt];
}

function pointerEventToNotebookPoint(
  ev: PointerEvent,
  rect: PageBoxRect,
  pageWidthPt: number,
  pageHeightPt: number,
  strokeStartEpochMs: number,
  strokeStartPerfMs: number,
): InkNotebookPoint {
  const [xPt, yPt] = clientToPagePt(ev.clientX, ev.clientY, rect, pageWidthPt, pageHeightPt);
  const rawPressure = ev.pressure;
  const pressure =
    ev.pointerType === 'pen'
      ? Number.isFinite(rawPressure) && rawPressure > 0
        ? clamp(rawPressure, 0.01, 2)
        : 0.5
      : 0.5;
  const tiltX = ev.pointerType === 'pen' && Number.isFinite(ev.tiltX) ? clamp(ev.tiltX, -90, 90) : 0;
  const tiltY = ev.pointerType === 'pen' && Number.isFinite(ev.tiltY) ? clamp(ev.tiltY, -90, 90) : 0;
  const tOffsetMs = Number.isFinite(ev.timeStamp) && ev.timeStamp > 0
    ? Math.max(0, Math.round(ev.timeStamp - strokeStartPerfMs))
    : Math.max(0, Date.now() - strokeStartEpochMs);
  return [xPt, yPt, pressure, tiltX, tiltY, tOffsetMs];
}

/**
 * Extracts both committed coalesced samples (`getCoalescedEvents()`) and
 * speculative look-ahead samples (`getPredictedEvents()`) from a PointerEvent
 * for low-latency Apple Pencil rendering. Predicted points are rendered on the
 * live canvas only and NEVER committed to storage.
 *
 * iPadOS Safari (`WebKit`) can emit `getCoalescedEvents()` in non-monotonic or
 * reversed order within a frame; we sort chronologically by `timeStamp`, check
 * spatial continuity against `prevCommittedPoint` when timestamps tie, and drop
 * stale earlier-timestamp samples so strokes never zig-zag backward.
 */
export function extractNotebookPointerSamples(
  ev: PointerEvent,
  rect: PageBoxRect,
  pageWidthPt: number,
  pageHeightPt: number,
  strokeStartEpochMs: number,
  strokeStartPerfMs: number,
  prevCommittedPoint?: InkNotebookPoint | null,
): { coalesced: InkNotebookPoint[]; predicted: InkNotebookPoint[] } {
  const rawCoalesced =
    typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : null;
  let events: PointerEvent[] =
    rawCoalesced && rawCoalesced.length > 0 ? Array.from(rawCoalesced) : [ev];

  if (events.length > 1) {
    const withIdx = events.map((item, idx) => ({ item, idx }));
    withIdx.sort((a, b) => {
      const ta = Number.isFinite(a.item.timeStamp) ? a.item.timeStamp : 0;
      const tb = Number.isFinite(b.item.timeStamp) ? b.item.timeStamp : 0;
      return ta !== tb ? ta - tb : a.idx - b.idx;
    });
    events = withIdx.map((x) => x.item);
  }

  let coalesced = events.map((item) =>
    pointerEventToNotebookPoint(item, rect, pageWidthPt, pageHeightPt, strokeStartEpochMs, strokeStartPerfMs),
  );

  // If iPadOS Safari delivered equal-timestamp coalesced samples in reverse spatial
  // order, orient the batch so its start is closer to the previous committed point.
  if (prevCommittedPoint && coalesced.length > 1) {
    const first = coalesced[0]!;
    const last = coalesced[coalesced.length - 1]!;
    const sameTs = Math.abs(last[5] - first[5]) <= 1;
    if (sameTs) {
      const dFirst = Math.hypot(first[0] - prevCommittedPoint[0], first[1] - prevCommittedPoint[1]);
      const dLast = Math.hypot(last[0] - prevCommittedPoint[0], last[1] - prevCommittedPoint[1]);
      if (dFirst > dLast * 1.15 && dFirst > 0.5) {
        coalesced = coalesced.slice().reverse();
      }
    }
  }

  // Drop stale coalesced events whose timestamp precedes the previous committed point.
  if (prevCommittedPoint && prevCommittedPoint[5] > 0 && coalesced.length > 1) {
    const filtered = coalesced.filter((pt) => pt[5] >= prevCommittedPoint[5]);
    if (filtered.length > 0) {
      coalesced = filtered;
    }
  }

  const rawPredicted =
    typeof ev.getPredictedEvents === 'function' ? ev.getPredictedEvents() : null;
  const predicted =
    rawPredicted && rawPredicted.length > 0
      ? rawPredicted.map((item) =>
          pointerEventToNotebookPoint(item, rect, pageWidthPt, pageHeightPt, strokeStartEpochMs, strokeStartPerfMs),
        )
      : [];

  return { coalesced, predicted };
}

// ---------------------------------------------------------------------------
// RDP simplification, quantization & page size cap enforcement

function perpendicularDistPt(pt: InkNotebookPoint, a: InkNotebookPoint, b: InkNotebookPoint): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-10) {
    return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  }
  const t = clamp(((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq, 0, 1);
  return Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
}

/**
 * Ramer-Douglas-Peucker simplification in PDF points preserving pressure, tilt,
 * and per-point timestamps.
 */
export function simplifyNotebookPointsRdp(
  points: readonly InkNotebookPoint[],
  epsilonPt = DEFAULT_NOTEBOOK_RDP_EPSILON_PT,
): InkNotebookPoint[] {
  if (points.length <= 2 || epsilonPt <= 0) {
    return points.map(canonicalizeInkNotebookPoint);
  }

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    let maxDist = -1;
    let maxIdx = -1;
    const a = points[start]!;
    const b = points[end]!;
    for (let i = start + 1; i < end; i++) {
      const d = perpendicularDistPt(points[i]!, a, b);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > epsilonPt && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: InkNotebookPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) {
      out.push(canonicalizeInkNotebookPoint(points[i]!));
    }
  }
  return out;
}

export function simplifyAndQuantizeNotebookStroke(
  stroke: InkNotebookStroke,
  epsilonPt = DEFAULT_NOTEBOOK_RDP_EPSILON_PT,
): InkNotebookStroke {
  const simplified = simplifyNotebookPointsRdp(stroke.points, epsilonPt);
  return canonicalizeInkNotebookStroke({
    ...stroke,
    points: simplified.length > 0 ? simplified : [canonicalizeInkNotebookPoint(stroke.points[0]!)],
  });
}

export function enforceNotebookPageLimits(page: InkNotebookPageData): {
  page: InkNotebookPageData;
  droppedStrokeCount: number;
  simplified: boolean;
} {
  const droppedForCount = Math.max(0, page.strokes.length - MAX_INK_PAGE_STROKES);
  let next: InkNotebookPageData = {
    ...page,
    strokes: page.strokes.slice(-MAX_INK_PAGE_STROKES),
  };

  if (measureInkNotebookPageBytes(next) <= CLIENT_PAGE_BYTE_BUDGET) {
    return { page: next, droppedStrokeCount: droppedForCount, simplified: false };
  }

  for (const eps of [0.8, 1.5, 2.5, 4.0]) {
    next = {
      ...next,
      strokes: next.strokes.map((st) => simplifyAndQuantizeNotebookStroke(st, eps)),
    };
    if (measureInkNotebookPageBytes(next) <= CLIENT_PAGE_BYTE_BUDGET) {
      return { page: next, droppedStrokeCount: droppedForCount, simplified: true };
    }
  }

  const trimmed = [...next.strokes];
  let droppedForSize = 0;
  while (trimmed.length > 1 && measureInkNotebookPageBytes({ ...next, strokes: trimmed }) > CLIENT_PAGE_BYTE_BUDGET) {
    trimmed.shift();
    droppedForSize += 1;
  }
  return {
    page: { ...next, strokes: trimmed },
    droppedStrokeCount: droppedForCount + droppedForSize,
    simplified: true,
  };
}

// ---------------------------------------------------------------------------
// Pressure-variable ribbon polygon & Canvas 2D stroke rendering

/**
 * Computes the half-width (in PDF points) for a notebook stroke sample.
 *
 * Highlighters are strictly uniform width. Pen strokes intentionally keep a
 * tight, consistent body width (~0.88x..1.10x of `widthPt`) with no noisy
 * tilt-boost bulges so real iPad Apple Pencil handwriting stays crisp instead
 * of producing "sausage" width swings in the middle of a stroke; natural tip
 * tapering is applied smoothly along arc length in `buildNotebookRibbonOutlinePt`.
 */
export function notebookStrokeHalfWidthPt(
  tool: InkNotebookTool,
  widthPt: number,
  pressure: number,
  _tiltX = 0,
  _tiltY = 0,
): number {
  const baseHalf = Math.max(0.25, widthPt / 2);
  if (tool === 'highlighter') {
    return baseHalf;
  }
  const p = clamp(pressure, 0.05, 1);
  return baseHalf * (0.88 + 0.22 * p);
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

/**
 * Orders non-monotonic timestamps, strips short iPadOS Safari frame-boundary
 * backtrack glitches, deduplicates, and applies zero-phase, corner-preserving
 * position smoothing so strokes stay silky and never twist into ribbon pinches.
 */
function prepareCleanStrokePoints(
  stroke: Pick<InkNotebookStroke, 'tool' | 'widthPt' | 'points'>,
  extraPredictedPoints?: readonly InkNotebookPoint[],
): InkNotebookPoint[] {
  // 1. Combine committed + optional predicted points and stably restore chronological
  //    order when timestamps are present and out-of-order (heals Safari coalesced reversals).
  let combined: InkNotebookPoint[] = stroke.points.slice();
  if (extraPredictedPoints && extraPredictedPoints.length > 0) {
    combined = combined.concat(extraPredictedPoints);
  }
  if (combined.length > 2) {
    let hasTime = false;
    let outOfOrder = false;
    for (let i = 1; i < combined.length; i++) {
      const tPrev = combined[i - 1]![5];
      const tCur = combined[i]![5];
      if (tCur > 0 || tPrev > 0) hasTime = true;
      if (tCur < tPrev) outOfOrder = true;
    }
    if (hasTime && outOfOrder) {
      combined = combined
        .map((pt, idx) => ({ pt, idx }))
        .sort((a, b) => a.pt[5] - b.pt[5] || a.idx - b.idx)
        .map((x) => x.pt);
    }
  }

  const dedupMinDist =
    stroke.tool === 'highlighter'
      ? Math.max(1.2, stroke.widthPt * 0.14)
      : Math.max(0.55, stroke.widthPt * 0.24);
  const backtrackMaxDist = Math.max(8, stroke.widthPt * 2.5);

  const pts: InkNotebookPoint[] = [];
  for (const pt of combined) {
    const prev = pts[pts.length - 1];
    if (!prev) {
      pts.push([pt[0], pt[1], pt[2], pt[3], pt[4], pt[5]]);
      continue;
    }
    const d = Math.hypot(pt[0] - prev[0], pt[1] - prev[1]);
    if (d < dedupMinDist) continue;

    // Reject short backward micro-reversals (e.g. Safari frame-boundary coalesced backtrack)
    // that otherwise cause sharp zigzags and 180-degree ribbon inversions.
    if (pts.length >= 2 && d < backtrackMaxDist) {
      const prev2 = pts[pts.length - 2]!;
      const v1x = prev[0] - prev2[0];
      const v1y = prev[1] - prev2[1];
      const l1 = Math.hypot(v1x, v1y);
      const v2x = pt[0] - prev[0];
      const v2y = pt[1] - prev[1];
      if (l1 > 1e-6) {
        const dot = (v1x * v2x + v1y * v2y) / (l1 * d);
        if (dot < -0.55) {
          continue;
        }
      }
    }
    pts.push([pt[0], pt[1], pt[2], pt[3], pt[4], pt[5]]);
  }

  // For pen strokes, always retain the true last endpoint if it moved forward meaningfully
  // from the last kept point so the tip stays directly under the nib. For wide
  // highlighters, skip sub-threshold lift-off twitches that can flip end-cap tangents.
  if (stroke.tool !== 'highlighter') {
    const rawLast = combined[combined.length - 1];
    if (rawLast && pts.length > 0) {
      const tail = pts[pts.length - 1]!;
      const tailDist = Math.hypot(rawLast[0] - tail[0], rawLast[1] - tail[1]);
      if (tailDist >= 0.25 && tailDist < dedupMinDist) {
        let isBacktrack = false;
        if (pts.length >= 2) {
          const prev2 = pts[pts.length - 2]!;
          const v1x = tail[0] - prev2[0];
          const v1y = tail[1] - prev2[1];
          const l1 = Math.hypot(v1x, v1y);
          if (l1 > 1e-6) {
            const dot = (v1x * (rawLast[0] - tail[0]) + v1y * (rawLast[1] - tail[1])) / (l1 * tailDist);
            if (dot < -0.55) isBacktrack = true;
          }
        }
        if (!isBacktrack) {
          pts.push([rawLast[0], rawLast[1], rawLast[2], rawLast[3], rawLast[4], rawLast[5]]);
        }
      }
    }
  } else if (pts.length >= 3) {
    // Trim tiny backward micro-hooks at highlighter touch-down / lift-off that
    // otherwise invert start/end ribbon cap normals on wide strokes.
    const hookMaxLen = Math.max(3, stroke.widthPt * 0.4);
    const isBackwardHook = (a: InkNotebookPoint, b: InkNotebookPoint, c: InkNotebookPoint) => {
      const d1x = b[0] - a[0];
      const d1y = b[1] - a[1];
      const d2x = c[0] - b[0];
      const d2y = c[1] - b[1];
      const l1 = Math.hypot(d1x, d1y);
      const l2 = Math.hypot(d2x, d2y);
      if (l1 > hookMaxLen || l1 < 1e-6 || l2 < 1e-6) return false;
      return (d1x * d2x + d1y * d2y) / (l1 * l2) < -0.2;
    };
    while (pts.length >= 3 && isBackwardHook(pts[0]!, pts[1]!, pts[2]!)) {
      pts.shift();
    }
    while (
      pts.length >= 3 &&
      isBackwardHook(pts[pts.length - 1]!, pts[pts.length - 2]!, pts[pts.length - 3]!)
    ) {
      pts.pop();
    }
  }

  if (pts.length <= 2) return pts;

  // 2 passes of corner-preserving, displacement-capped Laplacian smoothing on interior points.
  // Zero spatial lag (symmetric [0.25, 0.5, 0.25]) and skips sharp intentional corners.
  const maxShift = stroke.tool === 'highlighter'
    ? Math.min(1.8, stroke.widthPt * 0.2)
    : Math.min(0.9, stroke.widthPt * 0.3);

  for (let pass = 0; pass < 2; pass++) {
    const nextCoords: Array<[number, number]> = pts.map((p) => [p[0], p[1]]);
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = pts[i - 1]!;
      const cur = pts[i]!;
      const next = pts[i + 1]!;
      const v1x = cur[0] - prev[0];
      const v1y = cur[1] - prev[1];
      const v2x = next[0] - cur[0];
      const v2y = next[1] - cur[1];
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-6 || l2 < 1e-6) continue;

      // Preserve sharp corners (< ~78 deg) such as snapped polygons or crisp letter vertices.
      const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (dot < 0.2) continue;

      const avgX = 0.25 * prev[0] + 0.5 * cur[0] + 0.25 * next[0];
      const avgY = 0.25 * prev[1] + 0.5 * cur[1] + 0.25 * next[1];
      let sx = avgX - cur[0];
      let sy = avgY - cur[1];
      const sLen = Math.hypot(sx, sy);
      if (sLen > maxShift && sLen > 1e-6) {
        const k = maxShift / sLen;
        sx *= k;
        sy *= k;
      }
      nextCoords[i] = [cur[0] + sx, cur[1] + sy];
    }
    for (let i = 1; i < pts.length - 1; i++) {
      pts[i]![0] = nextCoords[i]![0];
      pts[i]![1] = nextCoords[i]![1];
    }
  }

  return pts;
}

const CAP_ARC_OFFSETS: readonly number[] = [
  Math.PI / 3,
  Math.PI / 6,
  0,
  -Math.PI / 6,
  -Math.PI / 3,
];

/**
 * Builds the closed ribbon outline polygon in absolute PDF points (top-left origin).
 * Shared by Canvas 2D live/committed rendering AND vector PDF export!
 */
export function buildNotebookRibbonOutlinePt(
  stroke: Pick<InkNotebookStroke, 'tool' | 'widthPt' | 'points'>,
  extraPredictedPoints?: readonly InkNotebookPoint[],
): Array<[number, number]> {
  const totalInputLen = stroke.points.length + (extraPredictedPoints?.length ?? 0);
  if (totalInputLen === 0) return [];

  const pts = prepareCleanStrokePoints(stroke, extraPredictedPoints);

  if (pts.length <= 1) {
    const p0 = pts[0] ?? stroke.points[0]!;
    const r = notebookStrokeHalfWidthPt(stroke.tool, stroke.widthPt, p0[2], p0[3], p0[4]);
    const circle: Array<[number, number]> = [];
    const steps = 12;
    for (let i = 0; i < steps; i++) {
      const ang = (i / steps) * Math.PI * 2;
      circle.push([p0[0] + Math.cos(ang) * r, p0[1] + Math.sin(ang) * r]);
    }
    return circle;
  }

  // Compute cumulative arc length along the cleaned stroke.
  const cumLen: number[] = new Array(pts.length);
  cumLen[0] = 0;
  for (let i = 1; i < pts.length; i++) {
    cumLen[i] = cumLen[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  const totalLen = cumLen[pts.length - 1]!;

  // Compute low-pass-smoothed per-vertex half-widths so mid-stroke width is silky & uniform.
  let halfWidths: number[] = pts.map((p) =>
    notebookStrokeHalfWidthPt(stroke.tool, stroke.widthPt, p[2], p[3], p[4]),
  );

  if (stroke.tool !== 'highlighter' && halfWidths.length > 2) {
    // 3 symmetric passes of [0.25, 0.5, 0.25] eliminate rapid Apple Pencil pressure ripples.
    for (let pass = 0; pass < 3; pass++) {
      const smoothed = halfWidths.slice();
      for (let i = 1; i < halfWidths.length - 1; i++) {
        smoothed[i] = 0.25 * halfWidths[i - 1]! + 0.5 * halfWidths[i]! + 0.25 * halfWidths[i + 1]!;
      }
      halfWidths = smoothed;
    }

    // Subtle natural taper at entry/exit tips only (never in the middle body, and skipped
    // for short dots/marks or closed loops such as snapped circles/rectangles).
    const firstPt = pts[0]!;
    const lastPt = pts[pts.length - 1]!;
    const isClosedLoop =
      totalLen > stroke.widthPt * 8 &&
      Math.hypot(lastPt[0] - firstPt[0], lastPt[1] - firstPt[1]) < stroke.widthPt * 2.5;
    if (!isClosedLoop && totalLen > stroke.widthPt * 3.5) {
      const startTaperLen = Math.min(totalLen * 0.14, Math.max(2.5, stroke.widthPt * 2.2));
      const endTaperLen = Math.min(totalLen * 0.18, Math.max(3.5, stroke.widthPt * 3.0));
      for (let i = 0; i < pts.length; i++) {
        const s = cumLen[i]!;
        const distFromEnd = totalLen - s;
        let factor = 1;
        if (s < startTaperLen && startTaperLen > 1e-6) {
          factor *= 0.72 + 0.28 * smoothstep01(s / startTaperLen);
        }
        if (distFromEnd < endTaperLen && endTaperLen > 1e-6) {
          factor *= 0.58 + 0.42 * smoothstep01(distFromEnd / endTaperLen);
        }
        halfWidths[i] = Math.max(0.22, halfWidths[i]! * factor);
      }
    }
  }

  const left: Array<[number, number]> = [];
  const right: Array<[number, number]> = [];

  for (let i = 0; i < pts.length; i++) {
    const cur = pts[i]!;
    let dx = 1;
    let dy = 0;

    if (i === 0) {
      const next = pts[1]!;
      const len = Math.hypot(next[0] - cur[0], next[1] - cur[1]);
      if (len >= 1e-6) {
        dx = (next[0] - cur[0]) / len;
        dy = (next[1] - cur[1]) / len;
      }
    } else if (i === pts.length - 1) {
      const prev = pts[i - 1]!;
      const len = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
      if (len >= 1e-6) {
        dx = (cur[0] - prev[0]) / len;
        dy = (cur[1] - prev[1]) / len;
      }
    } else {
      // Angle-bisector unit tangent so uneven RDP spacing never skews the normal.
      const prev = pts[i - 1]!;
      const next = pts[i + 1]!;
      const d1x = cur[0] - prev[0];
      const d1y = cur[1] - prev[1];
      const d2x = next[0] - cur[0];
      const d2y = next[1] - cur[1];
      const l1 = Math.hypot(d1x, d1y);
      const l2 = Math.hypot(d2x, d2y);
      const u1x = l1 >= 1e-6 ? d1x / l1 : 0;
      const u1y = l1 >= 1e-6 ? d1y / l1 : 0;
      const u2x = l2 >= 1e-6 ? d2x / l2 : 0;
      const u2y = l2 >= 1e-6 ? d2y / l2 : 0;
      const bx = u1x + u2x;
      const by = u1y + u2y;
      const bLen = Math.hypot(bx, by);
      if (bLen >= 1e-4) {
        dx = bx / bLen;
        dy = by / bLen;
      } else if (l1 >= 1e-6) {
        dx = u1x;
        dy = u1y;
      }
    }

    const nx = -dy;
    const ny = dx;
    const hw = halfWidths[i]!;
    left.push([cur[0] + nx * hw, cur[1] + ny * hw]);
    right.push([cur[0] - nx * hw, cur[1] - ny * hw]);
  }

  // Semicircular start & end caps with non-crossing winding:
  // `left` lies at `tangent + pi/2`, `right` lies at `tangent - pi/2`.
  // Polygon order is `[...left, ...endCap, ...right.reverse(), ...startCap]`, so:
  // - `endCap` sweeps from `eAngle + pi/2` (left[last]) down to `eAngle - pi/2` (right[last])
  // - `startCap` sweeps from `sAngle + pi/2` (right[0]) down to `sAngle - pi/2` (left[0])
  const first = pts[0]!;
  const second = pts[1]!;
  const sAngle = Math.atan2(first[1] - second[1], first[0] - second[0]);
  const sRad = halfWidths[0]!;
  const startCap: Array<[number, number]> = CAP_ARC_OFFSETS.map((off) => [
    first[0] + Math.cos(sAngle + off) * sRad,
    first[1] + Math.sin(sAngle + off) * sRad,
  ]);

  const last = pts[pts.length - 1]!;
  const prevLast = pts[pts.length - 2]!;
  const eAngle = Math.atan2(last[1] - prevLast[1], last[0] - prevLast[0]);
  const eRad = halfWidths[pts.length - 1]!;
  const endCap: Array<[number, number]> = CAP_ARC_OFFSETS.map((off) => [
    last[0] + Math.cos(eAngle + off) * eRad,
    last[1] + Math.sin(eAngle + off) * eRad,
  ]);

  return [...left, ...endCap, ...right.reverse(), ...startCap];
}

/**
 * Draws a single stroke onto a Canvas 2D context scaled from PDF points by `scale`.
 *
 * - Highlighters use a single native Canvas 2D round-capped stroked quadratic
 *   centerline with `multiply` compositing for flawless rounded ends and zero
 *   double-alpha or self-intersection artifacts.
 * - Opaque pen strokes use round-capped variable-width quadratic centerline
 *   segments with uniform smoothed body width and smoothstep tip taper at entry
 *   and exit ends only, making ribbon twists / mid-stroke "sausage" pinches
 *   mathematically impossible even on tight bends or noisy Safari stylus input.
 */
export function drawNotebookStrokeOnCanvas(
  ctx: CanvasRenderingContext2D,
  stroke: Pick<InkNotebookStroke, 'tool' | 'color' | 'widthPt' | 'opacity' | 'points'>,
  scale: number,
  extraPredictedPoints?: readonly InkNotebookPoint[],
): void {
  const totalInputLen = stroke.points.length + (extraPredictedPoints?.length ?? 0);
  if (totalInputLen === 0) return;

  const alpha = clamp(stroke.opacity, 0.05, 1);

  if (stroke.tool === 'highlighter') {
    const pts = prepareCleanStrokePoints(stroke, extraPredictedPoints);
    if (pts.length === 0) return;

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.globalCompositeOperation = 'multiply';
    const lw = Math.max(0.5, stroke.widthPt) * scale;

    if (pts.length === 1) {
      ctx.fillStyle = stroke.color;
      ctx.beginPath();
      ctx.arc(pts[0]![0] * scale, pts[0]![1] * scale, lw / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = lw;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(pts[0]![0] * scale, pts[0]![1] * scale);
      if (pts.length === 2) {
        ctx.lineTo(pts[1]![0] * scale, pts[1]![1] * scale);
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const cur = pts[i]!;
          const next = pts[i + 1]!;
          const midX = ((cur[0] + next[0]) / 2) * scale;
          const midY = ((cur[1] + next[1]) / 2) * scale;
          ctx.quadraticCurveTo(cur[0] * scale, cur[1] * scale, midX, midY);
        }
        const last = pts[pts.length - 1]!;
        ctx.lineTo(last[0] * scale, last[1] * scale);
      }
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // Opaque pen strokes: twist-proof round-capped quadratic centerline with gentle tip taper.
  if (alpha >= 0.99) {
    const pts = prepareCleanStrokePoints(stroke, extraPredictedPoints);
    if (pts.length === 0) return;

    ctx.save();
    ctx.globalAlpha = 1;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (pts.length === 1) {
      const r = notebookStrokeHalfWidthPt('pen', stroke.widthPt, pts[0]![2]) * scale;
      ctx.beginPath();
      ctx.arc(pts[0]![0] * scale, pts[0]![1] * scale, Math.max(0.5, r), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    const cumLen: number[] = new Array(pts.length);
    cumLen[0] = 0;
    for (let i = 1; i < pts.length; i++) {
      cumLen[i] = cumLen[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
    }
    const totalLen = cumLen[pts.length - 1]!;

    // Uniform smoothed body width (2 * halfWidth), 3-pass symmetric low-pass filtered.
    let widthsPt: number[] = pts.map(
      (p) => 2 * notebookStrokeHalfWidthPt('pen', stroke.widthPt, p[2], p[3], p[4]),
    );
    if (widthsPt.length > 2) {
      for (let pass = 0; pass < 3; pass++) {
        const smoothed = widthsPt.slice();
        for (let i = 1; i < widthsPt.length - 1; i++) {
          smoothed[i] = 0.25 * widthsPt[i - 1]! + 0.5 * widthsPt[i]! + 0.25 * widthsPt[i + 1]!;
        }
        widthsPt = smoothed;
      }
    }

    const firstPt = pts[0]!;
    const lastPt = pts[pts.length - 1]!;
    const isClosedLoop =
      totalLen > stroke.widthPt * 8 &&
      Math.hypot(lastPt[0] - firstPt[0], lastPt[1] - firstPt[1]) < stroke.widthPt * 2.5;
    const doTaper = !isClosedLoop && totalLen > stroke.widthPt * 3.5;
    const startTaperLen = Math.min(totalLen * 0.14, Math.max(2.5, stroke.widthPt * 2.2));
    const endTaperLen = Math.min(totalLen * 0.18, Math.max(3.5, stroke.widthPt * 3.0));

    const widthPxAtS = (s: number, baseWPt: number): number => {
      let f = 1;
      if (doTaper) {
        if (s < startTaperLen && startTaperLen > 1e-6) {
          f *= 0.68 + 0.32 * smoothstep01(s / startTaperLen);
        }
        const rem = totalLen - s;
        if (rem < endTaperLen && endTaperLen > 1e-6) {
          f *= 0.52 + 0.48 * smoothstep01(rem / endTaperLen);
        }
      }
      return Math.max(0.5, baseWPt * f * scale);
    };

    const drawQuadSegment = (
      x0: number,
      y0: number,
      cx: number,
      cy: number,
      x1: number,
      y1: number,
      s0: number,
      s1: number,
      w0: number,
      w1: number,
    ) => {
      const segLen = Math.hypot(x1 - x0, y1 - y0);
      const inTaper = doTaper && (s0 < startTaperLen || totalLen - s1 < endTaperLen);
      if (!inTaper && Math.abs(w1 - w0) * scale < 0.35) {
        ctx.lineWidth = Math.max(0.5, ((w0 + w1) / 2) * scale);
        ctx.beginPath();
        ctx.moveTo(x0 * scale, y0 * scale);
        ctx.quadraticCurveTo(cx * scale, cy * scale, x1 * scale, y1 * scale);
        ctx.stroke();
        return;
      }
      const steps = Math.max(2, Math.min(8, Math.ceil(segLen / Math.max(1.2, stroke.widthPt * 0.4))));
      let px = x0 * scale;
      let py = y0 * scale;
      for (let k = 1; k <= steps; k++) {
        const t = k / steps;
        const omt = 1 - t;
        const nx = (omt * omt * x0 + 2 * omt * t * cx + t * t * x1) * scale;
        const ny = (omt * omt * y0 + 2 * omt * t * cy + t * t * y1) * scale;
        const midRatio = (k - 0.5) / steps;
        const sMid = s0 + (s1 - s0) * midRatio;
        const baseW = w0 + (w1 - w0) * midRatio;
        ctx.lineWidth = widthPxAtS(sMid, baseW);
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(nx, ny);
        ctx.stroke();
        px = nx;
        py = ny;
      }
    };

    if (pts.length === 2) {
      drawQuadSegment(
        pts[0]![0],
        pts[0]![1],
        (pts[0]![0] + pts[1]![0]) / 2,
        (pts[0]![1] + pts[1]![1]) / 2,
        pts[1]![0],
        pts[1]![1],
        0,
        totalLen,
        widthsPt[0]!,
        widthsPt[1]!,
      );
    } else {
      const m0x = (pts[0]![0] + pts[1]![0]) / 2;
      const m0y = (pts[0]![1] + pts[1]![1]) / 2;
      drawQuadSegment(
        pts[0]![0],
        pts[0]![1],
        (pts[0]![0] + m0x) / 2,
        (pts[0]![1] + m0y) / 2,
        m0x,
        m0y,
        cumLen[0]!,
        (cumLen[0]! + cumLen[1]!) / 2,
        widthsPt[0]!,
        (widthsPt[0]! + widthsPt[1]!) / 2,
      );

      for (let i = 1; i < pts.length - 1; i++) {
        const ax = (pts[i - 1]![0] + pts[i]![0]) / 2;
        const ay = (pts[i - 1]![1] + pts[i]![1]) / 2;
        const bx = (pts[i]![0] + pts[i + 1]![0]) / 2;
        const by = (pts[i]![1] + pts[i + 1]![1]) / 2;
        drawQuadSegment(
          ax,
          ay,
          pts[i]![0],
          pts[i]![1],
          bx,
          by,
          (cumLen[i - 1]! + cumLen[i]!) / 2,
          (cumLen[i]! + cumLen[i + 1]!) / 2,
          (widthsPt[i - 1]! + widthsPt[i]!) / 2,
          (widthsPt[i]! + widthsPt[i + 1]!) / 2,
        );
      }

      const n = pts.length;
      const mlX = (pts[n - 2]![0] + pts[n - 1]![0]) / 2;
      const mlY = (pts[n - 2]![1] + pts[n - 1]![1]) / 2;
      drawQuadSegment(
        mlX,
        mlY,
        (mlX + pts[n - 1]![0]) / 2,
        (mlY + pts[n - 1]![1]) / 2,
        pts[n - 1]![0],
        pts[n - 1]![1],
        (cumLen[n - 2]! + cumLen[n - 1]!) / 2,
        totalLen,
        (widthsPt[n - 2]! + widthsPt[n - 1]!) / 2,
        widthsPt[n - 1]!,
      );
    }

    ctx.restore();
    return;
  }

  // Fallback for translucent non-highlighter strokes: single filled outline avoids alpha overlap.
  const outline = buildNotebookRibbonOutlinePt(stroke, extraPredictedPoints);
  if (outline.length === 0) return;

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = stroke.color;

  ctx.beginPath();
  if (outline.length === 1) {
    ctx.arc(outline[0]![0] * scale, outline[0]![1] * scale, Math.max(0.5, (stroke.widthPt / 2) * scale), 0, Math.PI * 2);
  } else {
    const first = outline[0]!;
    const last = outline[outline.length - 1]!;
    ctx.moveTo(((first[0] + last[0]) / 2) * scale, ((first[1] + last[1]) / 2) * scale);
    for (let i = 0; i < outline.length; i++) {
      const cur = outline[i]!;
      const next = outline[(i + 1) % outline.length]!;
      const midX = ((cur[0] + next[0]) / 2) * scale;
      const midY = ((cur[1] + next[1]) / 2) * scale;
      ctx.quadraticCurveTo(cur[0] * scale, cur[1] * scale, midX, midY);
    }
    ctx.closePath();
  }
  ctx.fill();
  ctx.restore();
}

export function renderNotebookStrokesToCanvas(
  ctx: CanvasRenderingContext2D,
  strokes: readonly InkNotebookStroke[],
  scale: number,
  opts?: { skipIds?: ReadonlySet<string> },
): void {
  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i]!;
    if (opts?.skipIds?.has(s.id)) continue;
    drawNotebookStrokeOnCanvas(ctx, s, scale);
  }
}

// ---------------------------------------------------------------------------
// Whole-stroke eraser & Partial eraser (geometric stroke splitting)

function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-10) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return (px - cx) ** 2 + (py - cy) ** 2;
}

function segmentToSegmentDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  // Check endpoints to opposite segments first, plus crossing check.
  const d1 = distToSegmentSq(ax, ay, cx, cy, dx, dy);
  const d2 = distToSegmentSq(bx, by, cx, cy, dx, dy);
  const d3 = distToSegmentSq(cx, cy, ax, ay, bx, by);
  const d4 = distToSegmentSq(dx, dy, ax, ay, bx, by);
  const minEnd = Math.min(d1, d2, d3, d4);
  if (minEnd <= 1e-10) return 0;

  // Proper segment intersection check
  const cross = (ux: number, uy: number, vx: number, vy: number) => ux * vy - uy * vx;
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = cross(rX, rY, sX, sY);
  if (Math.abs(denom) > 1e-10) {
    const t = cross(cx - ax, cy - ay, sX, sY) / denom;
    const u = cross(cx - ax, cy - ay, rX, rY) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return minEnd;
}

export function hitTestNotebookStroke(
  stroke: InkNotebookStroke,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eraserRadiusPt: number,
): boolean {
  if (stroke.points.length === 0) return false;
  const hitR = eraserRadiusPt + stroke.widthPt / 2;
  const hitSq = hitR * hitR;

  if (stroke.points.length === 1) {
    const p = stroke.points[0]!;
    return distToSegmentSq(p[0], p[1], ax, ay, bx, by) <= hitSq;
  }

  for (let i = 1; i < stroke.points.length; i++) {
    const p0 = stroke.points[i - 1]!;
    const p1 = stroke.points[i]!;
    if (segmentToSegmentDistSq(p0[0], p0[1], p1[0], p1[1], ax, ay, bx, by) <= hitSq) {
      return true;
    }
  }
  return false;
}

export interface NotebookEraseResult {
  changed: boolean;
  strokes: InkNotebookStroke[];
  tombstones: InkNotebookStrokeTombstone[];
}

/**
 * Whole-stroke eraser: removes every stroke touched by the eraser segment
 * `(ax, ay) -> (bx, by)` and records tombstones `{ id, deletedAt }` for git sync.
 */
export function applyNotebookStrokeErase(
  strokes: readonly InkNotebookStroke[],
  tombstones: readonly InkNotebookStrokeTombstone[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eraserRadiusPt: number,
  nowIso = new Date().toISOString(),
): NotebookEraseResult {
  const nextStrokes: InkNotebookStroke[] = [];
  const addedTombstones: InkNotebookStrokeTombstone[] = [];
  for (const s of strokes) {
    if (hitTestNotebookStroke(s, ax, ay, bx, by, eraserRadiusPt)) {
      addedTombstones.push({ id: s.id, deletedAt: nowIso });
    } else {
      nextStrokes.push(s);
    }
  }
  if (addedTombstones.length === 0) {
    return { changed: false, strokes: [...strokes], tombstones: [...tombstones] };
  }
  return {
    changed: true,
    strokes: nextStrokes,
    tombstones: mergeTombstoneLists(tombstones, addedTombstones),
  };
}

function interpolateNotebookPoint(
  a: InkNotebookPoint,
  b: InkNotebookPoint,
  t: number,
): InkNotebookPoint {
  const u = clamp(t, 0, 1);
  return canonicalizeInkNotebookPoint([
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    a[2] + (b[2] - a[2]) * u,
    a[3] + (b[3] - a[3]) * u,
    a[4] + (b[4] - a[4]) * u,
    a[5] + (b[5] - a[5]) * u,
  ]);
}

function circleSegmentErasedInterval(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  radius: number,
): [number, number] | null {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - cx;
  const fy = ay - cy;
  const rSq = radius * radius;
  const a = dx * dx + dy * dy;
  if (a <= 1e-10) {
    return fx * fx + fy * fy <= rSq ? [0, 1] : null;
  }
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - rSq;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t1 = (-b - sqrtD) / (2 * a);
  const t2 = (-b + sqrtD) / (2 * a);
  const lo = Math.max(0, t1);
  const hi = Math.min(1, t2);
  return hi > lo + 1e-6 || (lo === 0 && hi === 0 && c <= 0) ? [lo, hi] : null;
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length <= 1) return intervals;
  intervals.sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i]!;
    const last = out[out.length - 1]!;
    if (cur[0] <= last[1] + 1e-5) {
      last[1] = Math.max(last[1], cur[1]);
    } else {
      out.push([cur[0], cur[1]]);
    }
  }
  return out;
}

function subtractIntervalsFromUnit(erased: Array<[number, number]>): Array<[number, number]> {
  if (erased.length === 0) return [[0, 1]];
  const merged = mergeIntervals(erased);
  const kept: Array<[number, number]> = [];
  let cursor = 0;
  for (const [lo, hi] of merged) {
    if (lo > cursor + 1e-5) {
      kept.push([cursor, lo]);
    }
    cursor = Math.max(cursor, hi);
  }
  if (cursor < 1 - 1e-5) {
    kept.push([cursor, 1]);
  }
  return kept;
}

function polylineLengthPt(points: readonly InkNotebookPoint[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i]![0] - points[i - 1]![0], points[i]![1] - points[i - 1]![1]);
  }
  return len;
}

/**
 * Splits a single stroke against an eraser capsule swept from `(ex0, ey0)` to
 * `(ex1, ey1)` with radius `eraserRadiusPt`.
 *
 * - Untouched stroke -> `{ erased: false, replacements: [stroke] }`
 * - Fully erased stroke -> `{ erased: true, replacements: [] }`
 * - Partially erased / split stroke -> `{ erased: true, replacements: [newStroke1, ...] }`
 *   (new strokes get fresh ULIDs while preserving `createdAt` z-order; caller
 *   emits a tombstone for the original `stroke.id`).
 */
export function splitStrokeByEraserSegment(
  stroke: InkNotebookStroke,
  ex0: number,
  ey0: number,
  ex1: number,
  ey1: number,
  eraserRadiusPt: number,
  nowIso = new Date().toISOString(),
  idFactory: () => string = createNotebookStrokeId,
): { erased: boolean; replacements: InkNotebookStroke[] } {
  const radius = Math.max(1, eraserRadiusPt);
  const pts = stroke.points;
  if (pts.length === 0) return { erased: false, replacements: [] };

  // Quick bounding-box rejection against the swept eraser capsule.
  const eMinX = Math.min(ex0, ex1) - radius;
  const eMaxX = Math.max(ex0, ex1) + radius;
  const eMinY = Math.min(ey0, ey1) - radius;
  const eMaxY = Math.max(ey0, ey1) + radius;

  let sMinX = Infinity;
  let sMaxX = -Infinity;
  let sMinY = Infinity;
  let sMaxY = -Infinity;
  for (const p of pts) {
    if (p[0] < sMinX) sMinX = p[0];
    if (p[0] > sMaxX) sMaxX = p[0];
    if (p[1] < sMinY) sMinY = p[1];
    if (p[1] > sMaxY) sMaxY = p[1];
  }
  if (sMaxX < eMinX || sMinX > eMaxX || sMaxY < eMinY || sMinY > eMaxY) {
    return { erased: false, replacements: [stroke] };
  }

  if (pts.length === 1) {
    const p = pts[0]!;
    if (distToSegmentSq(p[0], p[1], ex0, ey0, ex1, ey1) <= radius * radius) {
      return { erased: true, replacements: [] };
    }
    return { erased: false, replacements: [stroke] };
  }

  // Discretize the swept eraser capsule into overlapping circles spaced by `0.35 * radius`.
  const swipeLen = Math.hypot(ex1 - ex0, ey1 - ey0);
  const steps = Math.max(1, Math.min(64, Math.ceil(swipeLen / (radius * 0.35))));
  const circles: Array<[number, number]> = [];
  for (let s = 0; s <= steps; s++) {
    const u = steps === 0 ? 0 : s / steps;
    circles.push([ex0 + (ex1 - ex0) * u, ey0 + (ey1 - ey0) * u]);
  }

  let anyErased = false;
  const pieces: InkNotebookPoint[][] = [];
  let current: InkNotebookPoint[] | null = null;

  const flushCurrent = () => {
    if (current && current.length >= 2 && polylineLengthPt(current) >= 0.4) {
      pieces.push(current);
    }
    current = null;
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const erasedIntervals: Array<[number, number]> = [];
    for (const [cx, cy] of circles) {
      const iv = circleSegmentErasedInterval(a[0], a[1], b[0], b[1], cx, cy, radius);
      if (iv) erasedIntervals.push(iv);
    }

    if (erasedIntervals.length === 0) {
      if (!current) {
        current = [canonicalizeInkNotebookPoint(a), canonicalizeInkNotebookPoint(b)];
      } else {
        current.push(canonicalizeInkNotebookPoint(b));
      }
      continue;
    }

    anyErased = true;
    const kept = subtractIntervalsFromUnit(erasedIntervals);
    if (kept.length === 0) {
      flushCurrent();
      continue;
    }

    for (const [tStart, tEnd] of kept) {
      const startPt = tStart <= 1e-5 ? canonicalizeInkNotebookPoint(a) : interpolateNotebookPoint(a, b, tStart);
      const endPt = tEnd >= 1 - 1e-5 ? canonicalizeInkNotebookPoint(b) : interpolateNotebookPoint(a, b, tEnd);

      if (tStart <= 1e-5 && current) {
        current.push(endPt);
      } else {
        flushCurrent();
        current = [startPt, endPt];
      }
      if (tEnd < 1 - 1e-5) {
        flushCurrent();
      }
    }
  }
  flushCurrent();

  if (!anyErased) {
    return { erased: false, replacements: [stroke] };
  }

  const replacements: InkNotebookStroke[] = pieces.map((piecePts) =>
    canonicalizeInkNotebookStroke({
      id: idFactory(),
      tool: stroke.tool,
      color: stroke.color,
      widthPt: stroke.widthPt,
      opacity: stroke.opacity,
      createdAt: stroke.createdAt,
      updatedAt: nowIso,
      points: piecePts,
    }),
  );

  return { erased: true, replacements };
}

/**
 * Partial eraser across an entire page: splits any intersected strokes into
 * surviving segments with fresh IDs and tombstones the replaced stroke IDs.
 */
export function applyNotebookPartialErase(
  strokes: readonly InkNotebookStroke[],
  tombstones: readonly InkNotebookStrokeTombstone[],
  ex0: number,
  ey0: number,
  ex1: number,
  ey1: number,
  eraserRadiusPt: number,
  nowIso = new Date().toISOString(),
  idFactory: () => string = createNotebookStrokeId,
): NotebookEraseResult {
  const nextStrokes: InkNotebookStroke[] = [];
  const addedTombstones: InkNotebookStrokeTombstone[] = [];
  let changed = false;

  for (const s of strokes) {
    const res = splitStrokeByEraserSegment(s, ex0, ey0, ex1, ey1, eraserRadiusPt, nowIso, idFactory);
    if (res.erased) {
      changed = true;
      addedTombstones.push({ id: s.id, deletedAt: nowIso });
      for (const rep of res.replacements) {
        nextStrokes.push(rep);
      }
    } else {
      nextStrokes.push(s);
    }
  }

  if (!changed) {
    return { changed: false, strokes: [...strokes], tombstones: [...tombstones] };
  }
  return {
    changed: true,
    strokes: nextStrokes,
    tombstones: mergeTombstoneLists(tombstones, addedTombstones),
  };
}

export function mergeTombstoneLists(
  existing: readonly InkNotebookStrokeTombstone[],
  added: readonly InkNotebookStrokeTombstone[],
): InkNotebookStrokeTombstone[] {
  const byId = new Map<string, InkNotebookStrokeTombstone>();
  for (const t of existing) byId.set(t.id, t);
  for (const t of added) {
    const prev = byId.get(t.id);
    if (!prev || Date.parse(t.deletedAt) >= Date.parse(prev.deletedAt)) {
      byId.set(t.id, t);
    }
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// Lasso selection: hit test, bounds, move, resize, recolor, delete

export interface StrokeBoundsPt {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

/** Ray-casting point-in-polygon test in 2D PDF points. */
export function pointInPolygonPt(
  x: number,
  y: number,
  polygon: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]![0];
    const yi = polygon[i]![1];
    const xj = polygon[j]![0];
    const yj = polygon[j]![1];
    const intersects =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * Returns IDs of strokes that have at least one sample point or segment midpoint
 * inside the closed lasso polygon.
 */
export function findStrokesInLasso(
  strokes: readonly InkNotebookStroke[],
  polygon: ReadonlyArray<readonly [number, number]>,
): string[] {
  if (polygon.length < 3) return [];
  let pMinX = Infinity;
  let pMaxX = -Infinity;
  let pMinY = Infinity;
  let pMaxY = -Infinity;
  for (const [x, y] of polygon) {
    if (x < pMinX) pMinX = x;
    if (x > pMaxX) pMaxX = x;
    if (y < pMinY) pMinY = y;
    if (y > pMaxY) pMaxY = y;
  }

  const selected: string[] = [];
  for (const s of strokes) {
    let hit = false;
    for (let i = 0; i < s.points.length; i++) {
      const p = s.points[i]!;
      if (p[0] >= pMinX && p[0] <= pMaxX && p[1] >= pMinY && p[1] <= pMaxY) {
        if (pointInPolygonPt(p[0], p[1], polygon)) {
          hit = true;
          break;
        }
      }
      if (i > 0) {
        const prev = s.points[i - 1]!;
        const mx = (prev[0] + p[0]) / 2;
        const my = (prev[1] + p[1]) / 2;
        if (mx >= pMinX && mx <= pMaxX && my >= pMinY && my <= pMaxY && pointInPolygonPt(mx, my, polygon)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) selected.push(s.id);
  }
  return selected;
}

export function computeStrokesBounds(
  strokes: readonly InkNotebookStroke[],
  selectedIds: ReadonlySet<string>,
): StrokeBoundsPt | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;

  for (const s of strokes) {
    if (!selectedIds.has(s.id)) continue;
    const pad = s.widthPt / 2;
    for (const p of s.points) {
      if (p[0] - pad < minX) minX = p[0] - pad;
      if (p[0] + pad > maxX) maxX = p[0] + pad;
      if (p[1] - pad < minY) minY = p[1] - pad;
      if (p[1] + pad > maxY) maxY = p[1] + pad;
      count += 1;
    }
  }
  if (count === 0) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}

export function translateSelectedStrokes(
  strokes: readonly InkNotebookStroke[],
  selectedIds: ReadonlySet<string>,
  dxPt: number,
  dyPt: number,
  nowIso = new Date().toISOString(),
): InkNotebookStroke[] {
  if (selectedIds.size === 0 || (Math.abs(dxPt) < 1e-4 && Math.abs(dyPt) < 1e-4)) {
    return [...strokes];
  }
  return strokes.map((s) => {
    if (!selectedIds.has(s.id)) return s;
    return canonicalizeInkNotebookStroke({
      ...s,
      updatedAt: nowIso,
      points: s.points.map((p) => [
        clamp(p[0] + dxPt, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        clamp(p[1] + dyPt, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        p[2],
        p[3],
        p[4],
        p[5],
      ]),
    });
  });
}

export function scaleSelectedStrokes(
  strokes: readonly InkNotebookStroke[],
  selectedIds: ReadonlySet<string>,
  fromBounds: StrokeBoundsPt,
  toBounds: StrokeBoundsPt,
  nowIso = new Date().toISOString(),
): InkNotebookStroke[] {
  if (selectedIds.size === 0) return [...strokes];
  const srcW = Math.max(1, fromBounds.width);
  const srcH = Math.max(1, fromBounds.height);
  const dstW = Math.max(4, toBounds.width);
  const dstH = Math.max(4, toBounds.height);
  const sx = dstW / srcW;
  const sy = dstH / srcH;
  const widthScale = Math.sqrt(sx * sy);

  return strokes.map((s) => {
    if (!selectedIds.has(s.id)) return s;
    return canonicalizeInkNotebookStroke({
      ...s,
      widthPt: clamp(s.widthPt * widthScale, 0.5, 256),
      updatedAt: nowIso,
      points: s.points.map((p) => [
        clamp(toBounds.minX + (p[0] - fromBounds.minX) * sx, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        clamp(toBounds.minY + (p[1] - fromBounds.minY) * sy, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT),
        p[2],
        p[3],
        p[4],
        p[5],
      ]),
    });
  });
}

export function recolorSelectedStrokes(
  strokes: readonly InkNotebookStroke[],
  selectedIds: ReadonlySet<string>,
  color: string,
  nowIso = new Date().toISOString(),
): InkNotebookStroke[] {
  if (selectedIds.size === 0) return [...strokes];
  const hex = color.toLowerCase();
  return strokes.map((s) =>
    selectedIds.has(s.id)
      ? canonicalizeInkNotebookStroke({ ...s, color: hex, updatedAt: nowIso })
      : s,
  );
}

export function deleteSelectedStrokes(
  strokes: readonly InkNotebookStroke[],
  tombstones: readonly InkNotebookStrokeTombstone[],
  selectedIds: ReadonlySet<string>,
  nowIso = new Date().toISOString(),
): NotebookEraseResult {
  if (selectedIds.size === 0) {
    return { changed: false, strokes: [...strokes], tombstones: [...tombstones] };
  }
  const nextStrokes: InkNotebookStroke[] = [];
  const added: InkNotebookStrokeTombstone[] = [];
  for (const s of strokes) {
    if (selectedIds.has(s.id)) {
      added.push({ id: s.id, deletedAt: nowIso });
    } else {
      nextStrokes.push(s);
    }
  }
  if (added.length === 0) {
    return { changed: false, strokes: [...strokes], tombstones: [...tombstones] };
  }
  return {
    changed: true,
    strokes: nextStrokes,
    tombstones: mergeTombstoneLists(tombstones, added),
  };
}

// ---------------------------------------------------------------------------
// Notebook-level Undo / Redo History (sync-safe timestamp bumping)

export interface NotebookPageSnapshot {
  strokes: InkNotebookStroke[];
  stickers?: InkNotebookSticker[];
  textBoxes?: InkNotebookTextBox[];
  tombstones: InkNotebookStrokeTombstone[];
  stickerTombstones?: InkNotebookStrokeTombstone[];
  textBoxTombstones?: InkNotebookStrokeTombstone[];
}

export interface NotebookUndoEntry {
  page: number;
  pageKey?: string;
  before: NotebookPageSnapshot;
  after: NotebookPageSnapshot;
}

export interface NotebookUndoHistory {
  undoStack: NotebookUndoEntry[];
  redoStack: NotebookUndoEntry[];
  maxEntries: number;
}

function cloneSnapshot(snap: NotebookPageSnapshot): NotebookPageSnapshot {
  return {
    strokes: snap.strokes.map((s) => ({ ...s, points: s.points.map((p) => [...p] as InkNotebookPoint) })),
    ...(snap.stickers ? { stickers: snap.stickers.map((st) => ({ ...st })) } : {}),
    ...(snap.textBoxes ? { textBoxes: snap.textBoxes.map((tb) => ({ ...tb })) } : {}),
    tombstones: snap.tombstones.map((t) => ({ ...t })),
    ...(snap.stickerTombstones ? { stickerTombstones: snap.stickerTombstones.map((t) => ({ ...t })) } : {}),
    ...(snap.textBoxTombstones ? { textBoxTombstones: snap.textBoxTombstones.map((t) => ({ ...t })) } : {}),
  };
}

export function createNotebookUndoHistory(maxEntries = 100): NotebookUndoHistory {
  return { undoStack: [], redoStack: [], maxEntries };
}

export function pushNotebookUndoEntry(
  history: NotebookUndoHistory,
  entry: NotebookUndoEntry,
): { canUndo: boolean; canRedo: boolean } {
  history.undoStack.push({
    page: entry.page,
    ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
    before: cloneSnapshot(entry.before),
    after: cloneSnapshot(entry.after),
  });
  if (history.undoStack.length > history.maxEntries) {
    history.undoStack.shift();
  }
  history.redoStack = [];
  return { canUndo: history.undoStack.length > 0, canRedo: false };
}

/**
 * Reconciles `target` snapshot against `current` snapshot when applying an undo
 * or redo so that:
 * - Strokes restored by undo/redo get a fresh `updatedAt = nowIso` (beating any
 *   older tombstone that may already have synced to another clone).
 * - Strokes removed by undo/redo get a fresh tombstone `{ id, deletedAt: nowIso }`.
 */
function buildSyncSafeRestoredSnapshot(
  current: NotebookPageSnapshot,
  target: NotebookPageSnapshot,
  nowIso: string,
): NotebookPageSnapshot {
  const curStrokeById = new Map(current.strokes.map((s) => [s.id, s]));
  const targetStrokeIds = new Set(target.strokes.map((s) => s.id));

  const nextStrokes = target.strokes.map((s) => {
    const existing = curStrokeById.get(s.id);
    if (existing && JSON.stringify(existing) === JSON.stringify(s)) {
      return existing;
    }
    return canonicalizeInkNotebookStroke({ ...s, updatedAt: nowIso });
  });

  const curStickerById = new Map((current.stickers ?? []).map((st) => [st.id, st]));
  const targetStickers = target.stickers ?? [];
  const targetStickerIds = new Set(targetStickers.map((st) => st.id));
  const nextStickers = targetStickers.map((st) => {
    const existing = curStickerById.get(st.id);
    if (existing && JSON.stringify(existing) === JSON.stringify(st)) return existing;
    return { ...st, updatedAt: nowIso };
  });

  const curTbById = new Map((current.textBoxes ?? []).map((tb) => [tb.id, tb]));
  const targetTbs = target.textBoxes ?? [];
  const targetTbIds = new Set(targetTbs.map((tb) => tb.id));
  const nextTextBoxes = targetTbs.map((tb) => {
    const existing = curTbById.get(tb.id);
    if (existing && JSON.stringify(existing) === JSON.stringify(tb)) return existing;
    return { ...tb, updatedAt: nowIso };
  });

  const extraStrokeTombstones: InkNotebookStrokeTombstone[] = [];
  for (const s of current.strokes) {
    if (!targetStrokeIds.has(s.id)) extraStrokeTombstones.push({ id: s.id, deletedAt: nowIso });
  }
  const extraStickerTombstones: InkNotebookStrokeTombstone[] = [];
  for (const st of current.stickers ?? []) {
    if (!targetStickerIds.has(st.id)) extraStickerTombstones.push({ id: st.id, deletedAt: nowIso });
  }
  const extraTextBoxTombstones: InkNotebookStrokeTombstone[] = [];
  for (const tb of current.textBoxes ?? []) {
    if (!targetTbIds.has(tb.id)) extraTextBoxTombstones.push({ id: tb.id, deletedAt: nowIso });
  }

  const survivingTombstones = mergeTombstoneLists(
    [...current.tombstones, ...target.tombstones],
    extraStrokeTombstones,
  ).filter((t) => !targetStrokeIds.has(t.id));

  const survivingStickerTombstones = mergeTombstoneLists(
    [...(current.stickerTombstones ?? []), ...(target.stickerTombstones ?? [])],
    extraStickerTombstones,
  ).filter((t) => !targetStickerIds.has(t.id));

  const survivingTextBoxTombstones = mergeTombstoneLists(
    [...(current.textBoxTombstones ?? []), ...(target.textBoxTombstones ?? [])],
    extraTextBoxTombstones,
  ).filter((t) => !targetTbIds.has(t.id));

  return {
    strokes: nextStrokes,
    ...(current.stickers !== undefined || target.stickers !== undefined ? { stickers: nextStickers } : {}),
    ...(current.textBoxes !== undefined || target.textBoxes !== undefined ? { textBoxes: nextTextBoxes } : {}),
    tombstones: survivingTombstones,
    ...(survivingStickerTombstones.length > 0 ? { stickerTombstones: survivingStickerTombstones } : {}),
    ...(survivingTextBoxTombstones.length > 0 ? { textBoxTombstones: survivingTextBoxTombstones } : {}),
  };
}

export function applyNotebookUndo(
  history: NotebookUndoHistory,
  getCurrentSnapshot: (page: number, pageKey?: string) => NotebookPageSnapshot,
  nowIso = new Date().toISOString(),
): { page: number; pageKey?: string; snapshot: NotebookPageSnapshot; canUndo: boolean; canRedo: boolean } | null {
  const entry = history.undoStack.pop();
  if (!entry) return null;
  const current = getCurrentSnapshot(entry.page, entry.pageKey);
  const restored = buildSyncSafeRestoredSnapshot(current, entry.before, nowIso);
  history.redoStack.push({
    page: entry.page,
    ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
    before: cloneSnapshot(restored),
    after: cloneSnapshot(current),
  });
  return {
    page: entry.page,
    ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
    snapshot: restored,
    canUndo: history.undoStack.length > 0,
    canRedo: history.redoStack.length > 0,
  };
}

export function applyNotebookRedo(
  history: NotebookUndoHistory,
  getCurrentSnapshot: (page: number, pageKey?: string) => NotebookPageSnapshot,
  nowIso = new Date().toISOString(),
): { page: number; pageKey?: string; snapshot: NotebookPageSnapshot; canUndo: boolean; canRedo: boolean } | null {
  const entry = history.redoStack.pop();
  if (!entry) return null;
  const current = getCurrentSnapshot(entry.page, entry.pageKey);
  const restored = buildSyncSafeRestoredSnapshot(current, entry.after, nowIso);
  history.undoStack.push({
    page: entry.page,
    ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
    before: cloneSnapshot(current),
    after: cloneSnapshot(restored),
  });
  return {
    page: entry.page,
    ...(entry.pageKey ? { pageKey: entry.pageKey } : {}),
    snapshot: restored,
    canUndo: history.undoStack.length > 0,
    canRedo: history.redoStack.length > 0,
  };
}
