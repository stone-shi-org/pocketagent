import { describe, expect, it } from 'vitest';
import {
  MAX_INK_DATA_BYTES,
  MAX_INK_STROKES,
  validateInkModeForAnchorType,
  validateNoteAnnotationInkData,
  type NoteAnnotationInkData,
  type NoteAnnotationInkPoint,
  type NoteAnnotationInkStroke,
} from '@pocketagent/protocol';
import {
  buildBlockFingerprint,
  buildInkStrokeSvgPath,
  enforceInkLimits,
  findEligibleVaultImages,
  findHitStrokeIndex,
  isWidthMismatch,
  matchBlockFingerprint,
  measureInkDataBytes,
  normalizedToPixel,
  parseBlockFingerprint,
  parseVaultImageUrl,
  pixelToNormalized,
  quantizePoint,
  simplifyAndQuantizeStroke,
  simplifyPointsRdp,
} from './ink-engine.js';

function makeInkData(over: Partial<NoteAnnotationInkData> = {}): NoteAnnotationInkData {
  return {
    version: 1,
    mode: 'diagram_overlay',
    refWidth: 800,
    refHeight: 400,
    strokes: [
      {
        id: 'st_1',
        tool: 'pen',
        color: '#2563eb',
        width: 3.5,
        opacity: 1,
        points: [
          [0.1, 0.2, 0.5],
          [0.25, 0.35, 0.75],
          [0.45, 0.4, 0.9],
        ],
      },
    ],
    ...over,
  };
}

describe('PA-285: Vector ink engine (ported from IQB learning-ink-engine.test.ts)', () => {
  it('round-trips normalized [0..1] <-> pixel coordinates accurately', () => {
    const [nx, ny] = pixelToNormalized(200, 150, 800, 600);
    expect(nx).toBeCloseTo(0.25, 5);
    expect(ny).toBeCloseTo(0.25, 5);

    const [px, py] = normalizedToPixel(nx, ny, 800, 600);
    expect(px).toBeCloseTo(200, 5);
    expect(py).toBeCloseTo(150, 5);

    // Clamped vs margin-bleed
    expect(pixelToNormalized(-40, 700, 800, 600, true)).toEqual([0, 1]);
    expect(pixelToNormalized(-40, 660, 800, 600, false)).toEqual([-0.05, 1.1]);
  });

  it('simplifies collinear points via RDP, quantizes coordinates, and enforces <=500 strokes & <=100KB caps', () => {
    const pts: NoteAnnotationInkPoint[] = [];
    for (let i = 0; i < 100; i++) {
      pts.push([i * 5, 100 + (i % 2 === 0 ? 0.1 : -0.1), 0.5]);
    }
    const simplified = simplifyPointsRdp(pts, 1.0);
    expect(simplified.length).toBeLessThan(5);
    expect(simplified[0]).toEqual(pts[0]);
    expect(simplified[simplified.length - 1]).toEqual(pts[pts.length - 1]);

    expect(quantizePoint([0.1234567, 0.9876543, 0.67891])).toEqual([0.1235, 0.9877, 0.679]);

    const denseStroke: NoteAnnotationInkStroke = {
      id: 'dense_1',
      tool: 'pen',
      color: '#0f172a',
      width: 3.5,
      opacity: 1,
      points: Array.from({ length: 120 }, (_, i) => [
        i / 120,
        0.5 + Math.sin(i * 0.2) * 0.0002,
        0.654321,
      ]),
    };
    const compact = simplifyAndQuantizeStroke(denseStroke, 800, 400);
    expect(compact.points.length).toBeLessThan(20);
    expect(compact.points[0]![2]).toBe(0.654);

    // Exceeding 500 strokes -> trimmed to 500 (newest kept)
    const manyStrokes: NoteAnnotationInkStroke[] = Array.from({ length: 560 }, (_, idx) => ({
      id: `s_${idx}`,
      tool: 'pen',
      color: '#0f172a',
      width: 2,
      opacity: 1,
      points: [
        [0.1, 0.1, 0.5],
        [0.2, 0.2, 0.5],
      ],
    }));
    const cappedCount = enforceInkLimits(makeInkData({ strokes: manyStrokes }));
    expect(cappedCount.strokes.length).toBe(MAX_INK_STROKES);
    expect(cappedCount.strokes[0]!.id).toBe('s_60');

    // Exceeding 100 KB serialized JSON -> reduced below MAX_INK_DATA_BYTES (including updatedAt headroom)
    const hugePoints: NoteAnnotationInkPoint[] = Array.from({ length: 150 }, (_, i) => [
      Number(((i / 150) * 0.9 + 0.05).toFixed(4)),
      Number((0.5 + Math.sin(i * 0.7) * 0.2).toFixed(4)),
      0.5,
    ]);
    const heavyStrokes: NoteAnnotationInkStroke[] = Array.from({ length: 45 }, (_, idx) => ({
      id: `heavy_${idx}`,
      tool: 'pen',
      color: '#2563eb',
      width: 3,
      opacity: 1,
      points: hugePoints,
    }));
    const heavyInk = makeInkData({ strokes: heavyStrokes });
    expect(measureInkDataBytes(heavyInk)).toBeGreaterThan(MAX_INK_DATA_BYTES);
    const bounded = enforceInkLimits(heavyInk);
    expect(measureInkDataBytes(bounded)).toBeLessThanOrEqual(MAX_INK_DATA_BYTES);
    // Even with a server-stamped updatedAt, it stays under MAX_INK_DATA_BYTES
    const withUpdatedAt = { ...bounded, updatedAt: '2026-12-11T18:00:00.000Z' };
    expect(validateNoteAnnotationInkData(withUpdatedAt).ok).toBe(true);
  });

  it('builds smooth pressure-variable SVG ribbon paths and hit-tests strokes for eraser', () => {
    const penStroke: NoteAnnotationInkStroke = {
      id: 'pen_1',
      tool: 'pen',
      color: '#0f172a',
      width: 4,
      opacity: 1,
      points: [
        [0.1, 0.2, 0.2],
        [0.3, 0.25, 0.6],
        [0.6, 0.4, 1.0],
      ],
    };
    const pathNorm = buildInkStrokeSvgPath(penStroke, 800, 400, 'normalized');
    expect(pathNorm.startsWith('M ')).toBe(true);
    expect(pathNorm.endsWith(' Z')).toBe(true);
    expect(pathNorm).toContain(' Q ');
    expect(pathNorm).not.toContain('NaN');

    const dotStroke: NoteAnnotationInkStroke = {
      id: 'dot_1',
      tool: 'highlighter',
      color: '#f97316',
      width: 16,
      opacity: 0.34,
      points: [[0.5, 0.5, 0.5]],
    };
    const dotPath = buildInkStrokeSvgPath(dotStroke, 500, 500, 'pixel');
    expect(dotPath.startsWith('M ')).toBe(true);
    expect(dotPath.endsWith(' Z')).toBe(true);
    expect(dotPath).not.toContain('NaN');

    // Hit test for stroke eraser
    expect(findHitStrokeIndex([penStroke, dotStroke], 0.5, 0.5, 500, 500)).toBe(1);
    expect(findHitStrokeIndex([penStroke, dotStroke], 0.3, 0.25, 800, 400)).toBe(0);
    expect(findHitStrokeIndex([penStroke, dotStroke], 0.95, 0.95, 800, 400)).toBe(-1);
  });

  it('matches block fingerprints deterministically and detects >25% viewport width mismatches', () => {
    const fp = buildBlockFingerprint('ring-balance', 'p', '  Virtual   nodes reduce variance. ');
    expect(fp).toMatch(/^ring-balance:p:[0-9a-f]{8}$/);
    expect(parseBlockFingerprint(fp)).toEqual({
      headingAnchor: 'ring-balance',
      tag: 'p',
      hash: fp.split(':')[2],
    });

    const blocks = [
      { headingAnchor: 'intro', tagName: 'P', textContent: 'Overview of consistent hashing.' },
      { headingAnchor: 'ring-balance', tagName: 'P', textContent: 'Virtual nodes reduce variance.' },
      { headingAnchor: 'ring-balance', tagName: 'PRE', textContent: 'Virtual nodes reduce variance.' },
    ];
    expect(matchBlockFingerprint(blocks, fp)).toBe(1);

    // Fallback when heading id was renamed
    const renamedFp = buildBlockFingerprint('old-heading-id', 'p', 'Virtual nodes reduce variance.');
    expect(matchBlockFingerprint(blocks, renamedFp)).toBe(1);

    // Width mismatch (>25%)
    expect(isWidthMismatch(700, 800)).toBe(false); // 12.5%
    expect(isWidthMismatch(600, 800)).toBe(false); // exactly 25% -> ok
    expect(isWidthMismatch(599, 800)).toBe(true); // > 25%
    expect(isWidthMismatch(360, 820)).toBe(true); // iPad -> iPhone
  });

  it('parses standalone & Hub vault image URLs and finds eligible vault images with occurrence refs', () => {
    expect(
      parseVaultImageUrl('/api/doc-workspaces/ws-1/files/download?path=Assets%2Farch.png&inline=1'),
    ).toEqual({ vaultId: 'ws-1', relPath: 'Assets/arch.png' });

    expect(
      parseVaultImageUrl(
        'https://hub.example.com/h/host-1/api/doc-workspaces/ws-2/files/download?path=Diagrams%2Fring%20v2.svg&inline=1',
      ),
    ).toEqual({ vaultId: 'ws-2', relPath: 'Diagrams/ring v2.svg' });

    // Non-vault or traversal URLs rejected
    expect(parseVaultImageUrl('data:image/svg+xml;base64,abc')).toBeNull();
    expect(parseVaultImageUrl('https://external.example.com/pic.png')).toBeNull();
    expect(parseVaultImageUrl('/api/doc-workspaces/ws-1/files/download?path=../secret.png')).toBeNull();

    // Minimal fake DOM to verify findEligibleVaultImages skips Excalidraw/tiny/annotation-ui imgs
    const makeImg = (opts: {
      src: string;
      alt?: string;
      classes?: string[];
      w?: number;
      h?: number;
      parentClasses?: string[];
      parentAttrs?: Record<string, string>;
    }) => {
      const parent = {
        nodeType: 1,
        parentNode: null as unknown,
        classList: { contains: (c: string) => Boolean(opts.parentClasses?.includes(c)) },
        getAttribute: (k: string) => opts.parentAttrs?.[k] ?? null,
      };
      const img = {
        nodeType: 1,
        tagName: 'IMG',
        parentNode: parent,
        src: opts.src,
        alt: opts.alt ?? '',
        naturalWidth: opts.w ?? 400,
        naturalHeight: opts.h ?? 240,
        classList: { contains: (c: string) => Boolean(opts.classes?.includes(c)) },
        getAttribute: (k: string) =>
          k === 'src' ? opts.src : k === 'alt' ? (opts.alt ?? null) : null,
        getBoundingClientRect: () => ({ width: opts.w ?? 400, height: opts.h ?? 240 }),
        compareDocumentPosition: () => 0,
      };
      return img;
    };

    const imgA0 = makeImg({
      src: '/api/doc-workspaces/ws-1/files/download?path=Assets%2Farch.png&inline=1',
      alt: 'Architecture',
    });
    const imgA1 = makeImg({
      src: '/api/doc-workspaces/ws-1/files/download?path=Assets%2Farch.png&inline=1',
      alt: 'Architecture again',
    });
    const imgExcalidraw = makeImg({
      src: '/api/doc-workspaces/ws-1/files/download?path=Drawings%2Fd.png&inline=1',
      classes: ['note-embed-excalidraw-img'],
    });
    const imgTinyIcon = makeImg({
      src: '/api/doc-workspaces/ws-1/files/download?path=Icons%2Fbadge.png&inline=1',
      w: 16,
      h: 16,
    });
    const imgInAnnUi = makeImg({
      src: '/api/doc-workspaces/ws-1/files/download?path=Assets%2Fthumb.png&inline=1',
      parentAttrs: { 'data-annotation-ui': 'true' },
    });
    const imgExternal = makeImg({ src: 'https://example.com/logo.png' });

    const fakeRoot = {
      querySelectorAll: (sel: string) => {
        if (sel === 'img') {
          return [imgA0, imgExcalidraw, imgTinyIcon, imgInAnnUi, imgExternal, imgA1];
        }
        return [];
      },
    } as unknown as HTMLElement;

    const found = findEligibleVaultImages(fakeRoot);
    expect(found.map((f) => f.targetRef)).toEqual(['Assets/arch.png#0', 'Assets/arch.png#1']);
    expect(found[0]!.alt).toBe('Architecture');
    expect(found[1]!.occurrenceIndex).toBe(1);
  });
});

describe('PA-285: Protocol ink validation', () => {
  it('rejects raw SVG/HTML injection, extra keys, bad colors, HTML stroke IDs, >500 strokes, and >100KB payloads', () => {
    // Raw SVG / extra keys rejected
    const withSvg = validateNoteAnnotationInkData({
      ...makeInkData(),
      svg: '<svg><script>alert(1)</script></svg>',
    });
    expect(withSvg.ok).toBe(false);

    // XSS in color rejected
    const badColor = validateNoteAnnotationInkData(
      makeInkData({
        strokes: [
          {
            id: 's1',
            tool: 'pen',
            color: 'red; background: url(javascript:alert(1))',
            width: 2,
            opacity: 1,
            points: [[0.1, 0.1, 0.5]],
          },
        ],
      }),
    );
    expect(badColor.ok).toBe(false);

    // HTML in stroke id rejected
    const badId = validateNoteAnnotationInkData(
      makeInkData({
        strokes: [
          {
            id: '<img src=x onerror=alert(1)>',
            tool: 'pen',
            color: '#0f172a',
            width: 2,
            opacity: 1,
            points: [[0.1, 0.1, 0.5]],
          },
        ],
      }),
    );
    expect(badId.ok).toBe(false);

    // >500 strokes rejected
    const tooMany = validateNoteAnnotationInkData(
      makeInkData({
        strokes: Array.from({ length: 501 }, (_, i) => ({
          id: `s_${i}`,
          tool: 'pen',
          color: '#0f172a',
          width: 2,
          opacity: 1,
          points: [[0.1, 0.1, 0.5]],
        })),
      }),
    );
    expect(tooMany.ok).toBe(false);

    // >100KB serialized JSON rejected with too_large
    const massivePoints: NoteAnnotationInkPoint[] = Array.from({ length: 10_000 }, (_, i) => [
      Number((i / 10_000).toFixed(4)),
      0.5,
      0.5,
    ]);
    const tooBig = validateNoteAnnotationInkData(
      makeInkData({
        strokes: [
          {
            id: 'big_1',
            tool: 'pen',
            color: '#0f172a',
            width: 2,
            opacity: 1,
            points: massivePoints,
          },
        ],
      }),
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) {
      expect(tooBig.code).toBe('too_large');
    }

    // Mode vs anchorType validation
    expect(validateInkModeForAnchorType('diagram_overlay', 'image', 'Assets/ring.png#0', '').ok).toBe(true);
    expect(validateInkModeForAnchorType('diagram_overlay', 'block', 'Assets/ring.png#0', '').ok).toBe(false);
    expect(validateInkModeForAnchorType('prose_overlay', 'block', 'h:p:12345678', '').ok).toBe(true);
    expect(validateInkModeForAnchorType('prose_overlay', 'image', 'h:p:12345678', '').ok).toBe(false);
    expect(validateInkModeForAnchorType('sketch_card', 'text', null, 'virtual nodes').ok).toBe(true);
    expect(validateInkModeForAnchorType('sketch_card', 'block', 'h:p:12345678', '').ok).toBe(true);
    expect(validateInkModeForAnchorType('sketch_card', 'image', 'Assets/ring.png#0', '').ok).toBe(false);
  });
});
