import {
  canonicalizeInkNotebookPoint,
  type InkNotebookPoint,
} from '@pocketagent/protocol';

/**
 * PA-300 (Epic PA-295, Ink Notebooks 5): Pure geometric shape recognition and
 * snapping engine (Goodnotes-style hold-at-end-of-stroke).
 *
 * Recognizes:
 * - `line`      (with subtle ±6° snap to horizontal, vertical, and 45° axes)
 * - `arrow`     (straight shaft + single- or double-barb arrowhead)
 * - `rectangle` (axis-aligned rectangle / square when within 10% aspect)
 * - `ellipse`   (axis-aligned ellipse / circle when within 12% aspect)
 *
 * The snapped output is a standard `InkNotebookPoint[]` array so the resulting
 * stroke stays 100% editable (lasso move/resize/recolor, partial erase, undo,
 * and git sync all work identically with zero special schema).
 */

export const SHAPE_SNAP_HOLD_MS = 450;

export type SnappedShapeKind = 'line' | 'arrow' | 'rectangle' | 'ellipse';

export interface ShapeSnapResult {
  kind: SnappedShapeKind;
  points: InkNotebookPoint[];
  confidence: number;
}

export interface ShapeSnapOptions {
  minLengthPt?: number;
}

function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(bx - ax, by - ay);
}

function perpDistToSegment(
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
  if (lenSq <= 1e-9) return dist(px, py, ax, ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return dist(px, py, ax + t * dx, ay + t * dy);
}

function medianPressureAndTilt(points: readonly InkNotebookPoint[]): {
  pressure: number;
  tiltX: number;
  tiltY: number;
  durationMs: number;
} {
  if (points.length === 0) {
    return { pressure: 0.5, tiltX: 0, tiltY: 0, durationMs: 0 };
  }
  const pressures = points.map((p) => p[2]).sort((a, b) => a - b);
  const pressure = pressures[Math.floor(pressures.length / 2)] ?? 0.5;
  let tiltX = 0;
  let tiltY = 0;
  for (const p of points) {
    tiltX += p[3];
    tiltY += p[4];
  }
  tiltX /= points.length;
  tiltY /= points.length;
  const durationMs = Math.max(10, points[points.length - 1]![5] - points[0]![5]);
  return { pressure, tiltX, tiltY, durationMs };
}

function snapAngleEndpoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  snapDeg = 6,
): [number, number] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [x1, y1];
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const snappedStep = Math.round(deg / 45) * 45;
  if (Math.abs(deg - snappedStep) <= snapDeg) {
    const rad = (snappedStep * Math.PI) / 180;
    return [x0 + Math.cos(rad) * len, y0 + Math.sin(rad) * len];
  }
  return [x1, y1];
}

function samplePolyline(
  vertices: ReadonlyArray<readonly [number, number]>,
  meta: { pressure: number; tiltX: number; tiltY: number; durationMs: number },
  stepPt = 18,
  sharpCorners = false,
): InkNotebookPoint[] {
  const coords: Array<[number, number]> = [];
  for (let i = 0; i < vertices.length - 1; i++) {
    const [x0, y0] = vertices[i]!;
    const [x1, y1] = vertices[i + 1]!;
    const segLen = dist(x0, y0, x1, y1);
    const steps = Math.max(1, Math.min(24, Math.ceil(segLen / stepPt)));
    if (i === 0) {
      coords.push([x0, y0]);
    }
    if (sharpCorners && i > 0 && segLen > 4) {
      const tNearStart = Math.min(0.15, 2 / segLen);
      coords.push([x0 + (x1 - x0) * tNearStart, y0 + (y1 - y0) * tNearStart]);
    }
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      coords.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
    }
    if (sharpCorners && i < vertices.length - 2 && segLen > 4) {
      const tNearEnd = Math.max(0.85, 1 - 2 / segLen);
      coords.push([x0 + (x1 - x0) * tNearEnd, y0 + (y1 - y0) * tNearEnd]);
    }
    coords.push([x1, y1]);
  }

  const n = Math.max(1, coords.length - 1);
  return coords.map(([x, y], idx) =>
    canonicalizeInkNotebookPoint([
      x,
      y,
      meta.pressure,
      meta.tiltX,
      meta.tiltY,
      Math.round((idx / n) * meta.durationMs),
    ]),
  );
}

export function buildSnappedLinePoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  meta: { pressure: number; tiltX: number; tiltY: number; durationMs: number },
): InkNotebookPoint[] {
  const [sx1, sy1] = snapAngleEndpoint(x0, y0, x1, y1);
  return samplePolyline(
    [
      [x0, y0],
      [sx1, sy1],
    ],
    meta,
    18,
  );
}

export function buildSnappedArrowPoints(
  x0: number,
  y0: number,
  tipX: number,
  tipY: number,
  meta: { pressure: number; tiltX: number; tiltY: number; durationMs: number },
): InkNotebookPoint[] {
  const [sx1, sy1] = snapAngleEndpoint(x0, y0, tipX, tipY);
  const dx = sx1 - x0;
  const dy = sy1 - y0;
  const len = Math.max(1, Math.hypot(dx, dy));
  const ux = dx / len;
  const uy = dy / len;

  const headLen = Math.max(12, Math.min(56, len * 0.22));
  const angle = (28 * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  // Backwards unit vector (-ux, -uy) rotated by ±28°
  const b1x = sx1 + (-ux * cos - -uy * sin) * headLen;
  const b1y = sy1 + (-ux * sin + -uy * cos) * headLen;
  const b2x = sx1 + (-ux * cos + -uy * sin) * headLen;
  const b2y = sy1 + (-ux * -sin + -uy * cos) * headLen;

  return samplePolyline(
    [
      [x0, y0],
      [sx1, sy1],
      [b1x, b1y],
      [sx1, sy1],
      [b2x, b2y],
    ],
    meta,
    14,
    true,
  );
}

export function buildSnappedRectanglePoints(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  meta: { pressure: number; tiltX: number; tiltY: number; durationMs: number },
): InkNotebookPoint[] {
  let x0 = minX;
  let y0 = minY;
  let x1 = maxX;
  let y1 = maxY;
  const w = maxX - minX;
  const h = maxY - minY;
  // Snap near-squares to exact squares
  if (Math.abs(w - h) / Math.max(w, h, 1) <= 0.1) {
    const side = (w + h) / 2;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    x0 = cx - side / 2;
    x1 = cx + side / 2;
    y0 = cy - side / 2;
    y1 = cy + side / 2;
  }

  return samplePolyline(
    [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
      [x0, y0],
    ],
    meta,
    18,
    true,
  );
}

export function buildSnappedEllipsePoints(
  cx: number,
  cy: number,
  rxIn: number,
  ryIn: number,
  meta: { pressure: number; tiltX: number; tiltY: number; durationMs: number },
): InkNotebookPoint[] {
  let rx = rxIn;
  let ry = ryIn;
  // Snap near-circles to exact circles
  if (Math.abs(rx - ry) / Math.max(rx, ry, 1) <= 0.12) {
    const r = (rx + ry) / 2;
    rx = r;
    ry = r;
  }
  const segments = 56;
  const out: InkNotebookPoint[] = [];
  for (let i = 0; i <= segments; i++) {
    const ang = (i / segments) * Math.PI * 2;
    out.push(
      canonicalizeInkNotebookPoint([
        cx + Math.cos(ang) * rx,
        cy + Math.sin(ang) * ry,
        meta.pressure,
        meta.tiltX,
        meta.tiltY,
        Math.round((i / segments) * meta.durationMs),
      ]),
    );
  }
  return out;
}

/**
 * Recognizes whether a freehand stroke represents a line, arrow, rectangle, or
 * ellipse, returning clean snapped stroke points (or `null` if unrecognized).
 */
export function recognizeAndSnapShape(
  rawPoints: readonly InkNotebookPoint[],
  opts?: ShapeSnapOptions,
): ShapeSnapResult | null {
  if (rawPoints.length < 4) return null;
  const minLengthPt = opts?.minLengthPt ?? 18;

  // Deduplicate near-identical consecutive samples so hold jitter at the end doesn't skew stats
  const pts: InkNotebookPoint[] = [rawPoints[0]!];
  for (let i = 1; i < rawPoints.length; i++) {
    const p = rawPoints[i]!;
    const prev = pts[pts.length - 1]!;
    if (dist(p[0], p[1], prev[0], prev[1]) >= 0.75) {
      pts.push(p);
    }
  }
  if (pts.length < 3) return null;

  const cumLen: number[] = [0];
  let minX = pts[0]![0];
  let maxX = pts[0]![0];
  let minY = pts[0]![1];
  let maxY = pts[0]![1];

  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    cumLen.push(cumLen[i - 1]! + dist(a[0], a[1], b[0], b[1]));
    if (b[0] < minX) minX = b[0];
    if (b[0] > maxX) maxX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[1] > maxY) maxY = b[1];
  }

  const totalLen = cumLen[cumLen.length - 1]!;
  if (totalLen < minLengthPt) return null;

  const start = pts[0]!;
  const end = pts[pts.length - 1]!;
  const chordLen = dist(start[0], start[1], end[0], end[1]);
  const bboxW = maxX - minX;
  const bboxH = maxY - minY;
  const diag = Math.hypot(bboxW, bboxH);
  const meta = medianPressureAndTilt(rawPoints);

  // -------------------------------------------------------------------------
  // 1. Arrow detection (check before line when there is a real backward barb)
  let tipIdx = 0;
  let maxDistFromStart = 0;
  for (let i = 1; i < pts.length; i++) {
    const d = dist(start[0], start[1], pts[i]![0], pts[i]![1]);
    if (d > maxDistFromStart) {
      maxDistFromStart = d;
      tipIdx = i;
    }
  }

  if (tipIdx >= 2 && tipIdx < pts.length - 1 && maxDistFromStart >= Math.max(24, minLengthPt)) {
    const shaftPathLen = cumLen[tipIdx]!;
    const headPathLen = totalLen - shaftPathLen;
    const tip = pts[tipIdx]!;
    const shaftRatio = maxDistFromStart / Math.max(1e-6, shaftPathLen);

    if (
      shaftRatio >= 0.85 &&
      headPathLen >= Math.max(10, maxDistFromStart * 0.08) &&
      headPathLen <= maxDistFromStart * 1.15
    ) {
      let maxShaftDev = 0;
      for (let i = 1; i < tipIdx; i++) {
        const d = perpDistToSegment(pts[i]![0], pts[i]![1], start[0], start[1], tip[0], tip[1]);
        if (d > maxShaftDev) maxShaftDev = d;
      }

      if (maxShaftDev <= Math.max(12, maxDistFromStart * 0.13)) {
        const ux = (tip[0] - start[0]) / maxDistFromStart;
        const uy = (tip[1] - start[1]) / maxDistFromStart;
        let maxBarbBackDist = 0;
        let maxHeadDistFromTip = 0;
        let hasBackwardBarb = false;
        for (let i = tipIdx + 1; i < pts.length; i++) {
          const hx = pts[i]![0] - tip[0];
          const hy = pts[i]![1] - tip[1];
          const hDist = Math.hypot(hx, hy);
          if (hDist > maxHeadDistFromTip) maxHeadDistFromTip = hDist;
          if (hDist >= Math.max(7, maxDistFromStart * 0.07)) {
            const cosAngle = (hx * ux + hy * uy) / hDist;
            if (cosAngle <= -0.25) {
              hasBackwardBarb = true;
              const backProj = -(hx * ux + hy * uy);
              if (backProj > maxBarbBackDist) maxBarbBackDist = backProj;
            }
          }
        }
        if (
          hasBackwardBarb &&
          maxBarbBackDist >= Math.max(6, maxDistFromStart * 0.06) &&
          maxHeadDistFromTip <= Math.max(28, maxDistFromStart * 0.55)
        ) {
          return {
            kind: 'arrow',
            points: buildSnappedArrowPoints(start[0], start[1], tip[0], tip[1], meta),
            confidence: Math.min(1, 0.75 + 0.25 * shaftRatio),
          };
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Straight line detection
  if (chordLen >= minLengthPt && chordLen / totalLen >= 0.9) {
    let maxDev = 0;
    let sumSq = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpDistToSegment(pts[i]![0], pts[i]![1], start[0], start[1], end[0], end[1]);
      if (d > maxDev) maxDev = d;
      sumSq += d * d;
    }
    const rmsDev = Math.sqrt(sumSq / Math.max(1, pts.length - 2));
    if (maxDev <= Math.max(8, chordLen * 0.085) && rmsDev <= Math.max(4.5, chordLen * 0.045)) {
      return {
        kind: 'line',
        points: buildSnappedLinePoints(start[0], start[1], end[0], end[1], meta),
        confidence: Math.min(1, chordLen / totalLen),
      };
    }
  }

  // -------------------------------------------------------------------------
  // 3. Closed shapes: Rectangle vs Ellipse
  const closeThreshold = Math.max(28, diag * 0.32);
  if (
    chordLen <= closeThreshold &&
    bboxW >= 16 &&
    bboxH >= 16 &&
    totalLen >= (bboxW + bboxH) * 1.15
  ) {
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const rx = bboxW / 2;
    const ry = bboxH / 2;

    // Require points sweeping most of the way around center (at least 9 of 12 angular sectors)
    const sectors = new Uint8Array(12);
    let ellipseErrSq = 0;
    let ellipseMaxErr = 0;
    let rectErrSq = 0;
    const l1Norms: number[] = [];

    const cornerMinDist = [Infinity, Infinity, Infinity, Infinity];
    const corners: readonly [number, number][] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];

    for (const p of pts) {
      const nx = (p[0] - cx) / rx;
      const ny = (p[1] - cy) / ry;
      const ang = Math.atan2(ny, nx);
      const bin = Math.floor(((ang + Math.PI) / (Math.PI * 2)) * 12) % 12;
      sectors[bin] = 1;

      const r = Math.hypot(nx, ny);
      const eErr = Math.abs(r - 1);
      ellipseErrSq += eErr * eErr;
      if (eErr > ellipseMaxErr) ellipseMaxErr = eErr;

      const dEdge = Math.min(
        Math.abs(nx + 1),
        Math.abs(1 - nx),
        Math.abs(ny + 1),
        Math.abs(1 - ny),
      );
      rectErrSq += dEdge * dEdge;
      l1Norms.push(Math.abs(nx) + Math.abs(ny));

      for (let c = 0; c < 4; c++) {
        const [kx, ky] = corners[c]!;
        const cd = Math.hypot(nx - kx, ny - ky);
        if (cd < cornerMinDist[c]!) cornerMinDist[c] = cd;
      }
    }

    let visitedSectors = 0;
    for (let s = 0; s < 12; s++) visitedSectors += sectors[s]!;
    if (visitedSectors < 9) return null;

    const ellipseRms = Math.sqrt(ellipseErrSq / pts.length);
    const rectRms = Math.sqrt(rectErrSq / pts.length);
    const cornerHits = cornerMinDist.filter((d) => d <= 0.32).length;
    l1Norms.sort((a, b) => a - b);
    const p90L1 = l1Norms[Math.floor(l1Norms.length * 0.9)] ?? 0;

    const isGoodRect = rectRms <= 0.24 && (cornerHits >= 3 || (rectRms < ellipseRms * 0.85 && p90L1 > 1.52));
    const isGoodEllipse = ellipseRms <= 0.23 && ellipseMaxErr <= 0.5;

    if (isGoodRect && (!isGoodEllipse || (cornerHits >= 3 && rectRms <= ellipseRms * 1.15) || rectRms < ellipseRms)) {
      return {
        kind: 'rectangle',
        points: buildSnappedRectanglePoints(minX, minY, maxX, maxY, meta),
        confidence: Math.max(0.5, Math.min(1, 1 - rectRms)),
      };
    }
    if (isGoodEllipse) {
      return {
        kind: 'ellipse',
        points: buildSnappedEllipsePoints(cx, cy, rx, ry, meta),
        confidence: Math.max(0.5, Math.min(1, 1 - ellipseRms)),
      };
    }
  }

  return null;
}
