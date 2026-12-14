import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  generatePaperPageSpec,
  generatePlannerPageSpec,
  INK_PLANNER_DEFAULT_SIZE_PT,
  type InkNotebookPoint,
  type InkNotebookStroke,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { InkNotebookCalendarDrawer } from '../components/InkNotebookCalendarDrawer.js';
import { InkNotebookPageSurface } from '../components/InkNotebookPageSurface.js';
import { InkNotebookThumbnailStrip } from '../components/InkNotebookThumbnailStrip.js';
import { StickerTray } from '../components/StickerTray.js';
import { submitCreateNotebookPayload } from '../components/NewNotebookDialog.js';
import {
  applyNotebookPartialErase,
  computeStrokesBounds,
  findStrokesInLasso,
  recolorSelectedStrokes,
  scaleSelectedStrokes,
  translateSelectedStrokes,
} from './ink-notebook-engine.js';
import {
  recognizeAndSnapShape,
  SHAPE_SNAP_HOLD_MS,
} from './ink-shape-snap.js';
import { createPdfLinkResolutionCache } from './pdf-links.js';
import { PdfCanvasLruCache } from './pdf-loader.js';

function pts(coords: Array<[number, number]>): InkNotebookPoint[] {
  return coords.map(([x, y], i) => [x, y, 0.55, 8, -4, i * 16]);
}

function makeFreehandLine(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  steps = 24,
  wobble = 2.2,
): InkNotebookPoint[] {
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + (x1 - x0) * t;
    const y = y0 + (y1 - y0) * t + Math.sin(t * Math.PI * 3) * wobble;
    out.push([x, y]);
  }
  return pts(out);
}

function makeFreehandRect(x: number, y: number, w: number, h: number): InkNotebookPoint[] {
  const out: Array<[number, number]> = [];
  const seg = (ax: number, ay: number, bx: number, by: number, n = 10) => {
    for (let i = 0; i < n; i++) {
      const t = i / n;
      out.push([
        ax + (bx - ax) * t + Math.sin(t * Math.PI * 2) * 2.5,
        ay + (by - ay) * t + Math.cos(t * Math.PI * 2) * 2.5,
      ]);
    }
  };
  seg(x, y, x + w, y);
  seg(x + w, y, x + w, y + h);
  seg(x + w, y + h, x, y + h);
  seg(x, y + h, x + 4, y + 3);
  return pts(out);
}

function makeFreehandEllipse(cx: number, cy: number, rx: number, ry: number, steps = 40): InkNotebookPoint[] {
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const wobble = 1 + Math.sin(a * 3) * 0.04;
    out.push([cx + Math.cos(a) * rx * wobble, cy + Math.sin(a) * ry * wobble]);
  }
  return pts(out);
}

function makeFreehandArrow(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  doubleBarb = true,
): InkNotebookPoint[] {
  const out: Array<[number, number]> = [];
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  // Shaft from start to tip
  for (let i = 0; i <= 18; i++) {
    const t = i / 18;
    out.push([x0 + dx * t, y0 + dy * t + Math.sin(t * Math.PI * 2) * 1.5]);
  }
  // Upper barb back from tip
  const barbLen = 28;
  const barbSpread = 16;
  const b1x = x1 - ux * barbLen + px * barbSpread;
  const b1y = y1 - uy * barbLen + py * barbSpread;
  for (let i = 1; i <= 5; i++) {
    const t = i / 5;
    out.push([x1 + (b1x - x1) * t, y1 + (b1y - y1) * t]);
  }
  if (doubleBarb) {
    // Return to tip and draw lower barb
    const b2x = x1 - ux * barbLen - px * barbSpread;
    const b2y = y1 - uy * barbLen - py * barbSpread;
    for (let i = 1; i <= 4; i++) {
      const t = i / 4;
      out.push([b1x + (x1 - b1x) * t, b1y + (y1 - b1y) * t]);
    }
    for (let i = 1; i <= 5; i++) {
      const t = i / 5;
      out.push([x1 + (b2x - x1) * t, y1 + (b2y - y1) * t]);
    }
  }
  return pts(out);
}

describe('PA-300 Web: shape snapping, editable snapped strokes, generated planner & paper UI', () => {
  describe('A. Pure shape recognition and snapping (ink-shape-snap.ts)', () => {
    it('exports Goodnotes-style hold threshold and recognizes lines with ±6° axis snapping', () => {
      expect(SHAPE_SNAP_HOLD_MS).toBeGreaterThanOrEqual(300);
      expect(SHAPE_SNAP_HOLD_MS).toBeLessThanOrEqual(800);

      // Nearly horizontal freehand line (~2.5° off horizontal) snaps to exact horizontal
      const horiz = recognizeAndSnapShape(makeFreehandLine(100, 200, 400, 212));
      expect(horiz).not.toBeNull();
      expect(horiz!.kind).toBe('line');
      const first = horiz!.points[0]!;
      const last = horiz!.points[horiz!.points.length - 1]!;
      expect(Math.abs(first[1] - last[1])).toBeLessThan(0.5);

      // Diagonal ~25° line stays diagonal (not forced to 0/45°)
      const diag = recognizeAndSnapShape(makeFreehandLine(100, 100, 320, 205));
      expect(diag?.kind).toBe('line');
      expect(Math.abs(diag!.points[diag!.points.length - 1]![1] - diag!.points[0]![1])).toBeGreaterThan(80);
    });

    it('recognizes freehand rectangles (including near-square) and ellipses (including near-circle)', () => {
      const rect = recognizeAndSnapShape(makeFreehandRect(120, 140, 240, 130));
      expect(rect).not.toBeNull();
      expect(rect!.kind).toBe('rectangle');
      // Closed polygon: start and end meet
      const r0 = rect!.points[0]!;
      const rLast = rect!.points[rect!.points.length - 1]!;
      expect(Math.hypot(rLast[0] - r0[0], rLast[1] - r0[1])).toBeLessThan(1.5);

      const square = recognizeAndSnapShape(makeFreehandRect(100, 100, 160, 152));
      expect(square?.kind).toBe('rectangle');

      const ellipse = recognizeAndSnapShape(makeFreehandEllipse(300, 260, 110, 65));
      expect(ellipse).not.toBeNull();
      expect(ellipse!.kind).toBe('ellipse');
      expect(ellipse!.points.length).toBeGreaterThanOrEqual(24);

      const circle = recognizeAndSnapShape(makeFreehandEllipse(300, 260, 80, 76));
      expect(circle?.kind).toBe('ellipse');
    });

    it('recognizes single-barb and double-barb arrows', () => {
      const arrowDouble = recognizeAndSnapShape(makeFreehandArrow(100, 200, 340, 200, true));
      expect(arrowDouble).not.toBeNull();
      expect(arrowDouble!.kind).toBe('arrow');

      const arrowSingle = recognizeAndSnapShape(makeFreehandArrow(100, 300, 320, 220, false));
      expect(arrowSingle).not.toBeNull();
      expect(arrowSingle!.kind).toBe('arrow');
    });

    it('returns null for short taps and non-shape handwriting / S-curves', () => {
      expect(recognizeAndSnapShape(pts([[100, 100], [103, 102]]))).toBeNull();

      // Letter "S" wave: clearly not a line, arrow, rectangle, or closed ellipse
      const sCurve: Array<[number, number]> = [];
      for (let i = 0; i <= 30; i++) {
        const t = i / 30;
        sCurve.push([200 + Math.sin(t * Math.PI * 2.5) * 45, 100 + t * 140]);
      }
      expect(recognizeAndSnapShape(pts(sCurve))).toBeNull();
    });

    it('keeps snapped shapes as standard editable strokes (lasso move/resize/recolor & partial erase)', () => {
      const snapped = recognizeAndSnapShape(makeFreehandRect(150, 150, 180, 110))!;
      expect(snapped.kind).toBe('rectangle');

      const stroke: InkNotebookStroke = {
        id: 's_snapped_rect',
        tool: 'pen',
        color: '#111827',
        widthPt: 2.5,
        opacity: 1,
        createdAt: '2027-12-14T10:00:00.000Z',
        updatedAt: '2027-12-14T10:00:00.000Z',
        points: snapped.points,
      };

      // Lasso select around the snapped rectangle
      const selectedIds = findStrokesInLasso([stroke], [
        [120, 120],
        [360, 120],
        [360, 290],
        [120, 290],
      ]);
      const selected = new Set(selectedIds);
      expect(selected.has('s_snapped_rect')).toBe(true);

      // Translate + scale + recolor all work identically on the snapped stroke
      const origBounds = computeStrokesBounds([stroke], selected)!;
      const moved = translateSelectedStrokes([stroke], selected, 40, 25, '2027-12-14T10:01:00.000Z');
      const movedBounds = computeStrokesBounds(moved, selected)!;
      expect(movedBounds.minX).toBeCloseTo(origBounds.minX + 40, 0);
      expect(movedBounds.minY).toBeCloseTo(origBounds.minY + 25, 0);

      const targetBounds = {
        minX: movedBounds.minX,
        minY: movedBounds.minY,
        maxX: movedBounds.minX + movedBounds.width * 1.25,
        maxY: movedBounds.minY + movedBounds.height * 1.25,
        width: movedBounds.width * 1.25,
        height: movedBounds.height * 1.25,
      };
      const scaled = scaleSelectedStrokes(moved, selected, movedBounds, targetBounds, '2027-12-14T10:02:00.000Z');
      const scaledBounds = computeStrokesBounds(scaled, selected)!;
      expect(scaledBounds.width).toBeGreaterThan(origBounds.width + 20);

      const recolored = recolorSelectedStrokes(scaled, selected, '#dc2626', '2027-12-14T10:03:00.000Z');
      expect(recolored[0]!.color).toBe('#dc2626');

      // Partial eraser slices right through the top edge of the snapped rectangle
      const erased = applyNotebookPartialErase(
        [stroke],
        [],
        240,
        130,
        240,
        180,
        12,
        '2027-12-14T10:04:00.000Z',
      );
      expect(erased.changed).toBe(true);
      expect(erased.tombstones.some((t) => t.id === 's_snapped_rect')).toBe(true);
    });
  });

  describe('B. Generated planner & paper UI components', () => {
    it('submits planner and paper creation payloads via submitCreateNotebookPayload', async () => {
      const createInkNotebook = vi.fn().mockResolvedValue({ ok: true });
      const fakeApi = { createInkNotebook } as unknown as ApiClient;

      await submitCreateNotebookPayload(fakeApi, 'v1', {
        kind: 'planner',
        name: '2027 Planner',
        dir: 'Planners',
        template: 'pro-daily',
        startYear: 2027,
        weekStart: 'sunday',
        defaultSize: [INK_PLANNER_DEFAULT_SIZE_PT[0], INK_PLANNER_DEFAULT_SIZE_PT[1]],
      });
      expect(createInkNotebook).toHaveBeenCalledWith('v1', {
        kind: 'planner',
        name: '2027 Planner',
        dir: 'Planners',
        template: 'pro-daily',
        startYear: 2027,
        weekStart: 'sunday',
        defaultSize: [2048, 1536],
      });

      await submitCreateNotebookPayload(fakeApi, 'v1', {
        kind: 'paper',
        name: 'Grid Pad',
        dir: '',
        template: 'grid',
        sizePreset: 'a4',
        orientation: 'portrait',
        initialPages: 3,
      });
      expect(createInkNotebook).toHaveBeenCalledWith('v1', {
        kind: 'paper',
        name: 'Grid Pad',
        template: 'grid',
        sizePreset: 'a4',
        orientation: 'portrait',
        initialPages: 3,
      });
    });

    it('renders InkNotebookCalendarDrawer for generated planner with written day indicator and Monday/Sunday week start', () => {
      const htmlSun = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <InkNotebookCalendarDrawer
            vaultId="v1"
            notebookPath="2027 Planner.ink.md"
            open={true}
            pageCount={1}
            currentPage={1}
            writtenPages={new Set()}
            pageDates={{}}
            plannerBackground={{
              kind: 'planner',
              template: 'pro-daily',
              startYear: 2027,
              weekStart: 'sunday',
              defaultSize: [2048, 1536],
            }}
            currentDateKey="2027-12-14"
            writtenPageKeys={new Set(['2027-12-14'])}
            onSelectDateKey={vi.fn()}
            onClose={vi.fn()}
            onSelectPage={vi.fn()}
          />
        </HostProvider>,
      );

      expect(htmlSun).toContain('December 2027');
      expect(htmlSun).toContain('data-cal-date="2027-12-14"');
      expect(htmlSun).toContain('data-cal-written="true"');
      // Sunday header appears before Monday
      expect(htmlSun.indexOf('>Sun<')).toBeLessThan(htmlSun.indexOf('>Mon<'));

      const htmlMon = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <InkNotebookCalendarDrawer
            vaultId="v1"
            notebookPath="2027 Planner.ink.md"
            open={true}
            pageCount={1}
            currentPage={1}
            writtenPages={new Set()}
            pageDates={{}}
            plannerBackground={{
              kind: 'planner',
              template: 'pro-daily',
              startYear: 2027,
              weekStart: 'monday',
              defaultSize: [2048, 1536],
            }}
            currentDateKey="2027-12-14"
            writtenPageKeys={new Set()}
            onSelectDateKey={vi.fn()}
            onClose={vi.fn()}
            onSelectPage={vi.fn()}
          />
        </HostProvider>,
      );
      expect(htmlMon.indexOf('>Mon<')).toBeLessThan(htmlMon.indexOf('>Sun<'));
    });

    it('renders InkNotebookPageSurface for generated planner and paper templates without requiring a PDF', () => {
      const plannerSpec = generatePlannerPageSpec('2027', {
        template: 'pro-daily',
        weekStart: 'sunday',
        widthPt: 2048,
        heightPt: 1536,
      });
      const paperSpec = generatePaperPageSpec({ template: 'dotted', widthPt: 595.28, heightPt: 841.89 });

      const plannerHtml = renderToStaticMarkup(
        <InkNotebookPageSurface
          pageNumber={1}
          pageKey="2027"
          widthPt={plannerSpec.widthPt}
          heightPt={plannerSpec.heightPt}
          displayWidthPx={1024}
          displayHeightPx={768}
          topPx={0}
          pdfDoc={null}
          pdfCache={new PdfCanvasLruCache()}
          linkCache={createPdfLinkResolutionCache()}
          templateDrawOps={plannerSpec.drawOps}
          templateLinks={plannerSpec.links}
          strokes={[]}
          tombstones={[]}
          tool="hand"
          lastInkTool="pen"
          penColor="#111827"
          penWidthPt={2}
          highlighterColor="#fde047"
          highlighterWidthPt={14}
          shapeSnapEnabled={true}
          touchDraw={false}
          onPenDetected={vi.fn()}
          onCommitPageMutation={vi.fn()}
          onFollowInternalLink={vi.fn()}
          onFollowTemplateLink={vi.fn()}
          onRequestExternalLink={vi.fn()}
        />,
      );
      expect(plannerHtml).toContain('data-page-key="2027"');

      const paperHtml = renderToStaticMarkup(
        <InkNotebookPageSurface
          pageNumber={1}
          pageKey="p_sample"
          widthPt={paperSpec.widthPt}
          heightPt={paperSpec.heightPt}
          displayWidthPx={595}
          displayHeightPx={842}
          topPx={0}
          pdfDoc={null}
          pdfCache={new PdfCanvasLruCache()}
          linkCache={createPdfLinkResolutionCache()}
          templateDrawOps={paperSpec.drawOps}
          strokes={[]}
          tombstones={[]}
          tool="pen"
          lastInkTool="pen"
          penColor="#111827"
          penWidthPt={2}
          highlighterColor="#fde047"
          highlighterWidthPt={14}
          shapeSnapEnabled={true}
          touchDraw={false}
          onPenDetected={vi.fn()}
          onCommitPageMutation={vi.fn()}
          onFollowInternalLink={vi.fn()}
          onRequestExternalLink={vi.fn()}
        />,
      );
      expect(paperHtml).toContain('data-page-key="p_sample"');
    });

    it('constrains and clips the custom color picker input inside the ink notebook toolbar', () => {
      const cssPath = path.resolve(import.meta.dirname, '../styles.css');
      const css = fs.readFileSync(cssPath, 'utf8');
      const labelBlock = css.match(/\.ink-nb-custom-color\s*\{[^}]*\}/)?.[0] ?? '';
      const inputBlock =
        css.match(/\.ink-nb-custom-color\s+input\[type='color'\]\s*\{[^}]*\}/)?.[0] ?? '';

      expect(labelBlock).toContain('overflow: hidden;');
      expect(inputBlock).toContain('width: 100%;');
      expect(inputBlock).toContain('height: 100%;');
      expect(inputBlock).toContain('border: 0;');
      expect(css).toContain(".ink-nb-custom-color input[type='color']::-webkit-color-swatch-wrapper");
    });

    it('renders PDF thumbnail strip without hidden pages and exposes remove/restore controls', () => {
      const html = renderToStaticMarkup(
        <InkNotebookThumbnailStrip
          background={{
            kind: 'pdf',
            file: 'deck.pdf',
            pageCount: 3,
            defaultSize: [612, 792],
            hiddenPages: [2],
          }}
          pdfDoc={null}
          currentPage={1}
          writtenPages={new Set([1, 2])}
          onToggleInkedOnly={vi.fn()}
          onSelectPage={vi.fn()}
          onHidePdfPage={vi.fn()}
          onRestorePdfPage={vi.fn()}
          onRestoreAllPdfPages={vi.fn()}
        />,
      );
      expect(html).toContain('data-thumb-page="1"');
      expect(html).not.toContain('data-thumb-page="2"');
      expect(html).toContain('data-thumb-page="3"');
      expect(html).toContain('data-testid="ink-nb-pdf-page-del-1"');
      expect(html).toContain('data-testid="ink-nb-pdf-page-del-3"');
      expect(html).toContain('data-testid="ink-nb-hidden-pages-toggle"');
      expect(html).toContain('Removed (1)');
      expect(html).toContain('data-testid="ink-nb-panel-tab-all"');
      expect(html).toContain('data-testid="ink-nb-panel-tab-flagged"');
      expect(html).toContain('data-testid="ink-nb-inked-only-toggle"');
    });

    it('supports side panel dock/floating/minimize modes, Goodnotes flagged filter, floating Calendar popover, and Goodnotes Sticker popover vs Settings manager', () => {
      const pdfBg = {
        kind: 'pdf' as const,
        file: 'deck.pdf',
        pageCount: 3,
        defaultSize: [612, 792] as [number, number],
      };

      // Flagged tab shows only flagged page 3
      const flaggedHtml = renderToStaticMarkup(
        <InkNotebookThumbnailStrip
          background={pdfBg}
          pdfDoc={null}
          currentPage={1}
          writtenPages={new Set([1])}
          flaggedPageKeys={new Set(['3'])}
          activeTab="flagged"
          onSelectPage={vi.fn()}
          onToggleFlagPage={vi.fn()}
          panelPref={{ mode: 'floating', collapsed: false }}
          onChangePanelPref={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(flaggedHtml).toContain('data-testid="ink-nb-pages-floating"');
      expect(flaggedHtml).not.toContain('data-thumb-page="1"');
      expect(flaggedHtml).toContain('data-thumb-page="3"');

      // Docked + minimized renders compact floating pill
      const minimizedHtml = renderToStaticMarkup(
        <InkNotebookThumbnailStrip
          background={pdfBg}
          pdfDoc={null}
          currentPage={2}
          writtenPages={new Set()}
          flaggedPageKeys={new Set(['3'])}
          onSelectPage={vi.fn()}
          panelPref={{ mode: 'docked', collapsed: true }}
          onChangePanelPref={vi.fn()}
        />,
      );
      expect(minimizedHtml).toContain('data-testid="ink-nb-panel-minimized"');
      expect(minimizedHtml).toContain('Pages · P2');

      // Calendar renders as floating popover with collapsible tools disclosure
      const calHtml = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <InkNotebookCalendarDrawer
            vaultId="v1"
            notebookPath="Deck.ink.md"
            open={true}
            pageCount={3}
            currentPage={1}
            writtenPages={new Set([1])}
            pageDates={{ '1': { kind: 'day', date: '2026-12-14' } }}
            datesConfirmed={true}
            onClose={vi.fn()}
            onSelectPage={vi.fn()}
          />
        </HostProvider>,
      );
      expect(calHtml).toContain('ink-nb-cal-popover');
      expect(calHtml).toContain('data-testid="ink-nb-cal-tools-toggle"');

      // StickerTray renders compact Goodnotes popover in notebook mode and full manager in Settings mode
      const popHtml = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <StickerTray vaultId="v1" mode="notebook" variant="popover" open={true} onClose={vi.fn()} />
        </HostProvider>,
      );
      expect(popHtml).toContain('sticker-popover');
      expect(popHtml).toContain('sticker-popover-dock');
      expect(popHtml).toContain('data-testid="sticker-tray-manage-btn"');

      const mgrHtml = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <StickerTray mode="manager" variant="manager" open={true} />
        </HostProvider>,
      );
      expect(mgrHtml).toContain('sticker-tray--manager');
      expect(mgrHtml).toContain('data-testid="sticker-tray-upload-btn"');

      // Viewport locks horizontal movement at 100% zoom and unlocks only when zoomed
      const css = fs.readFileSync(path.resolve(import.meta.dirname, '../styles.css'), 'utf8');
      const vpBlock = css.match(/\.ink-nb-viewport\s*\{[^}]*\}/)?.[0] ?? '';
      expect(vpBlock).toContain('overflow-x: hidden;');
      expect(vpBlock).toContain('padding: 0;');
      expect(css).toContain('.ink-nb-viewport.is-zoomed');
    });
  });
});
