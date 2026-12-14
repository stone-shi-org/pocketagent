import { describe, expect, it, vi } from 'vitest';
import {
  convertPdfRectToPagePt,
  createPdfLinkResolutionCache,
  extractPdfPageLinks,
  hitTestPdfLink,
  resolvePdfDestinationToPage,
  sanitizeExternalPdfUrl,
  type PdfDocLinkResolverLike,
  type PdfPageLink,
  type PdfPageLinkSourceLike,
  type PdfRawLinkAnnotation,
} from './pdf-links.js';

function makeTopDownViewport(width: number, height: number) {
  return {
    width,
    height,
    convertToViewportPoint: (x: number, y: number): number[] => [x, height - y],
  };
}

describe('PA-296: PDF link extraction, sanitization & hit-testing', () => {
  it('sanitizes external URIs and blocks dangerous schemes', () => {
    expect(sanitizeExternalPdfUrl('https://paperlike.com/planner?ref=2026')).toBe(
      'https://paperlike.com/planner?ref=2026',
    );
    expect(sanitizeExternalPdfUrl('http://example.com')).toBe('http://example.com/');
    expect(sanitizeExternalPdfUrl('mailto:hello@example.com')).toBe('mailto:hello@example.com');
    expect(sanitizeExternalPdfUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeExternalPdfUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizeExternalPdfUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeExternalPdfUrl('')).toBeNull();
  });

  it('converts PDF user-space rects via convertToViewportPoint (including 90-degree rotated pages)', () => {
    const vp0 = makeTopDownViewport(2048, 1536);
    expect(convertPdfRectToPagePt([100, 200, 300, 260], vp0)).toEqual({
      xPt: 100,
      yPt: 1536 - 260,
      widthPt: 200,
      heightPt: 60,
    });

    // 90-degree clockwise rotation transform: (x, y) -> (y, x)
    const vp90 = {
      width: 1536,
      height: 2048,
      convertToViewportPoint: (x: number, y: number): number[] => [y, x],
    };
    expect(convertPdfRectToPagePt([100, 200, 300, 260], vp90)).toEqual({
      xPt: 200,
      yPt: 100,
      widthPt: 60,
      heightPt: 200,
    });
  });

  it('resolves explicit refs, integer indices, and named destinations with memoization', async () => {
    const getDestination = vi.fn(async (id: string) => {
      if (id === 'jan-1') return [{ num: 15, gen: 0 }, { name: 'Fit' }];
      return null;
    });
    const getPageIndex = vi.fn(async (ref: { num: number; gen: number }) => ref.num - 10);
    const pdfDoc: PdfDocLinkResolverLike = {
      numPages: 506,
      getDestination,
      getPageIndex,
    };
    const cache = createPdfLinkResolutionCache();

    expect(await resolvePdfDestinationToPage(pdfDoc, 'jan-1', cache)).toBe(6);
    // Repeated named dest lookup hits cache (0 additional calls)
    expect(await resolvePdfDestinationToPage(pdfDoc, 'jan-1', cache)).toBe(6);
    expect(getDestination).toHaveBeenCalledTimes(1);
    expect(getPageIndex).toHaveBeenCalledTimes(1);

    // Explicit 0-based numeric index
    expect(await resolvePdfDestinationToPage(pdfDoc, [136, { name: 'Fit' }], cache)).toBe(137);
    // Out-of-bounds index -> null
    expect(await resolvePdfDestinationToPage(pdfDoc, [999, { name: 'Fit' }], cache)).toBeNull();
  });

  it('extracts 450+ link rects on a single calendar page quickly with ref memoization', async () => {
    const annotations: PdfRawLinkAnnotation[] = [];
    // 450 internal calendar day/month cells mapping across 365 unique page refs + repeats
    for (let i = 0; i < 450; i++) {
      const col = i % 30;
      const row = Math.floor(i / 30);
      const x1 = 40 + col * 60;
      const y1 = 1400 - row * 80;
      annotations.push({
        id: `link-${i}`,
        subtype: 'Link',
        rect: [x1, y1, x1 + 50, y1 + 40],
        dest: [{ num: 100 + (i % 200), gen: 0 }, { name: 'Fit' }],
      });
    }
    // Plus 1 external link + 1 dangerous JS link (must be skipped)
    annotations.push({
      id: 'ext-1',
      subtype: 'Link',
      rect: [1850, 20, 2020, 60],
      url: 'https://paperlike.com/2026',
    });
    annotations.push({
      id: 'bad-js',
      subtype: 'Link',
      rect: [10, 10, 50, 50],
      url: 'javascript:alert(1)',
    });

    const getPageIndex = vi.fn(async (ref: { num: number; gen: number }) => ref.num - 99);
    const pdfDoc: PdfDocLinkResolverLike = {
      numPages: 506,
      getDestination: async () => null,
      getPageIndex,
    };
    const page: PdfPageLinkSourceLike = {
      getViewport: () => makeTopDownViewport(2048, 1536),
      getAnnotations: async () => annotations,
    };

    const cache = createPdfLinkResolutionCache();
    const links = await extractPdfPageLinks(pdfDoc, page, 1, cache);

    expect(links).toHaveLength(451); // 450 internal + 1 valid external; bad JS dropped
    // Only 200 unique page refs were resolved despite 450 annotations
    expect(getPageIndex).toHaveBeenCalledTimes(200);

    const ext = links.find((l) => l.kind === 'external');
    expect(ext).toBeDefined();
    if (ext && ext.kind === 'external') {
      expect(ext.url).toBe('https://paperlike.com/2026');
    }

    // Hit-test first internal cell: rect [40, 1400, 90, 1440] -> yPt [96..136]
    const hit = hitTestPdfLink(links, 65, 116);
    expect(hit?.kind).toBe('internal');
    if (hit && hit.kind === 'internal') {
      expect(hit.targetPage).toBe(2);
    }
  });

  it('prefers the smallest-area rect when multiple link rects overlap', () => {
    const links: PdfPageLink[] = [
      {
        id: 'big',
        kind: 'internal',
        rect: { xPt: 0, yPt: 0, widthPt: 200, heightPt: 200 },
        targetPage: 10,
      },
      {
        id: 'small',
        kind: 'internal',
        rect: { xPt: 50, yPt: 50, widthPt: 40, heightPt: 40 },
        targetPage: 42,
      },
    ];
    const hit = hitTestPdfLink(links, 60, 60);
    expect(hit?.id).toBe('small');
  });
});
