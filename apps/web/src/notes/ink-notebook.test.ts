import { describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  INK_PAGE_SCHEMA_VERSION,
  serializeInkNotebookPage,
  type InkNotebookPageData,
  type InkNotebookStroke,
} from '@pocketagent/protocol';
import {
  applyNotebookPartialErase,
  applyNotebookRedo,
  applyNotebookStrokeErase,
  applyNotebookUndo,
  buildNotebookRibbonOutlinePt,
  classifyNotebookPointerInput,
  computeStrokesBounds,
  createNotebookUndoHistory,
  deleteSelectedStrokes,
  drawNotebookStrokeOnCanvas,
  extractNotebookPointerSamples,
  findStrokesInLasso,
  pushNotebookUndoEntry,
  recolorSelectedStrokes,
  scaleSelectedStrokes,
  shouldNotebookPreventTouch,
  simplifyNotebookPointsRdp,
  splitStrokeByEraserSegment,
  translateSelectedStrokes,
} from './ink-notebook-engine.js';
import {
  canGoBackInkNav,
  canGoForwardInkNav,
  createInkNavHistory,
  goBackInkNav,
  goForwardInkNav,
  pushInkNavPage,
} from './ink-nav-history.js';
import {
  buildStoreZip,
  exportNotebookPagesToPdfBytes,
  parsePageRange,
} from './ink-export.js';
import { InkPageSaveQueue } from './ink-page-save-queue.js';
import { PdfCanvasLruCache, pdfRenderCacheKey } from './pdf-loader.js';

function makeStroke(
  id: string,
  points: InkNotebookStroke['points'],
  overrides: Partial<InkNotebookStroke> = {},
): InkNotebookStroke {
  return {
    id,
    tool: 'pen',
    color: '#111827',
    widthPt: 2.5,
    opacity: 1,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    points,
    ...overrides,
  };
}

function makeHorizontalStroke(
  id: string,
  y = 100,
  startX = 0,
  endX = 200,
  step = 10,
): InkNotebookStroke {
  const pts: InkNotebookStroke['points'] = [];
  for (let x = startX; x <= endX; x += step) {
    pts.push([x, y, 0.5, 0, 0, x]);
  }
  return makeStroke(id, pts);
}

describe('PA-296: ink notebook engine (pen, partial eraser, lasso, palm rejection, history)', () => {
  it('routes pen to write even in hand mode, while finger follows links/scrolls unless touchDraw is enabled', () => {
    // Apple Pencil always writes even when toolbar is in hand mode
    expect(classifyNotebookPointerInput({ pointerType: 'pen', tool: 'hand', touchDraw: false })).toBe('ink');
    expect(classifyNotebookPointerInput({ pointerType: 'pen', tool: 'pen', touchDraw: false })).toBe('ink');
    expect(
      classifyNotebookPointerInput({ pointerType: 'pen', tool: 'partial_eraser', touchDraw: false }),
    ).toBe('ink');

    // Finger scrolls / taps links when palm rejection (touchDraw=false) is on
    expect(classifyNotebookPointerInput({ pointerType: 'touch', tool: 'pen', touchDraw: false })).toBe(
      'link_or_scroll',
    );
    expect(classifyNotebookPointerInput({ pointerType: 'touch', tool: 'hand', touchDraw: false })).toBe(
      'link_or_scroll',
    );
    expect(shouldNotebookPreventTouch({ tool: 'pen', touchDraw: false, touchCount: 1, touchType: 'direct' })).toBe(
      false,
    );
    expect(shouldNotebookPreventTouch({ tool: 'hand', touchDraw: false, touchCount: 1, touchType: 'stylus' })).toBe(
      true,
    );

    // Finger draws when touchDraw=true and an ink tool is active
    expect(classifyNotebookPointerInput({ pointerType: 'touch', tool: 'pen', touchDraw: true })).toBe('ink');
    expect(classifyNotebookPointerInput({ pointerType: 'touch', tool: 'hand', touchDraw: true })).toBe(
      'link_or_scroll',
    );
    expect(shouldNotebookPreventTouch({ tool: 'pen', touchDraw: true, touchCount: 1, touchType: 'direct' })).toBe(
      true,
    );
    // Two-finger pinch zoom is never blocked
    expect(shouldNotebookPreventTouch({ tool: 'pen', touchDraw: true, touchCount: 2, touchType: 'direct' })).toBe(
      false,
    );

    // Mouse follows links in hand mode, writes in pen mode
    expect(
      classifyNotebookPointerInput({ pointerType: 'mouse', button: 0, tool: 'hand', touchDraw: false }),
    ).toBe('link_or_scroll');
    expect(
      classifyNotebookPointerInput({ pointerType: 'mouse', button: 0, tool: 'pen', touchDraw: false }),
    ).toBe('ink');
  });

  it('extracts coalesced and predicted pointer events into page-pt coordinates with pressure and tilt', () => {
    const rect = { left: 100, top: 50, width: 400, height: 300 };
    const fakeEvent = {
      clientX: 200,
      clientY: 125,
      pressure: 0.7,
      tiltX: 15,
      tiltY: -10,
      timeStamp: 1020,
      pointerType: 'pen',
      getCoalescedEvents: () => [
        { pointerType: 'pen', clientX: 180, clientY: 110, pressure: 0.6, tiltX: 14, tiltY: -9, timeStamp: 1010 },
        { pointerType: 'pen', clientX: 200, clientY: 125, pressure: 0.7, tiltX: 15, tiltY: -10, timeStamp: 1020 },
      ],
      getPredictedEvents: () => [
        { pointerType: 'pen', clientX: 220, clientY: 140, pressure: 0.72, tiltX: 15, tiltY: -10, timeStamp: 1030 },
      ],
    } as unknown as PointerEvent;

    const { coalesced, predicted } = extractNotebookPointerSamples(
      fakeEvent,
      rect,
      800,
      600,
      1_700_000_000_000,
      1000,
    );
    expect(coalesced).toEqual([
      [160, 120, 0.6, 14, -9, 10],
      [200, 150, 0.7, 15, -10, 20],
    ]);
    expect(predicted).toEqual([[240, 180, 0.72, 15, -10, 30]]);
  });

  it('simplifies collinear stroke points via RDP while preserving pressure, tilt, and timestamps', () => {
    const raw: InkNotebookStroke['points'] = [
      [0, 0, 0.4, 5, -5, 0],
      [10, 0.01, 0.5, 5, -5, 10],
      [20, -0.01, 0.6, 5, -5, 20],
      [30, 0, 0.7, 5, -5, 30],
      [30, 40, 0.8, 12, -3, 60],
    ];
    const simplified = simplifyNotebookPointsRdp(raw, 0.25);
    expect(simplified.length).toBe(3);
    expect(simplified[0]).toEqual(raw[0]);
    expect(simplified[1]).toEqual(raw[3]);
    expect(simplified[2]).toEqual(raw[4]);
  });

  it('stroke eraser deletes touched strokes and records tombstones', () => {
    const s1 = makeHorizontalStroke('s1', 100);
    const s2 = makeHorizontalStroke('s2', 300);
    const res = applyNotebookStrokeErase(
      [s1, s2],
      [],
      100,
      95,
      100,
      105,
      8,
      '2026-12-10T11:00:00.000Z',
    );
    expect(res.changed).toBe(true);
    expect(res.strokes.map((s) => s.id)).toEqual(['s2']);
    expect(res.tombstones).toEqual([{ id: 's1', deletedAt: '2026-12-10T11:00:00.000Z' }]);
  });

  it('partial eraser splits a stroke in the middle, trims an end, or erases completely with tombstones', () => {
    const s = makeHorizontalStroke('orig-stroke', 100, 0, 200, 10);

    // 1. Cut through the middle (x=100, y=80..120, radius=15) -> 2 pieces + 1 tombstone
    const mid = splitStrokeByEraserSegment(s, 100, 80, 100, 120, 15, '2026-12-10T11:05:00.000Z');
    expect(mid.erased).toBe(true);
    expect(mid.replacements).toHaveLength(2);
    expect(mid.replacements[0]!.id).not.toBe(s.id);
    expect(mid.replacements[1]!.id).not.toBe(s.id);
    expect(mid.replacements[0]!.points[mid.replacements[0]!.points.length - 1]![0]).toBeLessThan(90);
    expect(mid.replacements[1]!.points[0]![0]).toBeGreaterThan(110);

    // Full applyNotebookPartialErase emits the tombstone for orig-stroke
    const applied = applyNotebookPartialErase(
      [s],
      [],
      100,
      80,
      100,
      120,
      15,
      '2026-12-10T11:05:00.000Z',
    );
    expect(applied.changed).toBe(true);
    expect(applied.strokes).toHaveLength(2);
    expect(applied.tombstones).toEqual([{ id: 'orig-stroke', deletedAt: '2026-12-10T11:05:00.000Z' }]);

    // 2. Trim left end (x=0..30) -> 1 fragment
    const trim = splitStrokeByEraserSegment(s, 0, 100, 30, 100, 15, '2026-12-10T11:05:00.000Z');
    expect(trim.erased).toBe(true);
    expect(trim.replacements).toHaveLength(1);
    expect(trim.replacements[0]!.points[0]![0]).toBeGreaterThan(35);

    // 3. Sweep full stroke -> 0 fragments
    const full = splitStrokeByEraserSegment(s, -10, 100, 210, 100, 20, '2026-12-10T11:05:00.000Z');
    expect(full.erased).toBe(true);
    expect(full.replacements).toHaveLength(0);

    // 4. Far miss -> untouched
    const miss = splitStrokeByEraserSegment(s, 100, 300, 120, 300, 10, '2026-12-10T11:05:00.000Z');
    expect(miss.erased).toBe(false);
    expect(miss.replacements).toEqual([s]);
  });

  it('lasso selects strokes inside polygon and supports move, resize, recolor, and delete', () => {
    const inside = makeStroke('inside', [
      [110, 110, 0.5, 0, 0, 0],
      [150, 140, 0.5, 0, 0, 10],
    ]);
    const outside = makeStroke('outside', [
      [400, 400, 0.5, 0, 0, 0],
      [440, 420, 0.5, 0, 0, 10],
    ]);

    const polygon: Array<[number, number]> = [
      [90, 90],
      [180, 90],
      [180, 180],
      [90, 180],
    ];
    const selected = new Set(findStrokesInLasso([inside, outside], polygon));
    expect([...selected]).toEqual(['inside']);

    const moved = translateSelectedStrokes(
      [inside, outside],
      selected,
      20,
      -10,
      '2026-12-10T12:00:00.000Z',
    );
    expect(moved[0]!.points[0]![0]).toBe(130);
    expect(moved[0]!.points[0]![1]).toBe(100);
    expect(moved[1]).toEqual(outside);

    const fromBounds = computeStrokesBounds(moved, selected)!;
    expect(fromBounds).not.toBeNull();
    const toBounds = {
      ...fromBounds,
      maxX: fromBounds.minX + fromBounds.width * 2,
      maxY: fromBounds.minY + fromBounds.height * 2,
      width: fromBounds.width * 2,
      height: fromBounds.height * 2,
    };

    const scaled = scaleSelectedStrokes(
      moved,
      selected,
      fromBounds,
      toBounds,
      '2026-12-10T12:01:00.000Z',
    );
    expect(scaled[0]!.widthPt).toBeCloseTo(5, 1);

    const recolored = recolorSelectedStrokes(scaled, selected, '#dc2626', '2026-12-10T12:02:00.000Z');
    expect(recolored[0]!.color).toBe('#dc2626');
    expect(recolored[1]!.color).toBe('#111827');

    const deleted = deleteSelectedStrokes(recolored, [], selected, '2026-12-10T12:03:00.000Z');
    expect(deleted.strokes.map((s) => s.id)).toEqual(['outside']);
    expect(deleted.tombstones).toEqual([{ id: 'inside', deletedAt: '2026-12-10T12:03:00.000Z' }]);
  });

  it('undo/redo bumps stroke updatedAt and tombstone deletedAt monotonically for sync safety', () => {
    const history = createNotebookUndoHistory();
    const s1 = makeHorizontalStroke('s1', 100);
    pushNotebookUndoEntry(history, {
      page: 1,
      before: { strokes: [], tombstones: [] },
      after: { strokes: [s1], tombstones: [] },
    });

    const undone = applyNotebookUndo(
      history,
      () => ({ strokes: [s1], tombstones: [] }),
      '2026-12-10T12:05:00.000Z',
    );
    expect(undone).not.toBeNull();
    expect(undone!.snapshot.strokes).toEqual([]);
    expect(undone!.snapshot.tombstones.map((t) => t.id)).toEqual(['s1']);

    const redone = applyNotebookRedo(
      history,
      () => undone!.snapshot,
      '2026-12-10T12:06:00.000Z',
    );
    expect(redone).not.toBeNull();
    expect(redone!.snapshot.strokes).toHaveLength(1);
    expect(redone!.snapshot.strokes[0]!.updatedAt).toBe('2026-12-10T12:06:00.000Z');
    expect(redone!.snapshot.tombstones).toEqual([]);
  });
});

describe('PA-296: page nav history, save queue, export, and LRU canvas cache', () => {
  it('tracks back/forward visited page history cleanly', () => {
    let h = createInkNavHistory(1);
    expect(canGoBackInkNav(h)).toBe(false);
    expect(canGoForwardInkNav(h)).toBe(false);

    h = pushInkNavPage(h, 1); // duplicate ignored
    expect(h.stack).toEqual([1]);

    h = pushInkNavPage(h, 42);
    h = pushInkNavPage(h, 137);
    expect(canGoBackInkNav(h)).toBe(true);

    const b1 = goBackInkNav(h)!;
    expect(b1.page).toBe(42);
    expect(canGoForwardInkNav(b1.state)).toBe(true);

    const f1 = goForwardInkNav(b1.state)!;
    expect(f1.page).toBe(137);

    // Jumping from a back position truncates forward branch
    const b2 = goBackInkNav(f1.state)!;
    const branched = pushInkNavPage(b2.state, 250);
    expect(branched.stack).toEqual([1, 42, 250]);
    expect(canGoForwardInkNav(branched)).toBe(false);
  });

  it('save queue resolves 409 version_conflict by refetching, merging strokes, and retrying', async () => {
    const remoteStroke = makeHorizontalStroke('remote-s', 200);
    const localStroke = makeHorizontalStroke('local-s', 100);
    let saveCalls = 0;

    const saveInkNotebookPage = vi.fn(
      async (_vaultId: string, req: { path: string; page: number; baseVersion: string | null; data: InkNotebookPageData }) => {
        saveCalls++;
        if (saveCalls === 1) {
          throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' });
        }
        return {
          ok: true as const,
          page: req.page,
          path: 'Planner.ink/page-0001.json',
          version: 'v2-merged',
          size: 512,
          mtimeMs: Date.now(),
          data: req.data,
        };
      },
    );

    const readInkNotebookPage = vi.fn(async () => ({
      state: 'ok' as const,
      exists: true,
      page: 1,
      path: 'Planner.ink/page-0001.json',
      version: 'v1-remote',
      data: {
        version: INK_PAGE_SCHEMA_VERSION,
        page: 1,
        widthPt: 612,
        heightPt: 792,
        strokes: [remoteStroke],
        updatedAt: '2026-12-10T10:05:00.000Z',
      },
    }));

    const onSaveSuccess = vi.fn();
    const queue = new InkPageSaveQueue({
      api: { readInkNotebookPage, saveInkNotebookPage },
      vaultId: 'v1',
      notebookPath: 'Planner.ink.md',
      debounceMs: 5,
      callbacks: { onSaveSuccess },
    });
    queue.setKnownVersion(1, 'v0-old');
    queue.enqueueSave(1, {
      version: INK_PAGE_SCHEMA_VERSION,
      page: 1,
      widthPt: 612,
      heightPt: 792,
      strokes: [localStroke],
      updatedAt: '2026-12-10T10:06:00.000Z',
    });

    queue.flushAll();
    await queue.waitForIdle();
    expect(saveInkNotebookPage).toHaveBeenCalledTimes(2);
    expect(readInkNotebookPage).toHaveBeenCalledTimes(1);
    expect(onSaveSuccess).toHaveBeenCalledTimes(1);
    const [, result, mergedOnConflict] = onSaveSuccess.mock.calls[0]!;
    expect(mergedOnConflict).toBe(true);
    expect(result.data.strokes.map((s: InkNotebookStroke) => s.id).sort()).toEqual(['local-s', 'remote-s']);
    expect(queue.shouldSkipSseRefresh(1, 'v2-merged')).toBe(true);
    queue.dispose();
  });

  it('parses page ranges, flattens vector PDF with ink strokes, and builds valid STORE zip archives', async () => {
    expect(parsePageRange('1, 3-5, 4, 8-10', 20)).toEqual({
      ok: true,
      pages: [1, 3, 4, 5, 8, 9, 10],
    });
    expect(parsePageRange('10-8', 20).ok).toBe(false);
    expect(parsePageRange('0-2', 10).ok).toBe(false);
    expect(parsePageRange('1-99', 10).ok).toBe(false);

    // Create a 3-page vector PDF and flatten pages 1 and 3 with pen + highlighter ink
    const srcDoc = await PDFDocument.create();
    srcDoc.addPage([612, 792]);
    srcDoc.addPage([612, 792]);
    srcDoc.addPage([612, 792]);
    const srcBytes = await srcDoc.save();

    const page1Data: InkNotebookPageData = {
      version: INK_PAGE_SCHEMA_VERSION,
      page: 1,
      widthPt: 612,
      heightPt: 792,
      strokes: [
        makeHorizontalStroke('p1-pen', 120),
        {
          ...makeHorizontalStroke('p1-hl', 200, 40, 300, 20),
          tool: 'highlighter',
          color: '#fde047',
          widthPt: 18,
          opacity: 0.38,
        },
      ],
      updatedAt: '2026-12-10T10:00:00.000Z',
    };
    const outPdfBytes = await exportNotebookPagesToPdfBytes({
      sourcePdfBytes: srcBytes,
      pages: [1, 3],
      getStrokesForPage: async (p) => (p === 1 ? page1Data.strokes : []),
    });
    const outDoc = await PDFDocument.load(outPdfBytes);
    expect(outDoc.getPageCount()).toBe(2);
    // Page 1 has our ExtGState resources for pen alpha + highlighter Multiply
    const p1Resources = outDoc.getPage(0).node.Resources();
    expect(p1Resources?.toString()).toContain('PAInkGS');

    // STORE zip archive check
    const zipBytes = buildStoreZip([
      { name: 'page-0001.png', data: new Uint8Array([137, 80, 78, 71]) },
      { name: 'page-0002.png', data: new Uint8Array([1, 2, 3, 4, 5]) },
    ]);
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
    expect(zipBytes[2]).toBe(0x03);
    expect(zipBytes[3]).toBe(0x04);
    expect(serializeInkNotebookPage(page1Data)).toContain('"version": 2');
  });

  it('bounds PdfCanvasLruCache by entry count and pixel budget and zeroes evicted canvases', () => {
    const cache = new PdfCanvasLruCache({ maxEntries: 2, maxPixels: 1_000_000 });
    const makeFakeCanvas = (w: number, h: number) => ({ width: w, height: h }) as HTMLCanvasElement;

    const c1 = makeFakeCanvas(500, 500);
    const c2 = makeFakeCanvas(500, 500);
    const c3 = makeFakeCanvas(500, 500);

    cache.set({ key: pdfRenderCacheKey(1, 1), pageNumber: 1, renderScale: 1, pixelWidth: 500, pixelHeight: 500, canvas: c1 });
    cache.set({ key: pdfRenderCacheKey(2, 1), pageNumber: 2, renderScale: 1, pixelWidth: 500, pixelHeight: 500, canvas: c2 });
    // Touch page 1 so page 2 becomes LRU
    expect(cache.get(1, 1)?.canvas).toBe(c1);
    cache.set({ key: pdfRenderCacheKey(3, 1), pageNumber: 3, renderScale: 1, pixelWidth: 500, pixelHeight: 500, canvas: c3 });

    // Page 2 evicted and shrunk to 0x0 for iPad GPU release
    expect(cache.get(2, 1)).toBeNull();
    expect(c2.width).toBe(0);
    expect(c2.height).toBe(0);
    expect(cache.size).toBe(2);

    cache.clear();
    expect(c1.width).toBe(0);
    expect(c3.width).toBe(0);
    expect(cache.size).toBe(0);
  });

  it('builds non-crossing semicircular caps for highlighters and trims tiny lift-off hooks', () => {
    const stroke: InkNotebookStroke = {
      ...makeHorizontalStroke('hl-caps', 100, 20, 220, 20),
      tool: 'highlighter',
      color: '#fde047',
      widthPt: 20,
      opacity: 0.45,
    };
    const outline = buildNotebookRibbonOutlinePt(stroke);
    expect(outline.length).toBeGreaterThan(10);

    // Every vertex around the right end cap (x > 220) must sweep monotonically
    // downward in y from +hw (+10) to -hw (-10) with zero bowtie crossing.
    const endCapPts = outline.filter(([x]) => x > 220.5);
    expect(endCapPts.length).toBe(5);
    for (let i = 1; i < endCapPts.length; i++) {
      expect(endCapPts[i]![1]).toBeLessThan(endCapPts[i - 1]![1]);
    }

    // Every vertex around the left start cap (x < 20) must sweep monotonically
    // upward in y from -hw (-10) to +hw (+10) with zero bowtie crossing.
    const startCapPts = outline.filter(([x]) => x < 19.5);
    expect(startCapPts.length).toBe(5);
    for (let i = 1; i < startCapPts.length; i++) {
      expect(startCapPts[i]![1]).toBeGreaterThan(startCapPts[i - 1]![1]);
    }

    // Tiny backward micro-hook at lift-off must be trimmed instead of flipping the end cap.
    const hooked: InkNotebookStroke = {
      ...stroke,
      id: 'hl-hook',
      points: [
        [20, 100, 0.5, 0, 0, 0],
        [120, 100, 0.5, 0, 0, 50],
        [220, 100, 0.5, 0, 0, 100],
        [218, 101, 0.5, 0, 0, 105],
      ],
    };
    const hookedOutline = buildNotebookRibbonOutlinePt(hooked);
    const hookedEndCap = hookedOutline.filter(([x]) => x > 220.5);
    expect(hookedEndCap.length).toBe(5);
    for (let i = 1; i < hookedEndCap.length; i++) {
      expect(hookedEndCap[i]![1]).toBeLessThan(hookedEndCap[i - 1]![1]);
    }
  });

  it('keeps pen stroke body width consistent under noisy Apple Pencil pressure while tapering tips', () => {
    const noisyPts = Array.from({ length: 41 }, (_, i) => {
      const t = i / 40;
      const pressure = i % 2 === 0 ? 0.15 : 0.95;
      const tiltX = i % 2 === 0 ? 5 : 65;
      return [20 + t * 200, 100, pressure, tiltX, -15, i * 8] as [number, number, number, number, number, number];
    });
    const stroke: InkNotebookStroke = {
      id: 'pen-noisy',
      tool: 'pen',
      color: '#111827',
      widthPt: 4,
      opacity: 1,
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:00.000Z',
      points: noisyPts,
    };

    const outline = buildNotebookRibbonOutlinePt(stroke);
    // For a horizontal stroke at y=100, left edge has y > 100 and distance from y=100 is half-width.
    const bodyLeftHalfWidths = outline
      .filter(([x, y]) => x >= 60 && x <= 180 && y > 100)
      .map(([, y]) => y - 100);
    expect(bodyLeftHalfWidths.length).toBeGreaterThan(10);

    const minBodyHw = Math.min(...bodyLeftHalfWidths);
    const maxBodyHw = Math.max(...bodyLeftHalfWidths);
    // Body stays smooth and uniform (no sausage bulges despite alternating 0.15 / 0.95 pressure & 65 deg tilt).
    expect(maxBodyHw / minBodyHw).toBeLessThan(1.15);

    // Exit tip is gently tapered narrower than the middle body.
    const tipHalfWidth = Math.max(
      ...outline.filter(([x, y]) => x >= 219.5 && y > 100).map(([, y]) => y - 100),
    );
    expect(tipHalfWidth).toBeLessThan(minBodyHw * 0.85);
  });

  it('renders highlighter strokes on Canvas 2D with native round-capped multiply stroke()', () => {
    const calls: string[] = [];
    const ctx = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      beginPath: () => calls.push('beginPath'),
      moveTo: () => calls.push('moveTo'),
      lineTo: () => calls.push('lineTo'),
      quadraticCurveTo: () => calls.push('quadraticCurveTo'),
      stroke: () => calls.push(`stroke:${ctx.lineCap}:${ctx.lineJoin}:${ctx.globalCompositeOperation}`),
      fill: () => calls.push('fill'),
      closePath: () => calls.push('closePath'),
      arc: () => calls.push('arc'),
    } as unknown as CanvasRenderingContext2D;

    drawNotebookStrokeOnCanvas(
      ctx,
      {
        tool: 'highlighter',
        color: '#fde047',
        widthPt: 18,
        opacity: 0.45,
        points: [
          [10, 10, 0.5, 0, 0, 0],
          [80, 12, 0.5, 0, 0, 20],
          [150, 10, 0.5, 0, 0, 40],
        ],
      },
      2,
    );

    expect(calls).toContain('stroke:round:round:multiply');
    expect(calls).not.toContain('fill');
  });

  it('orders reversed/out-of-order Safari coalesced events chronologically and spatially', () => {
    const rect = { left: 0, top: 0, width: 612, height: 792 };
    // Case 1: Out-of-order timestamps in getCoalescedEvents()
    const reversedTsEv = {
      pointerType: 'pen',
      clientX: 200,
      clientY: 100,
      pressure: 0.6,
      tiltX: 0,
      tiltY: 0,
      timeStamp: 1030,
      getCoalescedEvents: () => [
        { pointerType: 'pen', clientX: 200, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1030 },
        { pointerType: 'pen', clientX: 160, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1020 },
        { pointerType: 'pen', clientX: 120, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1010 },
      ],
      getPredictedEvents: () => [],
    } as unknown as PointerEvent;

    const r1 = extractNotebookPointerSamples(reversedTsEv, rect, 612, 792, 1000, 1000);
    expect(r1.coalesced.map((p) => p[0])).toEqual([120, 160, 200]);

    // Case 2: Equal timestamps delivered in reverse spatial order relative to prevCommittedPoint
    const reversedSpatialEv = {
      pointerType: 'pen',
      clientX: 240,
      clientY: 100,
      pressure: 0.6,
      tiltX: 0,
      tiltY: 0,
      timeStamp: 1040,
      getCoalescedEvents: () => [
        { pointerType: 'pen', clientX: 240, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1040 },
        { pointerType: 'pen', clientX: 220, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1040 },
        { pointerType: 'pen', clientX: 205, clientY: 100, pressure: 0.6, tiltX: 0, tiltY: 0, timeStamp: 1040 },
      ],
      getPredictedEvents: () => [],
    } as unknown as PointerEvent;

    const r2 = extractNotebookPointerSamples(
      reversedSpatialEv,
      rect,
      612,
      792,
      1000,
      1000,
      [200, 100, 0.6, 0, 0, 30],
    );
    expect(r2.coalesced.map((p) => Math.round(p[0]))).toEqual([205, 220, 240]);
  });

  it('renders opaque pen strokes on Canvas 2D with twist-proof round-capped stroke() segments', () => {
    const strokeWidths: number[] = [];
    let fillCount = 0;
    const ctx = {
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {},
      stroke: () => {
        expect(ctx.lineCap).toBe('round');
        expect(ctx.lineJoin).toBe('round');
        strokeWidths.push(ctx.lineWidth);
      },
      fill: () => {
        fillCount += 1;
      },
      closePath: () => {},
      arc: () => {},
    } as unknown as CanvasRenderingContext2D;

    // Even with frame-boundary backtrack glitches, opaque pen renders cleanly via stroke() without ribbon fill()
    drawNotebookStrokeOnCanvas(
      ctx,
      {
        tool: 'pen',
        color: '#111827',
        widthPt: 4,
        opacity: 1,
        points: [
          [10, 50, 0.5, 0, 0, 0],
          [40, 50, 0.2, 0, 0, 10],
          [37, 50, 0.9, 0, 0, 12], // backward glitch
          [80, 50, 0.8, 0, 0, 20],
          [120, 50, 0.5, 0, 0, 30],
        ],
      },
      2,
    );

    expect(fillCount).toBe(0);
    expect(strokeWidths.length).toBeGreaterThan(2);
    // Exit tip tapers narrower than the middle body
    const midWidth = strokeWidths[Math.floor(strokeWidths.length / 2)]!;
    const lastWidth = strokeWidths[strokeWidths.length - 1]!;
    expect(lastWidth).toBeLessThan(midWidth);
  });
});
