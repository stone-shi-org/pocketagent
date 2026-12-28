import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  InkNotebookStroke,
  NoteAnnotationInkData,
  type NoteAnnotation,
  type NoteAnnotationsListResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import InkNotebookView from '../components/InkNotebookView.js';
import type {
  NativePdfInkPageResult,
  PocketAgentNativeBridge,
} from '../native-bridge.js';
import { parseFrontmatter } from './frontmatter.js';
import {
  buildNativePdfAskAiPrompt,
  describeNativePdfInkCancelReason,
  inkNotebookPageToNativePdfSeed,
  loadNativePdfSeedsFromAnnotations,
  nativePdfCropToPngFile,
  nativePdfPageToAnnotationInkData,
  noteAnnotationInkToNativePdfSeed,
  parsePdfPageTargetRef,
  pdfPageTargetRef,
  reconcileNativePdfPageToNotebookStrokes,
  saveNativePdfResultToAnnotations,
  type NativePdfAnnotationsApi,
} from './native-pdf-ink.js';

// Minimal valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function makeWindow(opts: { pdfInk: boolean; pencilKit?: boolean } | 'none') {
  const storage = new Map<string, string>();
  const bridge: PocketAgentNativeBridge | undefined =
    opts === 'none'
      ? undefined
      : {
          platform: 'ipados',
          appVersion: '0.1.0',
          capabilities: {
            localNotify: true,
            apns: false,
            multiWindow: true,
            audioSession: true,
            pencilKit: opts.pencilKit ?? opts.pdfInk,
            pdfInk: opts.pdfInk,
            liveActivities: false,
            documentScanner: false,
            spotlight: false,
            haptics: true,
            nativeChrome: true,
            quickLook: true,
            commandPalette: true,
            nativeDrop: true,
            offlineNotes: true,
            voiceMode: true,
            spokenCues: true,
            attentionInbox: true,
            liveTextScanner: false,
            pipStatusMonitor: false,
            diffViewer: true,
            terminalControls: true,
          },
          setAudioActive: vi.fn(),
          notify: vi.fn(),
          openWindow: vi.fn(),
          setTerminalFocused: vi.fn(),
          openServerSwitcher: vi.fn(),
          openNativeInkSheet: vi.fn(),
          openNativePdfInk: vi.fn(),
        };
  return {
    __pocketAgentNative: bridge,
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
    matchMedia: () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  };
}

describe('PA-355 native-pdf-ink round-trip & non-destructive .annotations/ persistence', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('round-trips InkNotebookStroke <-> NativePdfInkPageSeed <-> reconciled InkNotebookStroke + tombstones aligned 1:1', () => {
    const existingStrokes: InkNotebookStroke[] = [
      {
        id: '01JEXISTING000000000000001',
        tool: 'pen',
        color: '#0a66ff',
        widthPt: 2.5,
        opacity: 1,
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        points: [
          [61.2, 158.4, 0.7, 10, -15, 0],
          [306.0, 396.0, 0.85, 12, -12, 32],
        ],
      },
      {
        id: '01JERASED00000000000000002',
        tool: 'highlighter',
        color: '#fde047',
        widthPt: 18,
        opacity: 0.45,
        createdAt: '2026-12-27T09:00:00.000Z',
        updatedAt: '2026-12-27T09:00:00.000Z',
        points: [[122.4, 79.2, 0.5, 0, 0, 0]],
      },
    ];

    const seed = inkNotebookPageToNativePdfSeed(2, 612, 792, existingStrokes);
    expect(seed.page).toBe(2);
    expect(seed.strokes).toHaveLength(2);
    expect(seed.strokes[0]!.points[0]!.x).toBeCloseTo(0.1, 4);
    expect(seed.strokes[0]!.points[0]!.y).toBeCloseTo(0.2, 4);
    expect(seed.strokes[0]!.points[1]!.x).toBeCloseTo(0.5, 4);
    expect(seed.strokes[0]!.points[1]!.y).toBeCloseTo(0.5, 4);

    // Simulate iPad PencilKit editing: keep stroke 1, erase stroke 2, add stroke 3.
    const pageResult: NativePdfInkPageResult = {
      page: 2,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      strokes: [
        seed.strokes[0]!,
        {
          id: 'pk_newpencil1',
          inkType: 'marker',
          mappedTool: 'highlighter',
          color: '#86EFAC',
          opacity: 0.4,
          widthPt: 14,
          createdAt: '2026-12-28T11:30:00.000Z',
          updatedAt: '2026-12-28T11:30:00.000Z',
          points: [
            { x: 0.25, y: 0.75, xPt: 153, yPt: 594, pressure: 0.9, tiltX: -20, tiltY: 15, tOffsetMs: 0 },
            { x: 0.75, y: 0.75, xPt: 459, yPt: 594, pressure: 0.95, tiltX: -18, tiltY: 16, tOffsetMs: 40 },
          ],
        },
      ],
      deletedStrokeIds: ['01JERASED00000000000000002'],
    };

    const reconciled = reconcileNativePdfPageToNotebookStrokes(
      pageResult,
      existingStrokes,
      [],
      612,
      792,
      { nowIso: '2026-12-28T11:31:00.000Z' },
    );

    expect(reconciled.strokes).toHaveLength(2);
    for (const s of reconciled.strokes) {
      expect(InkNotebookStroke.safeParse(s).success).toBe(true);
    }
    expect(reconciled.strokes[0]!.id).toBe('01JEXISTING000000000000001');
    expect(reconciled.strokes[0]!.createdAt).toBe('2026-12-27T10:00:00.000Z');
    expect(reconciled.strokes[0]!.points[0]![0]).toBeCloseTo(61.2, 2);
    expect(reconciled.strokes[0]!.points[0]![1]).toBeCloseTo(158.4, 2);

    expect(reconciled.strokes[1]!.id).toBe('pk_newpencil1');
    expect(reconciled.strokes[1]!.tool).toBe('highlighter');
    expect(reconciled.strokes[1]!.color).toBe('#86efac');
    expect(reconciled.strokes[1]!.points[0]![0]).toBeCloseTo(153, 2);
    expect(reconciled.strokes[1]!.points[0]![1]).toBeCloseTo(594, 2);

    expect(reconciled.tombstones).toEqual([
      { id: '01JERASED00000000000000002', deletedAt: '2026-12-28T11:31:00.000Z' },
    ]);
  });

  it('saves and loads non-destructive .annotations/ sidecar ink & Highlight->Annotate with 409 retry and invalid-sidecar refusal', async () => {
    expect(pdfPageTargetRef(4)).toBe('pdf-page:4');
    expect(parsePdfPageTargetRef('pdf-page:4')).toBe(4);
    expect(parsePdfPageTargetRef('heading:p:abc')).toBeNull();

    const pageResult: NativePdfInkPageResult = {
      page: 4,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      strokes: [
        {
          id: 'pk_s1',
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0a66ff',
          opacity: 1,
          widthPt: 3,
          createdAt: '2026-12-28T11:30:00.000Z',
          updatedAt: '2026-12-28T11:30:00.000Z',
          points: [
            { x: 0.2, y: 0.3, xPt: 122.4, yPt: 237.6, pressure: 0.8, tiltX: 0, tiltY: 0, tOffsetMs: 0 },
            { x: 0.6, y: 0.4, xPt: 367.2, yPt: 316.8, pressure: 0.9, tiltX: 0, tiltY: 0, tOffsetMs: 20 },
          ],
        },
      ],
      deletedStrokeIds: [],
    };

    const inkV1 = nativePdfPageToAnnotationInkData(pageResult);
    expect(NoteAnnotationInkData.safeParse(inkV1).success).toBe(true);

    // Stateful mock `.annotations/` store verifying baseVersion + 409 conflict retry.
    let storeVersion: string | null = null;
    const storedAnnotations: NoteAnnotation[] = [];
    let simulateFirstCreateConflict = true;
    let seq = 0;

    const mockApi: NativePdfAnnotationsApi = {
      listNoteAnnotations: vi.fn(async (_vaultId, notePath): Promise<NoteAnnotationsListResponse> => ({
        path: notePath,
        annotations: storedAnnotations.slice(),
        version: storeVersion,
        state: 'ok',
      })),
      createNoteAnnotation: vi.fn(async (_vaultId, body) => {
        if (simulateFirstCreateConflict) {
          simulateFirstCreateConflict = false;
          storeVersion = 'sha256_concurrent_v1';
          throw new ApiError('Conflict', 409, 'version_conflict');
        }
        expect(body.baseVersion).toBe(storeVersion);
        seq += 1;
        storeVersion = `sha256_v${seq + 1}`;
        const created: NoteAnnotation = {
          id: `01JTESTANN000000000000000${seq}`,
          kind: body.kind ?? 'highlight',
          anchorType: body.anchorType ?? 'block',
          color: body.color ?? 'yellow',
          calloutStyle: body.calloutStyle ?? null,
          displayMode: body.displayMode ?? 'popover',
          matchAll: false,
          title: body.title ?? null,
          body: body.body ?? '',
          quote: {
            exact: body.quote?.exact ?? '',
            prefix: body.quote?.prefix ?? '',
            suffix: body.quote?.suffix ?? '',
          },
          startOffset: body.startOffset ?? 0,
          endOffset: body.endOffset ?? 0,
          headingAnchor: body.headingAnchor ?? null,
          targetRef: body.targetRef ?? null,
          source: body.source ?? 'user',
          createdAt: '2026-12-28T11:30:00.000Z',
          updatedAt: '2026-12-28T11:30:00.000Z',
          ...(body.inkData ? { inkData: body.inkData } : {}),
        };
        storedAnnotations.push(created);
        return { annotation: created, version: storeVersion };
      }),
      updateNoteAnnotation: vi.fn(async (_vaultId, annId, body) => {
        expect(body.baseVersion).toBe(storeVersion);
        const idx = storedAnnotations.findIndex((a) => a.id === annId);
        expect(idx).toBeGreaterThanOrEqual(0);
        seq += 1;
        storeVersion = `sha256_v${seq + 1}`;
        const updated: NoteAnnotation = {
          ...storedAnnotations[idx]!,
          ...(body.inkData ? { inkData: body.inkData } : {}),
          updatedAt: '2026-12-28T11:35:00.000Z',
        };
        storedAnnotations[idx] = updated;
        return { annotation: updated, version: storeVersion };
      }),
    };

    // 1. Save ink overlay + Apple Pencil Pro Highlight -> Annotate (survives 409 retry cleanly).
    const firstSave = await saveNativePdfResultToAnnotations(mockApi, {
      vaultId: 'v1',
      notePath: 'Papers/Attention.ink.md',
      pages: [pageResult],
      syncInkPagesToSidecar: true,
      highlightAction: {
        kind: 'highlight-annotate',
        page: 4,
        selectedText: 'Scaled Dot-Product Attention',
        remark: 'Check scaling factor sqrt(d_k).',
        color: 'blue',
        createdAt: '2026-12-28T11:30:00.000Z',
      },
    });
    expect(firstSave.savedAnnotations).toHaveLength(2);
    expect(firstSave.savedAnnotations[0]!.kind).toBe('ink');
    expect(firstSave.savedAnnotations[0]!.targetRef).toBe('pdf-page:4');
    expect(firstSave.savedAnnotations[1]!.kind).toBe('remark');
    expect(firstSave.savedAnnotations[1]!.color).toBe('blue');
    expect(firstSave.savedAnnotations[1]!.quote.exact).toBe('Scaled Dot-Product Attention');
    expect(firstSave.savedAnnotations[1]!.body).toBe('Check scaling factor sqrt(d_k).');

    // 2. Load back from `.annotations/` into NativePdfInkPageSeed and verify coordinates match.
    const loaded = await loadNativePdfSeedsFromAnnotations(mockApi, 'v1', 'Papers/Attention.ink.md');
    expect(loaded.sidecarState).toBe('ok');
    expect(loaded.seeds).toHaveLength(1);
    expect(loaded.seeds[0]!.page).toBe(4);
    expect(loaded.seeds[0]!.strokes[0]!.id).toBe('pk_s1');
    expect(loaded.seeds[0]!.strokes[0]!.points[0]!.x).toBeCloseTo(0.2, 4);
    expect(loaded.seeds[0]!.strokes[0]!.points[0]!.y).toBeCloseTo(0.3, 4);
    expect(noteAnnotationInkToNativePdfSeed(firstSave.savedAnnotations[1]!)).toBeNull();

    // 3. Re-saving page 4 updates the existing ink annotation in place rather than duplicating it.
    await saveNativePdfResultToAnnotations(mockApi, {
      vaultId: 'v1',
      notePath: 'Papers/Attention.ink.md',
      pages: [pageResult],
      syncInkPagesToSidecar: true,
    });
    expect(mockApi.updateNoteAnnotation).toHaveBeenCalledTimes(1);
    expect(storedAnnotations.filter((a) => a.kind === 'ink')).toHaveLength(1);

    // 4. Invalid sidecar fails closed (never overwrites).
    const invalidApi: NativePdfAnnotationsApi = {
      listNoteAnnotations: vi.fn(async (_v, p): Promise<NoteAnnotationsListResponse> => ({
        path: p,
        annotations: [],
        version: 'bad_hash',
        state: 'invalid' as const,
        error: 'Corrupt sidecar JSON',
      })),
      createNoteAnnotation: vi.fn(),
      updateNoteAnnotation: vi.fn(),
    };
    await expect(
      saveNativePdfResultToAnnotations(invalidApi, {
        vaultId: 'v1',
        notePath: 'Papers/Attention.ink.md',
        pages: [pageResult],
        syncInkPagesToSidecar: true,
      }),
    ).rejects.toThrow('Corrupt sidecar JSON');
    expect(invalidApi.createNoteAnnotation).not.toHaveBeenCalled();
    expect(invalidApi.updateNoteAnnotation).not.toHaveBeenCalled();
  });

  it('decodes Ask AI circled-region PNG without fetch() and formats prompt hints safely', () => {
    const file = nativePdfCropToPngFile(
      {
        cropPngBase64: TINY_PNG_BASE64,
        page: 7,
        createdAt: '2026-12-28T11:30:00.000Z',
      },
      'Attention Paper',
    );
    expect(file).not.toBeNull();
    expect(file!.type).toBe('image/png');
    expect(file!.name).toContain('Attention-Paper-pdf-p7');

    // Rejects invalid/non-PNG base64.
    expect(
      nativePdfCropToPngFile({ cropPngBase64: btoa('not-a-png-payload'), page: 1, createdAt: '' }),
    ).toBeNull();

    expect(
      buildNativePdfAskAiPrompt({ page: 3, selectedText: 'Equation 1' }, 'arXiv 1706.03762'),
    ).toContain('page 3 of "arXiv 1706.03762"');
    expect(buildNativePdfAskAiPrompt({ page: 3, selectedText: null }, 'arXiv 1706.03762')).toContain(
      'attached PDF crop',
    );

    expect(describeNativePdfInkCancelReason('user')).toBeNull();
    expect(describeNativePdfInkCancelReason('locked')).toContain('Unlock PocketAgent');
    expect(describeNativePdfInkCancelReason('unauthorized_origin')).toContain('unauthorized origin');
  });

  it('renders Native PDF Pencil trigger in InkNotebookView strictly on PDF notebooks when capabilities.pdfInk is true', () => {
    const pdfNotebookContent = [
      '---',
      'pa-ink-notebook: "1.0"',
      'pa-ink-notebook-min: "1.0"',
      'background:',
      '  kind: pdf',
      '  file: "arxiv.pdf"',
      '  pageCount: 5',
      '  defaultSize: [612, 792]',
      '---',
    ].join('\n');

    const paperNotebookContent = [
      '---',
      'pa-ink-notebook: "1.0"',
      'pa-ink-notebook-min: "1.0"',
      'background:',
      '  kind: paper',
      '  defaultTemplate: lined',
      '  defaultSize: [595.28, 841.89]',
      '  pageCount: 1',
      '  pages:',
      '    - {"id":"p_1"}',
      '---',
    ].join('\n');

    // Regular browser: hidden.
    vi.stubGlobal('window', makeWindow('none'));
    const webHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <InkNotebookView
          vaultId="v1"
          path="Papers/Arxiv.ink.md"
          content={pdfNotebookContent}
          version="v1"
          frontmatter={parseFrontmatter(pdfNotebookContent)}
          entries={[]}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(webHtml).not.toContain('data-testid="ink-nb-fab-extra-pdf-ink"');

    // iPad with capabilities.pdfInk = true on PDF notebook: visible.
    vi.stubGlobal('window', makeWindow({ pdfInk: true, pencilKit: true }));
    const ipadPdfHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <InkNotebookView
          vaultId="v1"
          path="Papers/Arxiv.ink.md"
          content={pdfNotebookContent}
          version="v1"
          frontmatter={parseFrontmatter(pdfNotebookContent)}
          entries={[]}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(ipadPdfHtml).toContain('data-testid="ink-nb-fab-extra-pdf-ink"');

    // Paper notebook (non-PDF) even when pdfInk = true: hidden.
    const ipadPaperHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <InkNotebookView
          vaultId="v1"
          path="Scratch.ink.md"
          content={paperNotebookContent}
          version="v1"
          frontmatter={parseFrontmatter(paperNotebookContent)}
          entries={[]}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(ipadPaperHtml).not.toContain('data-testid="ink-nb-fab-extra-pdf-ink"');
  });
});
