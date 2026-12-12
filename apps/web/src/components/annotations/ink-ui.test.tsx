import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationInkStroke,
} from '@pocketagent/protocol';
import { AnnotationSelectionBar, type SelectionSnapshot } from './AnnotationSelectionBar.js';
import { AnnotationsPanel } from './AnnotationsPanel.js';
import { DiagramInkOverlay } from './DiagramInkOverlay.js';
import {
  InkCanvas,
  applyStrokeEraseAtPoint,
  createInkStrokeHistory,
  pushInkStrokeHistory,
  redoInkStrokeHistory,
  shouldInkCanvasAcceptPointer,
  shouldInkCanvasPreventTouch,
  undoInkStrokeHistory,
} from './InkCanvas.js';
import { PencilHighlightOverlay } from './PencilHighlightOverlay.js';
import { PencilPalette } from './PencilPalette.js';
import { ProseInkOverlay, type ResolvedProseInkEntry } from './ProseInkOverlay.js';
import { SketchCalloutCard } from './SketchCalloutCard.js';
import {
  PENCIL_SWIPE_THRESHOLD_PX,
  isPenSwipeMovement,
  shouldIgnorePencilTarget,
  shouldPreventStylusTouch,
} from './usePencilHighlight.js';
import {
  matchesAnnotationFilter,
  orderResolvedForPanel,
  type NoteSelectionAnchor,
} from './helpers.js';

const ULID_A = '01J00000000000000000000501';
const ULID_B = '01J00000000000000000000502';
const ULID_C = '01J00000000000000000000503';
const ULID_D = '01J00000000000000000000504';

function makeStroke(over: Partial<NoteAnnotationInkStroke> = {}): NoteAnnotationInkStroke {
  return {
    id: 'st_1',
    tool: 'pen',
    color: '#2563eb',
    width: 3.5,
    opacity: 1,
    points: [
      [0.15, 0.2, 0.5],
      [0.5, 0.5, 0.8],
      [0.85, 0.4, 0.7],
    ],
    ...over,
  };
}

function makeInkAnnotation(
  mode: NoteAnnotationInkData['mode'],
  over: Partial<NoteAnnotation> = {},
): NoteAnnotation {
  return {
    id: ULID_A,
    kind: 'ink',
    anchorType: mode === 'diagram_overlay' ? 'image' : 'block',
    color: 'blue',
    calloutStyle: null,
    displayMode: mode === 'sketch_card' ? 'inline' : 'popover',
    matchAll: false,
    title: mode === 'sketch_card' ? 'Hash ring diagram' : null,
    body: '',
    quote: {
      exact: mode === 'sketch_card' ? 'Virtual nodes balance load' : '',
      prefix: '',
      suffix: '',
    },
    startOffset: 0,
    endOffset: 0,
    headingAnchor: 'ring-balance',
    targetRef: mode === 'diagram_overlay' ? 'Assets/ring.png#0' : 'ring-balance:p:1a2b3c4d',
    source: 'user',
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    inkData: {
      version: 1,
      mode,
      refWidth: 800,
      refHeight: 400,
      strokes: [makeStroke()],
    },
    ...over,
  };
}

describe('PA-285: Apple Pencil swipe-to-highlight & quick pill', () => {
  it('enforces stylus-only touch prevention, <=8px tap threshold, and interactive target exclusion', () => {
    expect(PENCIL_SWIPE_THRESHOLD_PX).toBe(8);

    // Stylus single touch on prose -> preventDefault
    const proseEl = { nodeType: 1, closest: () => null } as unknown as Element;
    const linkEl = { nodeType: 1, closest: () => ({}) } as unknown as Element;

    expect(
      shouldPreventStylusTouch({
        enabled: true,
        touchCount: 1,
        touchType: 'stylus',
        target: proseEl,
      }),
    ).toBe(true);

    // Finger touch -> native scroll
    expect(
      shouldPreventStylusTouch({
        enabled: true,
        touchCount: 1,
        touchType: 'direct',
        target: proseEl,
      }),
    ).toBe(false);

    // Multi-touch pinch -> native zoom
    expect(
      shouldPreventStylusTouch({
        enabled: true,
        touchCount: 2,
        touchType: 'stylus',
        target: proseEl,
      }),
    ).toBe(false);

    // Interactive target -> not hijacked
    expect(shouldIgnorePencilTarget(linkEl)).toBe(true);
    expect(shouldIgnorePencilTarget(proseEl)).toBe(false);
    expect(
      shouldPreventStylusTouch({
        enabled: true,
        touchCount: 1,
        touchType: 'stylus',
        target: linkEl,
      }),
    ).toBe(false);

    // Disabled -> never prevents
    expect(
      shouldPreventStylusTouch({
        enabled: false,
        touchCount: 1,
        touchType: 'stylus',
        target: proseEl,
      }),
    ).toBe(false);

    // <= 8 px = tap, > 8 px = swipe
    expect(isPenSwipeMovement(100, 100, 108, 100)).toBe(false);
    expect(isPenSwipeMovement(100, 100, 105, 105)).toBe(false); // ~7.07px
    expect(isPenSwipeMovement(100, 100, 109, 100)).toBe(true);
  });

  it('renders PencilHighlightOverlay live preview rects and post-highlight quick pill', () => {
    const anchor: NoteSelectionAnchor = {
      vaultId: 'v1',
      notePath: 'Topics/Hashing.md',
      noteTitle: 'Hashing',
      exact: 'virtual nodes',
      prefix: 'Using ',
      suffix: ' balances partitions',
      startOffset: 6,
      endOffset: 19,
      headingAnchor: 'ring-balance',
      headingLabel: 'Ring Balance',
    };
    const html = renderToStaticMarkup(
      <PencilHighlightOverlay
        previewRects={[{ top: 100, left: 40, width: 120, height: 22 }]}
        activeColor="yellow"
        postHighlight={{
          annotationId: ULID_A,
          color: 'yellow',
          anchor,
          top: 132,
          left: 160,
        }}
        onRecolor={() => {}}
        onConvertToRemark={() => {}}
        onConvertToCallout={() => {}}
        onAskAi={() => {}}
        onTranslate={() => {}}
        onUndo={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(html).toContain('pa-pencil-preview-layer');
    expect(html).toContain('pa-pencil-preview-rect pa-ann-color-yellow');
    expect(html).toContain('pa-pencil-quick-pill');
    expect(html).toContain('+ Remark');
    expect(html).toContain('+ Callout');
    expect(html).toContain('Ask AI');
    expect(html).toContain('Translate');
    expect(html).toContain('Undo');
    expect(html).toContain('data-annotation-ui="true"');
  });
});

describe('PA-285: InkCanvas palm rejection, eraser & SVG rendering', () => {
  it('enforces Pencil Only palm rejection vs Touch + Pen mode', () => {
    // Pencil Only ON -> pen draws, touch & mouse ignored
    expect(shouldInkCanvasAcceptPointer(true, 'pen')).toBe(true);
    expect(shouldInkCanvasAcceptPointer(true, 'touch')).toBe(false);
    expect(shouldInkCanvasAcceptPointer(true, 'mouse', 0)).toBe(false);

    // Touch + Pen toggled -> touch, mouse primary, and pen draw
    expect(shouldInkCanvasAcceptPointer(false, 'pen')).toBe(true);
    expect(shouldInkCanvasAcceptPointer(false, 'touch')).toBe(true);
    expect(shouldInkCanvasAcceptPointer(false, 'mouse', 0)).toBe(true);
    expect(shouldInkCanvasAcceptPointer(false, 'mouse', 2)).toBe(false);

    // Non-passive touchstart/touchmove prevention: stylus only when Pencil Only is ON
    expect(
      shouldInkCanvasPreventTouch({
        interactive: true,
        pencilOnly: true,
        touchCount: 1,
        touchType: 'stylus',
      }),
    ).toBe(true);
    expect(
      shouldInkCanvasPreventTouch({
        interactive: true,
        pencilOnly: true,
        touchCount: 1,
        touchType: 'direct',
      }),
    ).toBe(false);
    // Multi-touch pinch-zoom is never prevented
    expect(
      shouldInkCanvasPreventTouch({
        interactive: true,
        pencilOnly: false,
        touchCount: 2,
        touchType: 'direct',
      }),
    ).toBe(false);
    // Touch + Pen prevents 1-finger scroll while drawing
    expect(
      shouldInkCanvasPreventTouch({
        interactive: true,
        pencilOnly: false,
        touchCount: 1,
        touchType: 'direct',
      }),
    ).toBe(true);
  });

  it('erases targeted strokes and renders data-annotation-ui viewBox="0 0 1 1" SVG paths', () => {
    const s1 = makeStroke({ id: 's1' });
    const s2 = makeStroke({
      id: 's2',
      tool: 'highlighter',
      color: '#f97316',
      width: 20,
      opacity: 0.34,
      points: [
        [0.1, 0.85, 0.5],
        [0.9, 0.85, 0.5],
      ],
    });
    const afterErase = applyStrokeEraseAtPoint([s1, s2], 0.5, 0.85, 800, 400);
    expect(afterErase).not.toBeNull();
    expect(afterErase!.map((s) => s.id)).toEqual(['s1']);
    expect(applyStrokeEraseAtPoint([s1], 0.95, 0.95, 800, 400)).toBeNull();

    // Undo / redo history stack around draw & erase operations
    const hist = createInkStrokeHistory();
    expect(undoInkStrokeHistory(hist, [s1])).toBeNull();
    let cur = [s1];
    expect(pushInkStrokeHistory(hist, cur)).toEqual({ canUndo: true, canRedo: false });
    cur = [s1, s2];
    expect(pushInkStrokeHistory(hist, cur)).toEqual({ canUndo: true, canRedo: false });
    cur = afterErase!;
    const undoneErase = undoInkStrokeHistory(hist, cur)!;
    expect(undoneErase.strokes.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(undoneErase.state).toEqual({ canUndo: true, canRedo: true });
    const undoneDraw = undoInkStrokeHistory(hist, undoneErase.strokes)!;
    expect(undoneDraw.strokes.map((s) => s.id)).toEqual(['s1']);
    expect(undoneDraw.state).toEqual({ canUndo: false, canRedo: true });
    const redone = redoInkStrokeHistory(hist, undoneDraw.strokes)!;
    expect(redone.strokes.map((s) => s.id)).toEqual(['s1', 's2']);
    // New edit clears redo stack
    expect(pushInkStrokeHistory(hist, redone.strokes)).toEqual({ canUndo: true, canRedo: false });
    expect(redoInkStrokeHistory(hist, [s1])).toBeNull();

    const html = renderToStaticMarkup(
      <InkCanvas
        strokes={[s1, s2]}
        refWidth={800}
        refHeight={400}
        interactive={true}
        pencilOnly={true}
      />,
    );
    expect(html).toContain('viewBox="0 0 1 1"');
    expect(html).toContain('data-annotation-ui="true"');
    expect(html).toContain('data-pencil-only="true"');
    expect(html).toContain('<path');
    expect(html).toContain('mix-blend-mode:multiply');
  });
});

describe('PA-285: PencilPalette & AnnotationSelectionBar + Sketch', () => {
  it('renders PencilPalette with tools, 6 colors, S/M/L widths, palm toggle, undo/redo, and quick actions', () => {
    const html = renderToStaticMarkup(
      <PencilPalette
        open={true}
        tool="pen"
        color="#0f172a"
        widthPreset="M"
        pencilOnly={true}
        pageInkActive={false}
        canUndo={true}
        canRedo={false}
        onSelectTool={() => {}}
        onSelectColor={() => {}}
        onSelectWidth={() => {}}
        onTogglePencilOnly={() => {}}
        onUndo={() => {}}
        onRedo={() => {}}
        onInsertSketchCard={() => {}}
        onTogglePageInk={() => {}}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('data-annotation-ui="true"');
    expect(html).toContain('Text Highlighter');
    expect(html).toContain('aria-label="Pen"');
    expect(html).toContain('Ink Highlighter');
    expect(html).toContain('aria-label="Eraser"');
    expect(html).toContain('aria-label="Undo"');
    expect(html).toContain('aria-label="Redo"');
    expect(html).toContain('Ink Black');
    expect(html).toContain('Purple');
    expect(html).toContain('Stroke width S');
    expect(html).toContain('Stroke width M');
    expect(html).toContain('Stroke width L');
    expect(html).toContain('Pencil Only');
    expect(html).toContain('Insert Sketch Card');
    expect(html).toContain('Page Ink');
  });

  it('renders + Sketch action in AnnotationSelectionBar when onStartSketch is provided', () => {
    const anchor: NoteSelectionAnchor = {
      vaultId: 'v1',
      notePath: 'Topics/Hashing.md',
      noteTitle: 'Hashing',
      exact: 'virtual nodes',
      prefix: 'Adding ',
      suffix: ' reduces variance',
      startOffset: 7,
      endOffset: 20,
      headingAnchor: 'ring-balance',
      headingLabel: 'Ring Balance',
    };
    const snap: SelectionSnapshot = {
      text: 'virtual nodes',
      top: 120,
      left: 300,
      below: false,
      anchor,
      rect: { top: 130, left: 250, bottom: 150, width: 100, height: 20 },
    };
    const html = renderToStaticMarkup(
      <AnnotationSelectionBar
        containerRef={{ current: null }}
        vaultId="v1"
        notePath="Topics/Hashing.md"
        noteTitle="Hashing"
        onQuickHighlight={() => {}}
        onStartCompose={() => {}}
        onStartSketch={() => {}}
        onAskAi={() => {}}
        testSnapshot={snap}
        testMode="desktop"
      />,
    );
    expect(html).toContain('+ Sketch');
  });
});

describe('PA-285: DiagramInkOverlay, SketchCalloutCard, ProseInkOverlay & AnnotationsPanel Ink filter', () => {
  it('renders DiagramInkOverlay with normalized viewBox="0 0 1 1" and Ask AI about marked-up diagram', () => {
    const diagramAnn = makeInkAnnotation('diagram_overlay');
    const html = renderToStaticMarkup(
      <DiagramInkOverlay
        targetRef="Assets/ring.png#0"
        alt="Hash ring architecture"
        rect={{ top: 20, left: 0, width: 640, height: 320 }}
        annotation={diagramAnn}
        editing={true}
        onActivateMarkup={() => {}}
        onDeactivateMarkup={() => {}}
        onChangeInkData={() => {}}
        onAskAiWithImage={vi.fn()}
      />,
    );
    expect(html).toContain('viewBox="0 0 1 1"');
    expect(html).toContain('data-diagram-target="Assets/ring.png#0"');
    expect(html).toContain('Done');
    expect(html).toContain('Ask AI about marked-up diagram');
    expect(html).toContain('data-annotation-ui="true"');
  });

  it('renders SketchCalloutCard with dot-grid canvas, title input, tools, and Ask AI about this sketch', () => {
    const sketchAnn = makeInkAnnotation('sketch_card');
    const html = renderToStaticMarkup(
      <SketchCalloutCard
        annotation={sketchAnn}
        onChangeInkData={() => {}}
        onChangeTitle={() => {}}
        onDelete={() => {}}
        onAskAiWithImage={() => {}}
      />,
    );
    expect(html).toContain('pa-sketch-card');
    expect(html).toContain('pa-sketch-pad-wrap');
    expect(html).toContain('value="Hash ring diagram"');
    expect(html).toContain('Ask AI about this sketch');
    expect(html).toContain('data-annotation-ui="true"');
  });

  it('renders ProseInkOverlay normally on matching widths and shows narrow-viewport chip fallback when >25% narrower', () => {
    const normalAnn = makeInkAnnotation('prose_overlay', {
      id: ULID_C,
      inkData: {
        version: 1,
        mode: 'prose_overlay',
        refWidth: 800,
        refHeight: 120,
        strokes: [makeStroke()],
      },
    });
    const narrowAnn = makeInkAnnotation('prose_overlay', {
      id: ULID_D,
      targetRef: 'ring-balance:p:deadbeef',
      inkData: {
        version: 1,
        mode: 'prose_overlay',
        refWidth: 800,
        refHeight: 120,
        strokes: [makeStroke()],
      },
    });

    const entries: ResolvedProseInkEntry[] = [
      {
        annotation: normalAnn,
        targetRef: normalAnn.targetRef!,
        rect: { top: 10, left: 0, width: 720, height: 110 },
        headingAnchor: 'ring-balance',
        quoteExcerpt: 'Normal viewport block',
        widthMismatch: false,
      },
      {
        annotation: narrowAnn,
        targetRef: narrowAnn.targetRef!,
        rect: { top: 140, left: 0, width: 350, height: 220 },
        headingAnchor: 'ring-balance',
        quoteExcerpt: 'Narrow viewport block',
        widthMismatch: true,
      },
    ];

    const html = renderToStaticMarkup(
      <ProseInkOverlay
        bodyRef={{ current: null }}
        annotations={[normalAnn, narrowAnn]}
        pageInkActive={false}
        tool="pen"
        color="#0f172a"
        strokeWidth={3.5}
        pencilOnly={true}
        onSaveBlockInk={() => {}}
        onDeleteAnnotation={() => {}}
        testEntries={entries}
      />,
    );
    expect(html).toContain(`data-ann-ink-id="${ULID_C}"`);
    expect(html).toContain('pa-prose-ink-box');
    expect(html).toContain(`data-ann-ink-id="${ULID_D}"`);
    expect(html).toContain('Ink markup (drawn on wider screen)');
  });

  it('exposes Ink filter chip, SVG thumbnails, and coarse-pointer CSS tokens', () => {
    const diagramAnn = makeInkAnnotation('diagram_overlay', { id: ULID_A });
    const sketchAnn = makeInkAnnotation('sketch_card', { id: ULID_B });
    expect(matchesAnnotationFilter(diagramAnn, 'ink', '')).toBe(true);
    expect(matchesAnnotationFilter(diagramAnn, 'ink', 'diagram')).toBe(true);
    expect(matchesAnnotationFilter(diagramAnn, 'callout', '')).toBe(false);
    expect(orderResolvedForPanel([], [diagramAnn, sketchAnn]).map((a) => a.id)).toEqual([
      ULID_A,
      ULID_B,
    ]);

    const panelHtml = renderToStaticMarkup(
      <AnnotationsPanel
        variant="docked"
        annotations={[diagramAnn, sketchAnn]}
        resolved={[]}
        orphaned={[]}
        annotationsVisible={true}
        sidecarState="ok"
        onToggleAnnotationsVisible={() => {}}
        onFocusAnnotation={() => {}}
        onEditAnnotation={() => {}}
        onDeleteAnnotation={() => {}}
        onStartReattach={() => {}}
        onClose={() => {}}
      />,
    );
    expect(panelHtml).toContain('>Ink<');
    expect(panelHtml).toContain('Diagram Ink');
    expect(panelHtml).toContain('Sketch');
    expect(panelHtml).toContain('pa-ann-card-ink-thumb');

    // Verify PA-285 CSS classes & coarse-pointer rules exist in apps/web/src/styles.css
    const cssPath = path.resolve(import.meta.dirname, '../../styles.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    expect(css).toContain('.pa-pencil-palette');
    expect(css).toContain('.pa-diagram-ink-box');
    expect(css).toContain('.pa-sketch-pad-wrap');
    expect(css).toContain('.pa-prose-ink-mismatch-chip');
    expect(css).toContain('.pa-sketch-title-input');
    expect(css).toContain('.pa-ann-cm-ink-chip');
    expect(css).toContain('min-width: 44px;');
  });
});
