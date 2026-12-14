import {
  MAX_INK_DATA_BYTES,
  MAX_INK_STROKES,
  type NoteAnnotationInkData,
  type NoteAnnotationInkMode,
  type NoteAnnotationInkPoint,
  type NoteAnnotationInkStroke,
  type NoteAnnotationInkTool,
} from '@pocketagent/protocol';

/**
 * PA-285 (Epic PA-280, Notes Annotations 5/5; ported from IQB IN-109 `ink-engine.ts`):
 * Pure vector ink engine, RDP simplification & quantization, pressure-variable
 * ribbon SVG path builder, block fingerprint matcher (`<heading>:<tag>:<hash8>`),
 * >25% width-mismatch detector, vault-image detection (`![[image]]` / Markdown
 * images resolved to vault download URLs), and offscreen PNG rasterizer for
 * Vault AI Chat inline image export (PA-136 path).
 */

export const BLOCK_ELEMENT_SELECTOR = 'p, li, blockquote, pre, table, div.md-math-block';
export const WIDTH_MISMATCH_THRESHOLD = 0.25;
export const DEFAULT_RDP_EPSILON_PX = 1.1;

/** Reserve small byte headroom for server-stamped `updatedAt` + trailing newline. */
const CLIENT_INK_BYTE_BUDGET = MAX_INK_DATA_BYTES - 64;

export type InkWidthPreset = 'S' | 'M' | 'L';

export const INK_COLOR_PALETTE = [
  { id: 'black', label: 'Ink Black', hex: '#0f172a', highlightColor: 'yellow' as const },
  { id: 'red', label: 'Red', hex: '#ef4444', highlightColor: 'pink' as const },
  { id: 'blue', label: 'Blue', hex: '#2563eb', highlightColor: 'blue' as const },
  { id: 'green', label: 'Green', hex: '#16a34a', highlightColor: 'green' as const },
  { id: 'orange', label: 'Orange', hex: '#f97316', highlightColor: 'yellow' as const },
  { id: 'purple', label: 'Purple', hex: '#7c3aed', highlightColor: 'purple' as const },
] as const;

export const INK_WIDTH_PRESETS: Record<NoteAnnotationInkTool, Record<InkWidthPreset, number>> = {
  pen: { S: 2, M: 3.5, L: 6 },
  highlighter: { S: 12, M: 20, L: 30 },
};

export const INK_DEFAULT_OPACITY: Record<NoteAnnotationInkTool, number> = {
  pen: 1,
  highlighter: 0.34,
};

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function createInkStrokeId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `st_${Date.now().toString(36)}_${rand}`;
}

export function createEmptyInkData(
  mode: NoteAnnotationInkMode,
  refWidth = 640,
  refHeight = 240,
): NoteAnnotationInkData {
  return {
    version: 1,
    mode,
    refWidth: Math.max(1, Math.round(refWidth)),
    refHeight: Math.max(1, Math.round(refHeight)),
    strokes: [],
  };
}

// ---------------------------------------------------------------------------
// Coordinate transforms

export function pixelToNormalized(
  px: number,
  py: number,
  width: number,
  height: number,
  clampRange = false,
): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return [0, 0];
  }
  const nx = px / width;
  const ny = py / height;
  if (clampRange) {
    return [clamp(nx, 0, 1), clamp(ny, 0, 1)];
  }
  return [clamp(nx, -1, 2), clamp(ny, -1, 2)];
}

export function normalizedToPixel(
  nx: number,
  ny: number,
  width: number,
  height: number,
): [number, number] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return [0, 0];
  }
  return [nx * width, ny * height];
}

// ---------------------------------------------------------------------------
// RDP simplification, quantization & size cap enforcement

function perpendicularDistance(
  pt: NoteAnnotationInkPoint,
  a: NoteAnnotationInkPoint,
  b: NoteAnnotationInkPoint,
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  }
  const t = clamp(((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq, 0, 1);
  const projX = a[0] + t * dx;
  const projY = a[1] + t * dy;
  return Math.hypot(pt[0] - projX, pt[1] - projY);
}

/**
 * Ramer-Douglas-Peucker polyline simplification preserving endpoints and point pressures.
 */
export function simplifyPointsRdp(
  points: readonly NoteAnnotationInkPoint[],
  epsilon: number,
): NoteAnnotationInkPoint[] {
  if (points.length <= 2 || epsilon <= 0) {
    return points.map((p) => [p[0], p[1], p[2]]);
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
      const d = perpendicularDistance(points[i]!, a, b);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > epsilon && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: NoteAnnotationInkPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) {
      const p = points[i]!;
      out.push([p[0], p[1], p[2]]);
    }
  }
  return out;
}

export function quantizePoint(
  pt: NoteAnnotationInkPoint,
  coordDecimals = 4,
  pressureDecimals = 3,
): NoteAnnotationInkPoint {
  return [
    roundTo(clamp(pt[0], -1, 2), coordDecimals),
    roundTo(clamp(pt[1], -1, 2), coordDecimals),
    roundTo(clamp(pt[2], 0, 2), pressureDecimals),
  ];
}

export function simplifyAndQuantizeStroke(
  stroke: NoteAnnotationInkStroke,
  refWidth: number,
  refHeight: number,
  epsilonPx = DEFAULT_RDP_EPSILON_PX,
): NoteAnnotationInkStroke {
  const safeW = Math.max(1, refWidth);
  const safeH = Math.max(1, refHeight);
  const pixelPts: NoteAnnotationInkPoint[] = stroke.points.map(([nx, ny, p]) => [
    nx * safeW,
    ny * safeH,
    p,
  ]);
  const simplifiedPx = simplifyPointsRdp(pixelPts, epsilonPx);
  const normalizedPts = simplifiedPx.map(([px, py, p]) =>
    quantizePoint([px / safeW, py / safeH, p]),
  );
  return {
    ...stroke,
    width: roundTo(clamp(stroke.width, 0.5, 128), 2),
    opacity: roundTo(clamp(stroke.opacity, 0.05, 1), 3),
    points:
      normalizedPts.length > 0
        ? normalizedPts
        : [quantizePoint(stroke.points[0] ?? [0, 0, 0.5])],
  };
}

export function measureInkDataBytes(inkData: NoteAnnotationInkData): number {
  return new TextEncoder().encode(JSON.stringify(inkData)).byteLength;
}

export interface EnforceInkLimitsResult {
  inkData: NoteAnnotationInkData;
  /** Number of oldest strokes trimmed due to the 500-stroke or 100 KB cap. */
  droppedStrokeCount: number;
  /** Why strokes were dropped, or null when all strokes were retained. */
  dropReason: 'stroke_limit' | 'size_limit' | 'both' | null;
  /** True when progressive RDP simplification tightened strokes to fit within 100 KB. */
  simplified: boolean;
}

/**
 * Enforces the `<= 500` strokes and `<= 100 KB` serialized JSON caps, progressively
 * tightening RDP simplification if a large multi-stroke drawing approaches 100 KB,
 * and reports whether any oldest strokes had to be dropped so the UI can warn the user.
 */
export function enforceInkLimitsWithReport(
  inkData: NoteAnnotationInkData,
): EnforceInkLimitsResult {
  const droppedForCount = Math.max(0, inkData.strokes.length - MAX_INK_STROKES);
  let next: NoteAnnotationInkData = {
    version: 1,
    mode: inkData.mode,
    refWidth: Math.max(1, Math.round(inkData.refWidth)),
    refHeight: Math.max(1, Math.round(inkData.refHeight)),
    strokes: inkData.strokes.slice(-MAX_INK_STROKES),
  };

  if (measureInkDataBytes(next) <= CLIENT_INK_BYTE_BUDGET) {
    return {
      inkData: next,
      droppedStrokeCount: droppedForCount,
      dropReason: droppedForCount > 0 ? 'stroke_limit' : null,
      simplified: false,
    };
  }

  for (const eps of [2.0, 3.5, 6.0, 10.0]) {
    next = {
      ...next,
      strokes: next.strokes.map((st) =>
        simplifyAndQuantizeStroke(st, next.refWidth, next.refHeight, eps),
      ),
    };
    if (measureInkDataBytes(next) <= CLIENT_INK_BYTE_BUDGET) {
      return {
        inkData: next,
        droppedStrokeCount: droppedForCount,
        dropReason: droppedForCount > 0 ? 'stroke_limit' : null,
        simplified: true,
      };
    }
  }

  // Last resort: drop oldest strokes until within byte cap
  const trimmed = [...next.strokes];
  let droppedForSize = 0;
  while (
    trimmed.length > 1 &&
    measureInkDataBytes({ ...next, strokes: trimmed }) > CLIENT_INK_BYTE_BUDGET
  ) {
    trimmed.shift();
    droppedForSize += 1;
  }
  const droppedStrokeCount = droppedForCount + droppedForSize;
  const dropReason =
    droppedForCount > 0 && droppedForSize > 0
      ? 'both'
      : droppedForSize > 0
        ? 'size_limit'
        : droppedForCount > 0
          ? 'stroke_limit'
          : null;
  return {
    inkData: { ...next, strokes: trimmed },
    droppedStrokeCount,
    dropReason,
    simplified: true,
  };
}

/**
 * Enforces the `<= 500` strokes and `<= 100 KB` serialized JSON caps, progressively
 * tightening RDP simplification if a large multi-stroke drawing approaches 100 KB.
 */
export function enforceInkLimits(inkData: NoteAnnotationInkData): NoteAnnotationInkData {
  return enforceInkLimitsWithReport(inkData).inkData;
}

// ---------------------------------------------------------------------------
// Pressure-variable SVG ribbon path generation

function strokeHalfWidth(stroke: NoteAnnotationInkStroke, pressure: number): number {
  const baseHalf = Math.max(0.4, stroke.width / 2);
  if (stroke.tool === 'highlighter') {
    return baseHalf;
  }
  const p = clamp(pressure, 0.05, 1);
  return baseHalf * (0.88 + 0.22 * p);
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

const CAP_ARC_OFFSETS: readonly number[] = [
  Math.PI / 3,
  Math.PI / 6,
  0,
  -Math.PI / 6,
  -Math.PI / 3,
];

/**
 * Computes left/right ribbon vertices in pixel coordinates `(refWidth x refHeight)`.
 */
export function buildRibbonOutlinePixels(
  stroke: NoteAnnotationInkStroke,
  refWidth: number,
  refHeight: number,
): Array<[number, number]> {
  const safeW = Math.max(1, refWidth);
  const safeH = Math.max(1, refHeight);
  const rawPts = stroke.points;
  if (rawPts.length === 0) return [];

  // Deduplicate near-identical consecutive points & drop short backward micro-reversals
  const dedupMinDist = stroke.tool === 'highlighter' ? Math.max(1.2, stroke.width * 0.14) : Math.max(0.55, stroke.width * 0.24);
  const backtrackMaxDist = Math.max(8, stroke.width * 2.5);
  const pts: Array<[number, number, number]> = [];
  for (const [nx, ny, pr] of rawPts) {
    const px = nx * safeW;
    const py = ny * safeH;
    const prev = pts[pts.length - 1];
    if (!prev) {
      pts.push([px, py, pr]);
      continue;
    }
    const d = Math.hypot(px - prev[0], py - prev[1]);
    if (d < dedupMinDist) continue;
    if (pts.length >= 2 && d < backtrackMaxDist) {
      const prev2 = pts[pts.length - 2]!;
      const v1x = prev[0] - prev2[0];
      const v1y = prev[1] - prev2[1];
      const l1 = Math.hypot(v1x, v1y);
      if (l1 > 1e-6 && ((v1x * (px - prev[0]) + v1y * (py - prev[1])) / (l1 * d)) < -0.55) {
        continue;
      }
    }
    pts.push([px, py, pr]);
  }

  if (pts.length <= 1) {
    const firstRaw = rawPts[0]!;
    const [cx, cy, p] = pts[0] ?? [firstRaw[0] * safeW, firstRaw[1] * safeH, firstRaw[2]];
    const r = strokeHalfWidth(stroke, p);
    const circlePts: Array<[number, number]> = [];
    const steps = 10;
    for (let i = 0; i < steps; i++) {
      const ang = (i / steps) * Math.PI * 2;
      circlePts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
    }
    return circlePts;
  }

  // Zero-phase corner-preserving position smoothing for interior samples
  if (pts.length > 2) {
    const maxShift = stroke.tool === 'highlighter'
      ? Math.min(2.0, stroke.width * 0.2)
      : Math.min(0.8, stroke.width * 0.25);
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
        if ((v1x * v2x + v1y * v2y) / (l1 * l2) < 0.2) continue;
        let sx = 0.25 * prev[0] + 0.5 * cur[0] + 0.25 * next[0] - cur[0];
        let sy = 0.25 * prev[1] + 0.5 * cur[1] + 0.25 * next[1] - cur[1];
        const sLen = Math.hypot(sx, sy);
        if (sLen > maxShift && sLen > 1e-6) {
          sx *= maxShift / sLen;
          sy *= maxShift / sLen;
        }
        nextCoords[i] = [cur[0] + sx, cur[1] + sy];
      }
      for (let i = 1; i < pts.length - 1; i++) {
        pts[i]![0] = nextCoords[i]![0];
        pts[i]![1] = nextCoords[i]![1];
      }
    }
  }

  const cumLen: number[] = new Array(pts.length);
  cumLen[0] = 0;
  for (let i = 1; i < pts.length; i++) {
    cumLen[i] = cumLen[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  }
  const totalLen = cumLen[pts.length - 1]!;

  let halfWidths: number[] = pts.map((p) => strokeHalfWidth(stroke, p[2]));
  if (stroke.tool !== 'highlighter' && halfWidths.length > 2) {
    for (let pass = 0; pass < 3; pass++) {
      const smoothed = halfWidths.slice();
      for (let i = 1; i < halfWidths.length - 1; i++) {
        smoothed[i] = 0.25 * halfWidths[i - 1]! + 0.5 * halfWidths[i]! + 0.25 * halfWidths[i + 1]!;
      }
      halfWidths = smoothed;
    }
    const firstPt = pts[0]!;
    const lastPt = pts[pts.length - 1]!;
    const isClosedLoop =
      totalLen > stroke.width * 8 &&
      Math.hypot(lastPt[0] - firstPt[0], lastPt[1] - firstPt[1]) < stroke.width * 2.5;
    if (!isClosedLoop && totalLen > stroke.width * 3.5) {
      const startTaperLen = Math.min(totalLen * 0.14, Math.max(3, stroke.width * 2.2));
      const endTaperLen = Math.min(totalLen * 0.18, Math.max(4, stroke.width * 3.0));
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
        halfWidths[i] = Math.max(0.3, halfWidths[i]! * factor);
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

  // Semicircular start & end caps with non-crossing winding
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
 * Generates a closed smooth quadratic SVG `<path d="..." />` for one stroke.
 * When `outputSpace === 'normalized'`, divides pixel outline coordinates by
 * `(refWidth, refHeight)` so the path renders cleanly inside `viewBox="0 0 1 1"`
 * without aspect-ratio stroke distortion.
 */
export function buildInkStrokeSvgPath(
  stroke: NoteAnnotationInkStroke,
  refWidth: number,
  refHeight: number,
  outputSpace: 'normalized' | 'pixel' = 'normalized',
): string {
  const safeW = Math.max(1, refWidth);
  const safeH = Math.max(1, refHeight);
  const outline = buildRibbonOutlinePixels(stroke, safeW, safeH);
  if (outline.length === 0) return '';

  const sx = outputSpace === 'normalized' ? 1 / safeW : 1;
  const sy = outputSpace === 'normalized' ? 1 / safeH : 1;
  const dec = outputSpace === 'normalized' ? 5 : 2;
  const fmt = (x: number, y: number) => `${roundTo(x * sx, dec)},${roundTo(y * sy, dec)}`;

  if (outline.length === 1) {
    return `M ${fmt(outline[0]![0], outline[0]![1])} Z`;
  }

  const first = outline[0]!;
  const last = outline[outline.length - 1]!;
  const firstMidX = (first[0] + last[0]) / 2;
  const firstMidY = (first[1] + last[1]) / 2;
  const parts: string[] = [`M ${fmt(firstMidX, firstMidY)}`];

  for (let i = 0; i < outline.length; i++) {
    const cur = outline[i]!;
    const next = outline[(i + 1) % outline.length]!;
    const midX = (cur[0] + next[0]) / 2;
    const midY = (cur[1] + next[1]) / 2;
    parts.push(`Q ${fmt(cur[0], cur[1])} ${fmt(midX, midY)}`);
  }

  parts.push('Z');
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Stroke hit-testing for stroke eraser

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
  if (lenSq <= 1e-8) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

export function hitTestInkStroke(
  stroke: NoteAnnotationInkStroke,
  nx: number,
  ny: number,
  refWidth: number,
  refHeight: number,
  eraserRadiusPx = 12,
): boolean {
  if (stroke.points.length === 0) return false;
  const safeW = Math.max(1, refWidth);
  const safeH = Math.max(1, refHeight);
  const px = nx * safeW;
  const py = ny * safeH;
  const hitRadius = eraserRadiusPx + stroke.width / 2;
  const hitSq = hitRadius * hitRadius;

  if (stroke.points.length === 1) {
    const sx = stroke.points[0]![0] * safeW;
    const sy = stroke.points[0]![1] * safeH;
    return (px - sx) ** 2 + (py - sy) ** 2 <= hitSq;
  }

  for (let i = 1; i < stroke.points.length; i++) {
    const [ax, ay] = stroke.points[i - 1]!;
    const [bx, by] = stroke.points[i]!;
    if (distToSegmentSq(px, py, ax * safeW, ay * safeH, bx * safeW, by * safeH) <= hitSq) {
      return true;
    }
  }
  return false;
}

export function findHitStrokeIndex(
  strokes: readonly NoteAnnotationInkStroke[],
  nx: number,
  ny: number,
  refWidth: number,
  refHeight: number,
  eraserRadiusPx = 12,
): number {
  for (let i = strokes.length - 1; i >= 0; i--) {
    if (hitTestInkStroke(strokes[i]!, nx, ny, refWidth, refHeight, eraserRadiusPx)) {
      return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Block fingerprint builder & matcher + width-mismatch detector

export interface BlockDescriptor {
  headingAnchor: string | null;
  tagName: string;
  textContent: string;
}

export function fnv1aHash8(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function normalizeBlockTextForHash(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}

export function buildBlockFingerprint(
  headingAnchor: string | null | undefined,
  tagName: string,
  textContent: string,
): string {
  const heading = (headingAnchor || '').trim();
  const tag = tagName.trim().toLowerCase();
  const hash = fnv1aHash8(normalizeBlockTextForHash(textContent));
  return `${heading}:${tag}:${hash}`;
}

export function parseBlockFingerprint(
  targetRef: string,
): { headingAnchor: string; tag: string; hash: string } | null {
  const lastColon = targetRef.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const secondLast = targetRef.lastIndexOf(':', lastColon - 1);
  if (secondLast < 0) return null;
  const headingAnchor = targetRef.slice(0, secondLast);
  const tag = targetRef.slice(secondLast + 1, lastColon).toLowerCase();
  const hash = targetRef.slice(lastColon + 1).toLowerCase();
  if (!tag || !/^[0-9a-f]{8}$/.test(hash)) return null;
  return { headingAnchor, tag, hash };
}

export function matchBlockFingerprint(
  blocks: readonly BlockDescriptor[],
  targetRef: string,
): number {
  const parsed = parseBlockFingerprint(targetRef);
  if (!parsed) return -1;

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const fp = buildBlockFingerprint(b.headingAnchor, b.tagName, b.textContent);
    if (fp === targetRef) return i;
  }

  // Fallback if heading id changed: match same tag + content hash
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (
      b.tagName.trim().toLowerCase() === parsed.tag &&
      fnv1aHash8(normalizeBlockTextForHash(b.textContent)) === parsed.hash
    ) {
      return i;
    }
  }

  return -1;
}

export function isWidthMismatch(
  curWidth: number,
  refWidth: number,
  threshold = WIDTH_MISMATCH_THRESHOLD,
): boolean {
  if (!Number.isFinite(curWidth) || !Number.isFinite(refWidth) || curWidth <= 0 || refWidth <= 0) {
    return false;
  }
  return Math.abs(curWidth - refWidth) / refWidth > threshold;
}

// ---------------------------------------------------------------------------
// DOM block & vault diagram target resolution

const TARGET_BLOCK_TAGS = new Set(['P', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE']);

const NON_CONTENT_CONTAINER_CLASSES = [
  'note-embed-excalidraw',
  'note-embed-canvas',
  'note-embed-note',
  'notes-block-view-host',
  'notes-properties-card',
  'dg-mermaid-host',
  'dg-mermaid-source',
  'code-block-header',
] as const;

function hasAnySkipClass(el: Element): boolean {
  if (!el.classList || typeof el.classList.contains !== 'function') return false;
  for (const cls of NON_CONTENT_CONTAINER_CLASSES) {
    if (el.classList.contains(cls)) return true;
  }
  return false;
}

function isInsideSkippedContainer(node: Node | null, root: HTMLElement): boolean {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === 1) {
      const el = cur as Element;
      if (el.getAttribute('data-annotation-ui') === 'true') return true;
      if (el.getAttribute('data-mermaid-hydrated') === '1') return true;
      if (hasAnySkipClass(el)) return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

export function isEligibleBlockElement(el: Element): boolean {
  if (el.getAttribute('data-annotation-ui') === 'true') return false;
  if (el.getAttribute('data-mermaid-hydrated') === '1') return false;
  const ttsSkip = el.getAttribute('data-tts-skip');
  if (ttsSkip !== null && ttsSkip !== 'false') return false;
  if (hasAnySkipClass(el)) return false;
  if (el.tagName === 'PRE') {
    for (const child of Array.from(el.childNodes)) {
      if (
        child.nodeType === 1 &&
        (child as Element).tagName === 'CODE' &&
        (child as Element).classList?.contains?.('language-mermaid')
      ) {
        return false;
      }
    }
    return true;
  }
  if (TARGET_BLOCK_TAGS.has(el.tagName)) return true;
  if (el.tagName === 'DIV' && el.classList?.contains?.('md-math-block')) return true;
  return false;
}

export function findTargetBlockElement(
  root: HTMLElement,
  target: EventTarget | null,
): HTMLElement | null {
  if (!target || typeof (target as Node).nodeType !== 'number') return null;
  let cur: Node | null =
    (target as Node).nodeType === 1 ? (target as Element) : (target as Node).parentElement;
  if (!cur || !root.contains(cur)) return null;
  if (isInsideSkippedContainer(cur, root)) return null;

  while (cur && cur !== root) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      if (isEligibleBlockElement(el)) return el;
    }
    cur = cur.parentNode;
  }
  return null;
}

export function collectArticleBlockElements(root: HTMLElement): HTMLElement[] {
  const els = Array.from(root.querySelectorAll<HTMLElement>(BLOCK_ELEMENT_SELECTOR));
  return els.filter((el) => !isInsideSkippedContainer(el, root) && isEligibleBlockElement(el));
}

export function findNearestHeadingAnchorForElement(
  root: HTMLElement,
  targetEl: Element,
): string | null {
  const headings = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'));
  let nearest: string | null = null;
  for (const h of headings) {
    if (isInsideSkippedContainer(h, root)) continue;
    const rel = h.compareDocumentPosition(targetEl);
    // W3C Node.DOCUMENT_POSITION_FOLLOWING === 4, Node.DOCUMENT_POSITION_PRECEDING === 2.
    if ((rel & 4) !== 0 || h === targetEl) {
      const id = h.getAttribute('id')?.trim();
      if (id) nearest = id;
    } else if ((rel & 2) !== 0) {
      break;
    }
  }
  return nearest;
}

export function computeElementBlockFingerprint(
  root: HTMLElement,
  blockEl: Element,
): string {
  const heading = findNearestHeadingAnchorForElement(root, blockEl);
  return buildBlockFingerprint(heading, blockEl.tagName, blockEl.textContent || '');
}

export function resolveBlockElementByFingerprint(
  root: HTMLElement,
  targetRef: string,
): HTMLElement | null {
  const els = collectArticleBlockElements(root);
  if (els.length === 0) return null;
  const descriptors: BlockDescriptor[] = els.map((el) => ({
    headingAnchor: findNearestHeadingAnchorForElement(root, el),
    tagName: el.tagName,
    textContent: el.textContent || '',
  }));
  const idx = matchBlockFingerprint(descriptors, targetRef);
  return idx >= 0 ? (els[idx] ?? null) : null;
}

// ---------------------------------------------------------------------------
// Vault image detection (replaces IQB tts-blocks image detection)

const VAULT_DOWNLOAD_PATH_RE = /^(?:\/h\/[^/]+)?\/api\/doc-workspaces\/([^/]+)\/files\/download$/i;

export interface ParsedVaultImageUrl {
  vaultId: string;
  relPath: string;
}

/**
 * Parses a PocketAgent vault image attachment URL produced by `note-markdown.ts`:
 * - Standalone: `/api/doc-workspaces/<vaultId>/files/download?path=<relPath>&inline=1`
 * - Hub: `/h/<hostId>/api/doc-workspaces/<vaultId>/files/download?path=<relPath>&inline=1`
 * Also handles full same-origin `http(s)://...` URLs from `img.src`.
 */
export function parseVaultImageUrl(rawSrc: string | null | undefined): ParsedVaultImageUrl | null {
  const trimmed = (rawSrc || '').trim();
  if (!trimmed || /^data:/i.test(trimmed) || /^blob:/i.test(trimmed)) return null;

  let pathname: string;
  let searchParams: URLSearchParams;
  try {
    const parsed = new URL(trimmed, 'http://pocketagent.local');
    pathname = parsed.pathname;
    searchParams = parsed.searchParams;
  } catch {
    return null;
  }

  const m = VAULT_DOWNLOAD_PATH_RE.exec(pathname);
  if (!m?.[1]) return null;
  const rawPath = searchParams.get('path');
  if (!rawPath) return null;
  const relPath = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!relPath) return null;
  if (relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;

  let vaultId = m[1];
  try {
    vaultId = decodeURIComponent(vaultId);
  } catch {
    // keep raw
  }
  return { vaultId, relPath };
}

export interface EligibleDiagramImage {
  img: HTMLImageElement;
  /** `<vault relPath>#<occurrence>` */
  targetRef: string;
  relPath: string;
  occurrenceIndex: number;
  alt: string;
  headingAnchor: string | null;
}

/**
 * Finds all vault images rendered from `![[image]]` or Markdown `![alt](path)`
 * inside a Read-mode note body, skipping embedded notes, Excalidraw/Canvas SVG
 * previews, annotation UI thumbnails, and tiny inline icon images.
 */
export function findEligibleVaultImages(root: HTMLElement): EligibleDiagramImage[] {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img'));
  const countByPath = new Map<string, number>();
  const out: EligibleDiagramImage[] = [];

  for (const img of imgs) {
    if (isInsideSkippedContainer(img, root)) continue;
    if (
      img.classList?.contains?.('note-embed-excalidraw-img') ||
      img.classList?.contains?.('note-embed-canvas-img')
    ) {
      continue;
    }
    const parsed = parseVaultImageUrl(img.getAttribute('src') || img.src || '');
    if (!parsed) continue;

    // Ignore tiny inline icon/badge images once measured.
    const rect = typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0 && (rect.width < 24 || rect.height < 24)) {
      continue;
    }

    const occurrenceIndex = countByPath.get(parsed.relPath) ?? 0;
    countByPath.set(parsed.relPath, occurrenceIndex + 1);
    out.push({
      img,
      targetRef: `${parsed.relPath}#${occurrenceIndex}`,
      relPath: parsed.relPath,
      occurrenceIndex,
      alt: (img.getAttribute('alt') || '').trim(),
      headingAnchor: findNearestHeadingAnchorForElement(root, img),
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Offscreen PNG rasterizer for Vault AI Chat inline image export (PA-136 path)

export function renderInkStrokesToCanvasContext(
  ctx: CanvasRenderingContext2D,
  inkData: NoteAnnotationInkData,
  width: number,
  height: number,
): void {
  const scale = width / Math.max(1, inkData.refWidth);

  for (const stroke of inkData.strokes) {
    if (stroke.points.length === 0) continue;
    ctx.save();
    ctx.globalAlpha = clamp(stroke.opacity, 0.05, 1);
    if (stroke.tool === 'highlighter') {
      ctx.globalCompositeOperation = 'multiply';
    }
    ctx.fillStyle = stroke.color;

    const scaledStroke: NoteAnnotationInkStroke = {
      ...stroke,
      width: stroke.width * scale,
    };
    const outline = buildRibbonOutlinePixels(scaledStroke, width, height);
    if (outline.length > 0) {
      ctx.beginPath();
      const first = outline[0]!;
      const last = outline[outline.length - 1]!;
      const firstMidX = (first[0] + last[0]) / 2;
      const firstMidY = (first[1] + last[1]) / 2;
      ctx.moveTo(firstMidX, firstMidY);
      for (let i = 0; i < outline.length; i++) {
        const cur = outline[i]!;
        const next = outline[(i + 1) % outline.length]!;
        const midX = (cur[0] + next[0]) / 2;
        const midY = (cur[1] + next[1]) / 2;
        ctx.quadraticCurveTo(cur[0], cur[1], midX, midY);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

function canvasToPngFile(canvas: HTMLCanvasElement, fileName: string): Promise<File> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('Canvas toBlob is unavailable in this environment.'));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('Failed to export PNG image.'));
          return;
        }
        resolve(new File([blob], fileName, { type: 'image/png' }));
      },
      'image/png',
    );
  });
}

export async function rasterizeDiagramInkToPng(
  imgEl: HTMLImageElement,
  inkData: NoteAnnotationInkData,
  opts: { maxDim?: number; fileName?: string } = {},
): Promise<File> {
  if (typeof document === 'undefined') {
    throw new Error('Offscreen PNG rasterization requires a browser DOM.');
  }
  const maxDim = opts.maxDim ?? 1600;
  const rawW = imgEl.naturalWidth || imgEl.clientWidth || inkData.refWidth || 800;
  const rawH = imgEl.naturalHeight || imgEl.clientHeight || inkData.refHeight || 600;
  const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
  const w = Math.max(1, Math.round(rawW * scale));
  const h = Math.max(1, Math.round(rawH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not acquire 2D canvas context.');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(imgEl, 0, 0, w, h);
  renderInkStrokesToCanvasContext(ctx, inkData, w, h);

  return canvasToPngFile(canvas, opts.fileName || 'diagram-markup.png');
}

export async function rasterizeSketchCardToPng(
  inkData: NoteAnnotationInkData,
  opts: { width?: number; height?: number; title?: string | null; fileName?: string } = {},
): Promise<File> {
  if (typeof document === 'undefined') {
    throw new Error('Offscreen PNG rasterization requires a browser DOM.');
  }
  const w = Math.max(320, Math.round(opts.width ?? Math.max(640, inkData.refWidth)));
  const h = Math.max(180, Math.round(opts.height ?? Math.max(240, inkData.refHeight)));
  const titleHeaderH = opts.title?.trim() ? 36 : 0;

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h + titleHeaderH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not acquire 2D canvas context.');

  // Crisp paper + subtle dot grid
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h + titleHeaderH);

  ctx.fillStyle = '#cbd5e1';
  for (let y = titleHeaderH + 16; y < h + titleHeaderH; y += 20) {
    for (let x = 16; x < w; x += 20) {
      ctx.fillRect(x, y, 1.5, 1.5);
    }
  }

  if (titleHeaderH > 0 && opts.title?.trim()) {
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, w, titleHeaderH);
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(0, titleHeaderH - 1, w, 1);
    ctx.fillStyle = '#0f172a';
    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(opts.title.trim().slice(0, 90), 14, 23);
  }

  ctx.save();
  ctx.translate(0, titleHeaderH);
  renderInkStrokesToCanvasContext(ctx, inkData, w, h);
  ctx.restore();

  return canvasToPngFile(canvas, opts.fileName || 'sketch-note.png');
}
