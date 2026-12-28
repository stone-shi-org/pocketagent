import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CreateNoteAnnotationRequest,
  INK_PAGE_SCHEMA_VERSION,
  InkNotebookPageData,
  InkNotebookStroke,
  NoteAnnotation,
  NoteAnnotationInkData,
  buildNewInkNotebookPaths,
  createInkNotebookMarkdown,
  generateUlid,
  normalizeCreateNoteAnnotationInput,
  type CreateInkNotebookFromPdfRequest,
  type InkNotebookPageReadResponse,
  type NoteAnnotationsListResponse,
  type SaveInkNotebookPageRequest,
  type SaveInkNotebookPageResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import InkNotebookView, {
  InkNotebookAnnotationsPanel,
} from '../components/InkNotebookView.js';
import type {
  NativePdfInkPageResult,
  PocketAgentNativeBridge,
} from '../native-bridge.js';
import { parseFrontmatter } from './frontmatter.js';
import type { InkPageSaveQueueApi } from './ink-page-save-queue.js';
import {
  applyNativePdfPagesToNotebookState,
  buildNativePdfAskAiPrompt,
  buildNativePdfHighlightAnnotationRequest,
  buildSuffixedCompanionTitle,
  describeNativePdfInkCancelReason,
  ensureVerifiedStandalonePdfCompanion,
  findVerifiedStandalonePdfCompanion,
  inkNotebookPageToNativePdfSeed,
  isNotebookBackedByPdf,
  loadNativePdfSeedsFromAnnotations,
  nativePdfCropToPngFile,
  nativePdfPageToAnnotationInkData,
  noteAnnotationInkToNativePdfSeed,
  parsePdfPageTargetRef,
  pdfPageTargetRef,
  reconcileNativePdfPageToNotebookStrokes,
  resolveStandalonePdfCompanionPaths,
  saveNativePdfPagesToNotebook,
  saveNativePdfResultToAnnotations,
  type NativePdfAnnotationsApi,
  type NotebookPageCacheEntry,
  type StandalonePdfCompanionApi,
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
        // Validate every outgoing create request against the REAL `@pocketagent/protocol`
        // schema & server normalizer (catching anchorType / quote.exact / body bugs!).
        const reqParse = CreateNoteAnnotationRequest.safeParse(body);
        expect(reqParse.success).toBe(true);
        const normalized = normalizeCreateNoteAnnotationInput(body, { allowInk: true });
        if (!normalized.ok) {
          throw new Error(`Protocol validator rejected request: ${normalized.message}`);
        }
        seq += 1;
        storeVersion = `sha256_v${seq + 1}`;
        const f = normalized.value;
        const created: NoteAnnotation = {
          id: generateUlid(1_766_900_000_000 + seq),
          kind: f.kind,
          anchorType: f.anchorType,
          color: f.color,
          calloutStyle: f.calloutStyle,
          displayMode: f.displayMode,
          matchAll: f.matchAll,
          title: f.title,
          body: f.body,
          quote: f.quote,
          startOffset: f.startOffset,
          endOffset: f.endOffset,
          headingAnchor: f.headingAnchor,
          targetRef: f.targetRef,
          source: f.source,
          createdAt: '2026-12-28T11:30:00.000Z',
          updatedAt: '2026-12-28T11:30:00.000Z',
          ...(f.inkData ? { inkData: f.inkData } : {}),
        };
        expect(NoteAnnotation.safeParse(created).success).toBe(true);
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
    expect(firstSave.savedAnnotations[1]!.anchorType).toBe('text');
    expect(firstSave.savedAnnotations[1]!.color).toBe('blue');
    expect(firstSave.savedAnnotations[1]!.targetRef).toBe('pdf-page:4');
    expect(firstSave.savedAnnotations[1]!.quote.exact).toBe('Scaled Dot-Product Attention');
    expect(firstSave.savedAnnotations[1]!.body).toBe('Check scaling factor sqrt(d_k).');

    // 1b. Region-only Highlight -> Annotate (no selectedText, with & without regionNorm)
    // ALSO passes the REAL `@pocketagent/protocol` validator!
    const regionOnlySave = await saveNativePdfResultToAnnotations(mockApi, {
      vaultId: 'v1',
      notePath: 'Papers/Attention.ink.md',
      highlightAction: {
        kind: 'highlight-annotate',
        page: 7,
        regionNorm: { x: 0.12, y: 0.34, width: 0.56, height: 0.22 },
        selectedText: null,
        remark: null,
        color: 'yellow',
        createdAt: '2026-12-28T11:31:00.000Z',
      },
    });
    expect(regionOnlySave.savedAnnotations).toHaveLength(1);
    expect(regionOnlySave.savedAnnotations[0]!.kind).toBe('highlight');
    expect(regionOnlySave.savedAnnotations[0]!.anchorType).toBe('text');
    expect(regionOnlySave.savedAnnotations[0]!.targetRef).toBe('pdf-page:7');
    expect(regionOnlySave.savedAnnotations[0]!.quote.exact).toBe('Page 7 region (12%, 34% · 56%×22%)');

    // Region-only fallback when neither selectedText nor regionNorm is provided.
    const fallbackReq = buildNativePdfHighlightAnnotationRequest({
      notePath: 'Papers/Attention.ink.md',
      baseVersion: storeVersion,
      action: {
        kind: 'highlight-annotate',
        page: 9,
        selectedText: '   ',
        remark: 'Re-read derivation',
        color: 'green',
        createdAt: '2026-12-28T11:32:00.000Z',
      },
    });
    const fallbackNorm = normalizeCreateNoteAnnotationInput(fallbackReq, { allowInk: true });
    expect(fallbackNorm.ok).toBe(true);
    if (fallbackNorm.ok) {
      expect(fallbackNorm.value.kind).toBe('remark');
      expect(fallbackNorm.value.anchorType).toBe('text');
      expect(fallbackNorm.value.quote.exact).toBe('Page 9 highlighted region');
      expect(fallbackNorm.value.body).toBe('Re-read derivation');
    }

    // 1c. Saved Highlight -> Annotate entries render visibly in InkNotebookAnnotationsPanel.
    const panelHtml = renderToStaticMarkup(
      <InkNotebookAnnotationsPanel
        annotations={[firstSave.savedAnnotations[1]!, regionOnlySave.savedAnnotations[0]!]}
        sidecarState="ok"
        sidecarError={null}
        onJumpToPage={() => {}}
        onClose={() => {}}
      />,
    );
    expect(panelHtml).toContain('data-testid="ink-nb-annotations-panel"');
    expect(panelHtml).toContain('Page 4');
    expect(panelHtml).toContain('Scaled Dot-Product Attention');
    expect(panelHtml).toContain('Check scaling factor sqrt(d_k).');
    expect(panelHtml).toContain('Page 7');
    expect(panelHtml).toContain('Page 7 region (12%, 34% · 56%×22%)');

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

  it('merges by stroke ID and never deletes existing strokes when a page was unseeded or remote fetch failed (Fix #5)', () => {
    const existingStrokes: InkNotebookStroke[] = [
      {
        id: '01JEXISTING000000000000001',
        tool: 'pen',
        color: '#0b0b0d',
        widthPt: 2,
        opacity: 1,
        createdAt: '2026-12-27T10:00:00.000Z',
        updatedAt: '2026-12-27T10:00:00.000Z',
        points: [[100, 100, 0.7, 0, 0, 0]],
      },
      {
        id: '01JEXISTING000000000000002',
        tool: 'highlighter',
        color: '#fde047',
        widthPt: 16,
        opacity: 0.45,
        createdAt: '2026-12-27T10:05:00.000Z',
        updatedAt: '2026-12-27T10:05:00.000Z',
        points: [[200, 200, 0.5, 0, 0, 0]],
      },
    ];

    // Scenario A: remote fetch failed (`seedComplete: false`), user drew one new stroke.
    // Even if `deletedStrokeIds` were erroneously non-empty, `seedComplete: false` must
    // preserve ALL existing strokes and emit ZERO tombstones.
    const unseededResult: NativePdfInkPageResult = {
      page: 5,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      seedComplete: false,
      strokes: [
        {
          id: 'pk_added_while_offline',
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0a66ff',
          opacity: 1,
          widthPt: 3,
          createdAt: '2026-12-28T12:00:00.000Z',
          updatedAt: '2026-12-28T12:00:00.000Z',
          points: [{ x: 0.5, y: 0.5, xPt: 306, yPt: 396, pressure: 0.8, tiltX: 0, tiltY: 0, tOffsetMs: 0 }],
        },
      ],
      deletedStrokeIds: ['01JEXISTING000000000000001'],
    };

    const mergedUnseeded = reconcileNativePdfPageToNotebookStrokes(
      unseededResult,
      existingStrokes,
      [],
      612,
      792,
      { nowIso: '2026-12-28T12:01:00.000Z' },
    );
    expect(mergedUnseeded.strokes.map((s) => s.id)).toEqual([
      '01JEXISTING000000000000001',
      '01JEXISTING000000000000002',
      'pk_added_while_offline',
    ]);
    expect(mergedUnseeded.tombstones).toEqual([]);

    // Scenario B: seeded page where another device concurrently added stroke 2; iPad
    // only knew about stroke 1 and drew stroke 3 with `deletedStrokeIds: []`.
    // Merge-by-ID must preserve stroke 2 rather than overwriting it!
    const concurrentResult: NativePdfInkPageResult = {
      page: 5,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      seedComplete: true,
      strokes: [
        {
          id: 'pk_added_on_ipad',
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0a66ff',
          opacity: 1,
          widthPt: 3,
          createdAt: '2026-12-28T12:00:00.000Z',
          updatedAt: '2026-12-28T12:00:00.000Z',
          points: [{ x: 0.25, y: 0.25, xPt: 153, yPt: 198, pressure: 0.8, tiltX: 0, tiltY: 0, tOffsetMs: 0 }],
        },
      ],
      deletedStrokeIds: [],
    };
    const mergedConcurrent = reconcileNativePdfPageToNotebookStrokes(
      concurrentResult,
      existingStrokes,
      [],
      612,
      792,
      { nowIso: '2026-12-28T12:01:00.000Z' },
    );
    expect(mergedConcurrent.strokes.map((s) => s.id)).toEqual([
      '01JEXISTING000000000000001',
      '01JEXISTING000000000000002',
      'pk_added_on_ipad',
    ]);
    expect(mergedConcurrent.tombstones).toEqual([]);
  });

  it('uses freshly loaded page data directly in applyNativePdfPagesToNotebookState and aborts on failed or invalid loads (Fix #6)', async () => {
    const serverEntryPage2: NotebookPageCacheEntry = {
      strokes: [
        {
          id: '01JPREV0000000000000000001',
          tool: 'pen',
          color: '#0b0b0d',
          widthPt: 2,
          opacity: 1,
          createdAt: '2026-12-27T08:00:00.000Z',
          updatedAt: '2026-12-27T08:00:00.000Z',
          points: [[50, 50, 0.7, 0, 0, 0]],
        },
      ],
      stickers: [
        {
          id: '01JSTK00000000000000000001',
          stickerId: 'star',
          assetPath: 'Assets/clipart/star.svg',
          sha256: 'a'.repeat(64),
          xPt: 120,
          yPt: 140,
          widthPt: 48,
          heightPt: 48,
          rotationDeg: 0,
          opacity: 1,
          createdAt: '2026-12-27T08:00:00.000Z',
          updatedAt: '2026-12-27T08:00:00.000Z',
        },
      ],
      textBoxes: [
        {
          id: '01JTXT00000000000000000001',
          xPt: 200,
          yPt: 220,
          widthPt: 180,
          heightPt: 60,
          text: 'Key lemma',
          fontSizePt: 14,
          color: '#111827',
          createdAt: '2026-12-27T08:00:00.000Z',
          updatedAt: '2026-12-27T08:00:00.000Z',
        },
      ],
      tombstones: [{ id: '01JOLDTOMB0000000000000001', deletedAt: '2026-12-26T00:00:00.000Z' }],
      stickerTombstones: [{ id: '01JSTKTOMB0000000000000001', deletedAt: '2026-12-26T00:00:00.000Z' }],
      textBoxTombstones: [{ id: '01JTXTTOMB0000000000000001', deletedAt: '2026-12-26T00:00:00.000Z' }],
      loaded: true,
      invalidError: null,
    };

    const invalidEntryPage4: NotebookPageCacheEntry = {
      strokes: [],
      stickers: [],
      textBoxes: [],
      tombstones: [],
      stickerTombstones: [],
      textBoxTombstones: [],
      loaded: true,
      invalidError: 'Corrupt page JSON',
    };

    const committed: Array<{
      page: number;
      strokes: InkNotebookStroke[];
      baseEntry: NotebookPageCacheEntry | undefined;
    }> = [];

    const makePageResult = (page: number): NativePdfInkPageResult => ({
      page,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      seedComplete: true,
      strokes: [
        {
          id: `pk_new_p${page}`,
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0a66ff',
          opacity: 1,
          widthPt: 3,
          createdAt: '2026-12-28T12:00:00.000Z',
          updatedAt: '2026-12-28T12:00:00.000Z',
          points: [{ x: 0.4, y: 0.4, xPt: 244.8, yPt: 316.8, pressure: 0.8, tiltX: 0, tiltY: 0, tOffsetMs: 0 }],
        },
      ],
      deletedStrokeIds: [],
    });

    const outcome = await applyNativePdfPagesToNotebookState({
      pages: [makePageResult(2), makePageResult(3), makePageResult(4)],
      writtenPages: new Set([2, 3, 4]),
      // Simulate stale React ref (returns undefined even after loadPage resolves!).
      getCachedEntry: () => undefined,
      loadPage: async (p) => {
        if (p === 2) return serverEntryPage2;
        if (p === 3) return null; // Transient network failure
        if (p === 4) return invalidEntryPage4; // Invalid JSON on disk
        return null;
      },
      getPageSize: () => [612, 792],
      commitPage: (page, strokes, _tombstones, _key, baseEntry) => {
        committed.push({ page, strokes, baseEntry });
      },
      nowIso: '2026-12-28T12:05:00.000Z',
    });

    // Only page 2 committed; pages 3 (load failed) and 4 (invalid JSON) aborted cleanly!
    expect(outcome.committedPages).toEqual([2]);
    expect(outcome.skippedPages).toEqual([
      { page: 3, reason: 'could not load latest page from server' },
      { page: 4, reason: 'Corrupt page JSON' },
    ]);
    expect(committed).toHaveLength(1);
    expect(committed[0]!.page).toBe(2);
    expect(committed[0]!.strokes.map((s) => s.id)).toEqual([
      '01JPREV0000000000000000001',
      'pk_new_p2',
    ]);
    // Base entry passed directly carries stickers, textBoxes, and all tombstones intact!
    expect(committed[0]!.baseEntry).toBe(serverEntryPage2);
    expect(committed[0]!.baseEntry!.stickers).toHaveLength(1);
    expect(committed[0]!.baseEntry!.textBoxes).toHaveLength(1);
    expect(committed[0]!.baseEntry!.stickerTombstones).toHaveLength(1);
    expect(committed[0]!.baseEntry!.textBoxTombstones).toHaveLength(1);
  });

  it('normalizes standalone PDF companion paths via buildNewInkNotebookPaths and saves via 409-merging queue with tombstone preservation & partial-failure reporting (Fix #7)', async () => {
    // (a) Filenames with repeated spaces, ':', '?', Windows reserved names, and >120 chars
    // match `buildNewInkNotebookPaths` byte-for-byte.
    const trickyName = `Attention:  Is   All? You Need ${'x'.repeat(130)}.pdf`;
    const resolved = resolveStandalonePdfCompanionPaths(`Papers/arXiv/${trickyName}`);
    const expected = buildNewInkNotebookPaths('Papers/arXiv', trickyName.replace(/\.pdf$/i, ''));
    expect(resolved.notebookPath).toBe(expected.notebookPath);
    expect(resolved.title).toBe(expected.title);
    expect(resolved.dir).toBe('Papers/arXiv');
    expect(resolved.cleanPdfPath).toBe(`Papers/arXiv/${trickyName}`);

    const reserved = resolveStandalonePdfCompanionPaths('Docs/CON.pdf');
    expect(reserved.notebookPath).toBe(buildNewInkNotebookPaths('Docs', 'CON').notebookPath);

    // (b, c, d) Multi-page save via InkPageSaveQueue:
    // - Page 1: hits 409 version_conflict on first PUT, re-fetches concurrent remote stroke,
    //   merges both local + remote strokes, and retries cleanly!
    // - Page 2: server reports `state: 'invalid'` -> skipped and recorded in `failedPages`,
    //   WITHOUT abandoning Page 3!
    // - Page 3: succeeds AND preserves `stickers`, `textBoxes`, `stickerTombstones`, `textBoxTombstones`!
    const remoteConcurrentStroke: InkNotebookStroke = {
      id: '01JREMOTE00000000000000001',
      tool: 'pen',
      color: '#111827',
      widthPt: 2,
      opacity: 1,
      createdAt: '2026-12-28T12:00:00.000Z',
      updatedAt: '2026-12-28T12:00:00.000Z',
      points: [[40, 40, 0.7, 0, 0, 0]],
    };
    const page3DiskData: InkNotebookPageData = {
      version: INK_PAGE_SCHEMA_VERSION,
      page: 3,
      widthPt: 612,
      heightPt: 792,
      strokes: [],
      stickers: [
        {
          id: '01JSTK30000000000000000001',
          stickerId: 'check',
          assetPath: 'Assets/clipart/check.svg',
          sha256: 'b'.repeat(64),
          xPt: 80,
          yPt: 80,
          widthPt: 40,
          heightPt: 40,
          rotationDeg: 0,
          opacity: 1,
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        },
      ],
      textBoxes: [
        {
          id: '01JTXT30000000000000000001',
          xPt: 150,
          yPt: 150,
          widthPt: 140,
          heightPt: 50,
          text: 'Note',
          fontSizePt: 14,
          color: '#111827',
          createdAt: '2026-12-27T00:00:00.000Z',
          updatedAt: '2026-12-27T00:00:00.000Z',
        },
      ],
      stickerTombstones: [{ id: '01JDELSTK00000000000000001', deletedAt: '2026-12-27T01:00:00.000Z' }],
      textBoxTombstones: [{ id: '01JDELTXT00000000000000001', deletedAt: '2026-12-27T01:00:00.000Z' }],
      updatedAt: '2026-12-27T01:00:00.000Z',
    };

    let p1ReadCount = 0;
    let p1PutCount = 0;
    const savedBodiesByPage = new Map<number, SaveInkNotebookPageRequest>();

    const mockQueueApi: InkPageSaveQueueApi = {
      readInkNotebookPage: vi.fn(async (_v, _p, page): Promise<InkNotebookPageReadResponse> => {
        if (page === 1) {
          p1ReadCount += 1;
          if (p1ReadCount === 1) {
            return {
              path: 'Papers/paper.ink/page-0001.json',
              page: 1,
              exists: false,
              version: null,
              state: 'ok',
              data: null,
            };
          }
          // On 409 conflict re-fetch, disk now has a concurrent remote stroke!
          return {
            path: 'Papers/paper.ink/page-0001.json',
            page: 1,
            exists: true,
            version: 'sha_remote_v2',
            state: 'ok',
            data: {
              version: INK_PAGE_SCHEMA_VERSION,
              page: 1,
              widthPt: 612,
              heightPt: 792,
              strokes: [remoteConcurrentStroke],
              updatedAt: '2026-12-28T12:00:30.000Z',
            },
          };
        }
        if (page === 2) {
          return {
            path: 'Papers/paper.ink/page-0002.json',
            page: 2,
            exists: true,
            version: 'sha_bad',
            state: 'invalid',
            data: null,
            error: 'Corrupt page 2 JSON',
          };
        }
        return {
          path: 'Papers/paper.ink/page-0003.json',
          page: 3,
          exists: true,
          version: 'sha_p3_v1',
          state: 'ok',
          data: page3DiskData,
        };
      }),
      saveInkNotebookPage: vi.fn(async (_v, body): Promise<SaveInkNotebookPageResponse> => {
        if (body.page === 1) {
          p1PutCount += 1;
          if (p1PutCount === 1) {
            throw new ApiError('Conflict', 409, 'version_conflict');
          }
          expect(body.baseVersion).toBe('sha_remote_v2');
        }
        savedBodiesByPage.set(body.page, body);
        return {
          ok: true,
          path: `Papers/paper.ink/page-000${body.page}.json`,
          page: body.page,
          version: `sha_saved_p${body.page}`,
          size: 512,
          mtimeMs: 1_766_900_000_000,
          data: body.data,
        };
      }),
    };

    const mkRes = (page: number): NativePdfInkPageResult => ({
      page,
      widthPt: 612,
      heightPt: 792,
      rotationDegrees: 0,
      truncated: false,
      seedComplete: true,
      strokes: [
        {
          id: `pk_local_p${page}`,
          inkType: 'pen',
          mappedTool: 'pen',
          color: '#0a66ff',
          opacity: 1,
          widthPt: 3,
          createdAt: '2026-12-28T12:01:00.000Z',
          updatedAt: '2026-12-28T12:01:00.000Z',
          points: [{ x: 0.5, y: 0.5, xPt: 306, yPt: 396, pressure: 0.9, tiltX: 0, tiltY: 0, tOffsetMs: 0 }],
        },
      ],
      deletedStrokeIds: [],
    });

    const saveOutcome = await saveNativePdfPagesToNotebook(mockQueueApi, {
      vaultId: 'v1',
      notebookPath: 'Papers/paper.ink.md',
      pages: [mkRes(1), mkRes(2), mkRes(3)],
      nowIso: '2026-12-28T12:02:00.000Z',
    });

    expect(saveOutcome.savedPages.sort((a, b) => a - b)).toEqual([1, 3]);
    expect(saveOutcome.failedPages).toEqual([
      { page: 2, error: 'Corrupt page 2 JSON' },
    ]);

    // Page 1 retried after 409 and merged BOTH remote + local strokes!
    const p1Saved = savedBodiesByPage.get(1);
    expect(p1Saved).toBeDefined();
    expect(p1Saved!.data.strokes.map((s) => s.id).sort()).toEqual([
      '01JREMOTE00000000000000001',
      'pk_local_p1',
    ]);

    // Page 2 was NEVER overwritten!
    expect(savedBodiesByPage.has(2)).toBe(false);

    // Page 3 preserved stickers, textBoxes, stickerTombstones, AND textBoxTombstones!
    const p3Saved = savedBodiesByPage.get(3);
    expect(p3Saved).toBeDefined();
    expect(InkNotebookPageData.safeParse(p3Saved!.data).success).toBe(true);
    expect(p3Saved!.data.stickers).toEqual(page3DiskData.stickers);
    expect(p3Saved!.data.textBoxes).toEqual(page3DiskData.textBoxes);
    expect(p3Saved!.data.stickerTombstones).toEqual(page3DiskData.stickerTombstones);
    expect(p3Saved!.data.textBoxTombstones).toEqual(page3DiskData.textBoxTombstones);
  });

  it('verifies standalone PDF companion manifests against collisions (paper, planner, other PDF, normalized-name, case mismatch) and 409 fallback (Review Round 2)', async () => {
    const makePdfManifest = (title: string, fileRef: string): string =>
      createInkNotebookMarkdown({
        title,
        background: {
          kind: 'pdf',
          file: fileRef,
          pageCount: 4,
          defaultSize: [612, 792],
        },
      });

    const makePaperManifest = (title: string): string =>
      createInkNotebookMarkdown({
        title,
        background: {
          kind: 'paper',
          defaultTemplate: 'lined',
          defaultSize: [595.28, 841.89],
          pageCount: 2,
          pages: [{ id: 'p_1' }, { id: 'p_2' }],
        },
      });

    const makePlannerManifest = (title: string): string =>
      createInkNotebookMarkdown({
        title,
        background: {
          kind: 'planner',
          template: 'pro-daily',
          startYear: 2027,
          weekStart: 'sunday',
          defaultSize: [595.28, 841.89],
        },
      });

    // Helper backed by an in-memory case-sensitive vault (simulating Linux server).
    function createVaultMock(initialFiles: Record<string, string>) {
      const files = new Map<string, string>(Object.entries(initialFiles));
      const createdRequests: CreateInkNotebookFromPdfRequest[] = [];
      const api: StandalonePdfCompanionApi = {
        readNote: vi.fn(async (_vaultId, notePath) => {
          const content = files.get(notePath);
          if (content === undefined) {
            throw new ApiError(`Note not found: ${notePath}`, 404, 'not_found');
          }
          return { path: notePath, content };
        }),
        createInkNotebookFromPdf: vi.fn(async (_vaultId, body) => {
          createdRequests.push(body);
          const dir = (body.dir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
          const planned = buildNewInkNotebookPaths(dir, body.name);
          if (files.has(planned.notebookPath)) {
            throw new ApiError(`Notebook already exists: ${planned.notebookPath}`, 409, 'already_exists');
          }
          const pdfRel = body.existingPdfPath ?? planned.pdfPath;
          const fileRef =
            dir && pdfRel.startsWith(`${dir}/`) ? pdfRel.slice(dir.length + 1) : `/${pdfRel}`;
          const md = makePdfManifest(planned.title, fileRef);
          files.set(planned.notebookPath, md);
          return {
            notebook: {
              path: planned.notebookPath,
              name: planned.notebookPath.split('/').pop() ?? planned.notebookPath,
              content: md,
              version: 'sha_created',
              size: md.length,
              mtimeMs: 1_766_900_000_000,
              frontmatter: null,
            },
          };
        }),
      };
      const entries = () => [...files.keys()].map((p) => ({ path: p, isDir: false }));
      return { files, api, entries, createdRequests };
    }

    // 1. Paper-notebook collision: `Papers/Lecture.ink.md` (paper) beside `Papers/Lecture.pdf`.
    {
      const vault = createVaultMock({
        'Papers/Lecture.ink.md': makePaperManifest('Lecture'),
      });
      const lookup = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Lecture.pdf',
        entries: vault.entries(),
      });
      expect(lookup.verifiedNotebookPath).toBeNull();
      expect(lookup.occupiedPathsLower.has('papers/lecture.ink.md')).toBe(true);

      const ensured = await ensureVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        lookup,
      });
      expect(ensured).toEqual({ notebookPath: 'Papers/Lecture (2).ink.md', created: true });
      expect(
        isNotebookBackedByPdf(
          vault.files.get('Papers/Lecture (2).ink.md')!,
          'Papers/Lecture (2).ink.md',
          'Papers/Lecture.pdf',
        ),
      ).toBe(true);

      // Next session discovers the verified suffixed companion without creating `(3)`.
      const lookup2 = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Lecture.pdf',
        entries: vault.entries(),
      });
      expect(lookup2.verifiedNotebookPath).toBe('Papers/Lecture (2).ink.md');
    }

    // 2. Planner-notebook collision: `Planner/2027.ink.md` (planner) beside `Planner/2027.pdf`.
    {
      const vault = createVaultMock({
        'Planner/2027.ink.md': makePlannerManifest('2027'),
      });
      const lookup = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Planner/2027.pdf',
        entries: vault.entries(),
      });
      expect(lookup.verifiedNotebookPath).toBeNull();
      const ensured = await ensureVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        lookup,
      });
      expect(ensured).toEqual({ notebookPath: 'Planner/2027 (2).ink.md', created: true });
    }

    // 3. Different-PDF collision: `Papers/Spec.ink.md` backed by `Papers/OtherSpec.pdf` beside `Papers/Spec.pdf`.
    {
      const vault = createVaultMock({
        'Papers/Spec.ink.md': makePdfManifest('Spec', 'OtherSpec.pdf'),
      });
      const lookup = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Spec.pdf',
        entries: vault.entries(),
      });
      expect(lookup.verifiedNotebookPath).toBeNull();
      const ensured = await ensureVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        lookup,
      });
      expect(ensured).toEqual({ notebookPath: 'Papers/Spec (2).ink.md', created: true });
    }

    // 4. Normalized-name collision (`Docs/a:b.pdf` vs `Docs/a?b.pdf` both normalize to `Docs/a b.ink.md`).
    {
      const vault = createVaultMock({
        'Docs/a b.ink.md': makePdfManifest('a b', 'a:b.pdf'),
      });
      // `Docs/a:b.pdf` matches `Docs/a b.ink.md`.
      const lookupA = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Docs/a:b.pdf',
        entries: vault.entries(),
      });
      expect(lookupA.verifiedNotebookPath).toBe('Docs/a b.ink.md');

      // `Docs/a?b.pdf` MUST NOT reuse `Docs/a b.ink.md`; creates `Docs/a b (2).ink.md` instead.
      const lookupB = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Docs/a?b.pdf',
        entries: vault.entries(),
      });
      expect(lookupB.verifiedNotebookPath).toBeNull();
      const ensuredB = await ensureVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        lookup: lookupB,
      });
      expect(ensuredB).toEqual({ notebookPath: 'Docs/a b (2).ink.md', created: true });

      // Next session for `Docs/a?b.pdf` finds `Docs/a b (2).ink.md`, while `Docs/a:b.pdf` keeps `Docs/a b.ink.md`.
      const lookupB2 = await findVerifiedStandalonePdfCompanion(vault.api, {
        vaultId: 'v1',
        pdfRelPath: 'Docs/a?b.pdf',
        entries: vault.entries(),
      });
      expect(lookupB2.verifiedNotebookPath).toBe('Docs/a b (2).ink.md');
    }

    // 5. Case mismatch on case-sensitive FS (`Papers/report.ink.md` beside `Papers/Report.pdf`).
    {
      // 5a: `Papers/report.ink.md` IS backed by `Papers/Report.pdf` -> must return exact casing `Papers/report.ink.md`.
      const vaultMatch = createVaultMock({
        'Papers/report.ink.md': makePdfManifest('report', 'Report.pdf'),
      });
      const lookupMatch = await findVerifiedStandalonePdfCompanion(vaultMatch.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Report.pdf',
        entries: vaultMatch.entries(),
      });
      expect(lookupMatch.verifiedNotebookPath).toBe('Papers/report.ink.md');

      // 5b: `Papers/report.ink.md` is an unrelated paper notebook -> must reject it AND avoid case collision.
      const vaultMismatch = createVaultMock({
        'Papers/report.ink.md': makePaperManifest('report'),
      });
      const lookupMismatch = await findVerifiedStandalonePdfCompanion(vaultMismatch.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Report.pdf',
        entries: vaultMismatch.entries(),
      });
      expect(lookupMismatch.verifiedNotebookPath).toBeNull();
      const ensuredMismatch = await ensureVerifiedStandalonePdfCompanion(vaultMismatch.api, {
        vaultId: 'v1',
        lookup: lookupMismatch,
      });
      expect(ensuredMismatch).toEqual({ notebookPath: 'Papers/Report (2).ink.md', created: true });
    }

    // 6. Stale file tree + 409 "already exists" fallback verifies the colliding notebook!
    {
      // 6a: Disk already has an unrelated paper notebook at `Papers/Notes.ink.md`, omitted from stale `entries`.
      const vaultStalePaper = createVaultMock({
        'Papers/Notes.ink.md': makePaperManifest('Notes'),
      });
      const lookupStale = await findVerifiedStandalonePdfCompanion(vaultStalePaper.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Notes.pdf',
        entries: [], // stale tree
      });
      expect(lookupStale.verifiedNotebookPath).toBeNull();
      const ensured = await ensureVerifiedStandalonePdfCompanion(vaultStalePaper.api, {
        vaultId: 'v1',
        lookup: lookupStale,
      });
      // Attempt 1 hit 409, verified manifest was paper (mismatch!), advanced to attempt 2!
      expect(ensured).toEqual({ notebookPath: 'Papers/Notes (2).ink.md', created: true });
      expect(vaultStalePaper.createdRequests.map((r) => r.name)).toEqual(['Notes', 'Notes (2)']);

      // 6b: Disk concurrently received the REAL companion for `Papers/Notes.pdf`, omitted from stale `entries`.
      const vaultStaleReal = createVaultMock({
        'Papers/Notes.ink.md': makePdfManifest('Notes', 'Notes.pdf'),
      });
      const lookupReal = await findVerifiedStandalonePdfCompanion(vaultStaleReal.api, {
        vaultId: 'v1',
        pdfRelPath: 'Papers/Notes.pdf',
        entries: [], // stale tree
      });
      const ensuredReal = await ensureVerifiedStandalonePdfCompanion(vaultStaleReal.api, {
        vaultId: 'v1',
        lookup: lookupReal,
      });
      expect(ensuredReal).toEqual({ notebookPath: 'Papers/Notes.ink.md', created: false });
    }

    // 7. >120-char filename suffix keeps total length <= 120 so `buildNewInkNotebookPaths` never drops `(2)`.
    const longBase = 'A'.repeat(120);
    const suffixed = buildSuffixedCompanionTitle(longBase, 2);
    expect(suffixed.length).toBeLessThanOrEqual(120);
    expect(suffixed.endsWith(' (2)')).toBe(true);
    expect(buildNewInkNotebookPaths('Papers', suffixed).notebookPath).toContain(' (2).ink.md');
  });
});
