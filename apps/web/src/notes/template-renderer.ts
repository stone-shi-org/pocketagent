import type { InkNotebookStroke, TemplateDrawOp } from '@pocketagent/protocol';
import {
  buildNotebookRibbonOutlinePt,
  renderNotebookStrokesToCanvas,
} from './ink-notebook-engine.js';

/**
 * PA-300 (Epic PA-295, Ink Notebooks 5): Browser vector renderer and PDF/PNG
 * exporter for generated planner templates and blank/paper page templates.
 */

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rad <= 0.5) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export function renderTemplateDrawOpsToCanvas(
  ctx: CanvasRenderingContext2D,
  ops: readonly TemplateDrawOp[],
  scaleX: number,
  scaleY: number,
): void {
  const sAvg = (scaleX + scaleY) / 2;
  ctx.save();
  for (const op of ops) {
    if (op.kind === 'rect') {
      const x = op.x * scaleX;
      const y = op.y * scaleY;
      const w = op.w * scaleX;
      const h = op.h * scaleY;
      const r = (op.radius ?? 0) * sAvg;
      traceRoundedRect(ctx, x, y, w, h, r);
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fill();
      }
      if (op.stroke) {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = Math.max(0.5, (op.lineWidth ?? 1) * sAvg);
        ctx.stroke();
      }
    } else if (op.kind === 'line') {
      ctx.save();
      ctx.strokeStyle = op.stroke;
      ctx.lineWidth = Math.max(0.5, (op.lineWidth ?? 1) * sAvg);
      if (op.dashed) {
        ctx.setLineDash([Math.max(3, 5 * sAvg), Math.max(2, 4 * sAvg)]);
      }
      ctx.beginPath();
      ctx.moveTo(op.x1 * scaleX, op.y1 * scaleY);
      ctx.lineTo(op.x2 * scaleX, op.y2 * scaleY);
      ctx.stroke();
      ctx.restore();
    } else if (op.kind === 'circle') {
      ctx.beginPath();
      ctx.arc(op.cx * scaleX, op.cy * scaleY, Math.max(0.6, op.r * sAvg), 0, Math.PI * 2);
      if (op.fill) {
        ctx.fillStyle = op.fill;
        ctx.fill();
      }
      if (op.stroke) {
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = Math.max(0.5, (op.lineWidth ?? 1) * sAvg);
        ctx.stroke();
      }
    } else if (op.kind === 'text') {
      const pxSize = Math.max(5, op.size * scaleY);
      ctx.fillStyle = op.color;
      ctx.font = `${op.bold ? '600' : '400'} ${pxSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      ctx.textAlign = op.align ?? 'left';
      ctx.textBaseline = 'alphabetic';
      if (op.maxWidth !== undefined) {
        ctx.fillText(op.text, op.x * scaleX, op.y * scaleY, op.maxWidth * scaleX);
      } else {
        ctx.fillText(op.text, op.x * scaleX, op.y * scaleY);
      }
    }
  }
  ctx.restore();
}

export async function exportTemplatePageToPngBlob(opts: {
  widthPt: number;
  heightPt: number;
  drawOps: readonly TemplateDrawOp[];
  strokes: readonly InkNotebookStroke[];
  maxEdgePx?: number;
}): Promise<Blob> {
  const { widthPt, heightPt, drawOps, strokes, maxEdgePx = 2400 } = opts;
  const longest = Math.max(widthPt, heightPt, 1);
  const scale = Math.min(2, maxEdgePx / longest);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(widthPt * scale));
  canvas.height = Math.max(1, Math.round(heightPt * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not acquire 2D canvas context for PNG export.');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  renderTemplateDrawOpsToCanvas(ctx, drawOps, scale, scale);
  if (strokes.length > 0) {
    renderNotebookStrokesToCanvas(ctx, strokes, scale);
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = 0;
  canvas.height = 0;
  if (!blob) throw new Error('Failed to encode exported page as PNG.');
  return blob;
}

function parseHexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  if (clean.length === 3 || clean.length === 4) {
    return [
      parseInt(clean[0]! + clean[0]!, 16) / 255,
      parseInt(clean[1]! + clean[1]!, 16) / 255,
      parseInt(clean[2]! + clean[2]!, 16) / 255,
    ];
  }
  if (clean.length >= 6) {
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
    ];
  }
  return [0, 0, 0];
}

/**
 * Exports one or more generated planner or blank/paper pages as a crisp vector PDF
 * with vector background lines/labels and vector ink strokes.
 */
export async function exportTemplatePagesToPdfBytes(opts: {
  pages: readonly {
    widthPt: number;
    heightPt: number;
    drawOps: readonly TemplateDrawOp[];
    strokes: readonly InkNotebookStroke[];
  }[];
}): Promise<Uint8Array> {
  const {
    PDFDocument,
    PDFName,
    PDFNumber,
    StandardFonts,
    rgb,
    pushGraphicsState,
    popGraphicsState,
    moveTo,
    appendBezierCurve,
    closePath,
    fill,
    setFillingRgbColor,
    setGraphicsState,
  } = await import('pdf-lib');

  const outDoc = await PDFDocument.create();
  const fontRegular = await outDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await outDoc.embedFont(StandardFonts.HelveticaBold);

  for (const spec of opts.pages) {
    const pdfPage = outDoc.addPage([spec.widthPt, spec.heightPt]);
    const hPt = spec.heightPt;

    // 1. Draw template vector primitives
    for (const op of spec.drawOps) {
      if (op.kind === 'rect') {
        const [fr, fg, fb] = op.fill ? parseHexToRgb01(op.fill) : [1, 1, 1];
        const [sr, sg, sb] = op.stroke ? parseHexToRgb01(op.stroke) : [0, 0, 0];
        pdfPage.drawRectangle({
          x: op.x,
          y: hPt - op.y - op.h,
          width: op.w,
          height: op.h,
          ...(op.fill ? { color: rgb(fr, fg, fb) } : {}),
          ...(op.stroke ? { borderColor: rgb(sr, sg, sb), borderWidth: op.lineWidth ?? 1 } : {}),
        });
      } else if (op.kind === 'line') {
        const [sr, sg, sb] = parseHexToRgb01(op.stroke);
        pdfPage.drawLine({
          start: { x: op.x1, y: hPt - op.y1 },
          end: { x: op.x2, y: hPt - op.y2 },
          color: rgb(sr, sg, sb),
          thickness: op.lineWidth ?? 1,
          ...(op.dashed ? { dashArray: [4, 4] } : {}),
        });
      } else if (op.kind === 'circle') {
        const [fr, fg, fb] = op.fill ? parseHexToRgb01(op.fill) : [0.5, 0.5, 0.5];
        pdfPage.drawCircle({
          x: op.cx,
          y: hPt - op.cy,
          size: op.r,
          ...(op.fill ? { color: rgb(fr, fg, fb) } : {}),
        });
      } else if (op.kind === 'text') {
        // WinAnsi-safe ASCII sanitization for StandardFonts.Helvetica
        const safeText = op.text.replace(/[^\x20-\x7e]/g, '-');
        const font = op.bold ? fontBold : fontRegular;
        const size = Math.max(5, op.size);
        const textWidth = font.widthOfTextAtSize(safeText, size);
        let tx = op.x;
        if (op.align === 'center') tx -= textWidth / 2;
        else if (op.align === 'right') tx -= textWidth;
        const [tr, tg, tb] = parseHexToRgb01(op.color);
        pdfPage.drawText(safeText, {
          x: tx,
          y: hPt - op.y,
          size,
          font,
          color: rgb(tr, tg, tb),
        });
      }
    }

    // 2. Draw vector ink strokes
    if (spec.strokes.length > 0) {
      const gsByKey = new Map<string, string>();
      const ensureExtGState = (opacity: number, isHighlighter: boolean): string => {
        const key = `${opacity.toFixed(3)}:${isHighlighter ? 'M' : 'N'}`;
        const existing = gsByKey.get(key);
        if (existing) return existing;
        const gsName = `PAInkGS${gsByKey.size + 1}`;
        const gsDict = outDoc.context.obj({
          Type: PDFName.of('ExtGState'),
          ca: PDFNumber.of(opacity),
          CA: PDFNumber.of(opacity),
          ...(isHighlighter ? { BM: PDFName.of('Multiply') } : {}),
        });
        const gsRef = outDoc.context.register(gsDict);
        pdfPage.node.setExtGState(PDFName.of(gsName), gsRef);
        gsByKey.set(key, gsName);
        return gsName;
      };

      for (const stroke of spec.strokes) {
        const outline = buildNotebookRibbonOutlinePt(stroke);
        if (outline.length < 3) continue;
        const mapped: Array<[number, number]> = outline.map(([xPt, yPt]) => [xPt, hPt - yPt]);
        const [r, g, b] = parseHexToRgb01(stroke.color);
        const gsName = ensureExtGState(stroke.opacity, stroke.tool === 'highlighter');

        const ops = [
          pushGraphicsState(),
          setGraphicsState(gsName),
          setFillingRgbColor(r, g, b),
        ];
        const first = mapped[0]!;
        const last = mapped[mapped.length - 1]!;
        let prevX = (first[0] + last[0]) / 2;
        let prevY = (first[1] + last[1]) / 2;
        ops.push(moveTo(prevX, prevY));

        for (let k = 0; k < mapped.length; k++) {
          const ctrl = mapped[k]!;
          const next = mapped[(k + 1) % mapped.length]!;
          const endX = (ctrl[0] + next[0]) / 2;
          const endY = (ctrl[1] + next[1]) / 2;
          const c1x = prevX + (2 / 3) * (ctrl[0] - prevX);
          const c1y = prevY + (2 / 3) * (ctrl[1] - prevY);
          const c2x = endX + (2 / 3) * (ctrl[0] - endX);
          const c2y = endY + (2 / 3) * (ctrl[1] - endY);
          ops.push(appendBezierCurve(c1x, c1y, c2x, c2y, endX, endY));
          prevX = endX;
          prevY = endY;
        }
        ops.push(closePath(), fill(), popGraphicsState());
        pdfPage.pushOperators(...ops);
      }
    }
  }

  return outDoc.save();
}
