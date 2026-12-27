import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  BatchNoteAnnotationAnchorPatchItem,
  NoteAnnotation,
  NoteAnnotationsBatchMutationResponse,
  NoteAnnotationsListResponse,
  ResolvedAnnotationEntry,
} from '@pocketagent/protocol';

import type * as MarkdownModule from '../../agent/markdown.js';

// `renderMarkdown` delegates sanitization to DOMPurify, which requires a real browser DOM.
// Mirror existing web SSR tests (DashboardView.test.tsx, ExcalidrawView.test.tsx) by using
// `markdownToHtml` in Node SSR assertions.
vi.mock('../../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof MarkdownModule>('../../agent/markdown.js');
  return {
    ...actual,
    renderMarkdown: actual.markdownToHtml,
  };
});

import {
  AnnotationSelectionBar,
  captureSelectionSnapshot,
  type SelectionSnapshot,
} from './AnnotationSelectionBar.js';
import { AnnotationComposer } from './AnnotationComposer.js';
import { TranslatePopover } from './TranslatePopover.js';
import { extractMarkdownSurroundingContext } from '../../notes/note-translate.js';
import {
  ANNOTATION_HOVER_DELAY_MS,
  AnnotationPopover,
  shouldTriggerAnnotationHover,
} from './AnnotationPopover.js';
import { InlineCalloutCard } from './InlineCalloutCard.js';
import { AnnotationsPanel } from './AnnotationsPanel.js';
import {
  computeAnchoredCardPosition,
  computeComposerDefaults,
  getNativeDockBottomReserve,
  matchesAnnotationFilter,
  orderResolvedForPanel,
  parseMarkAnnotationIds,
  type NoteSelectionAnchor,
} from './helpers.js';
import { computeVisualViewportMetrics } from './useVisualViewportInset.js';
import {
  filterSafeBatchAnchorUpdatesAfterRefetch,
  runAnnotationMutationWithRetry,
  runBatchAnchorWriteBackWithRetry,
} from '../../notes/useNoteAnnotations.js';
import {
  snapshotStoredAnnotationAnchor,
  type StoredAnnotationAnchorSnapshot,
} from '../../notes/annotation-writeback.js';

const ULID_1 = '01J00000000000000000000001';
const ULID_2 = '01J00000000000000000000002';
const ULID_3 = '01J00000000000000000000003';
const ULID_4 = '01J00000000000000000000004';

function makeAnchor(over: Partial<NoteSelectionAnchor> = {}): NoteSelectionAnchor {
  return {
    vaultId: 'vault-1',
    notePath: 'Architecture/Consistent Hashing.md',
    noteTitle: 'Consistent Hashing.md',
    exact: 'virtual nodes',
    prefix: 'Adding ',
    suffix: ' reduces variance',
    startOffset: 7,
    endOffset: 20,
    headingAnchor: 'ring-balance',
    headingLabel: 'Ring Balance',
    ...over,
  };
}

function makeAnnotation(over: Partial<NoteAnnotation> = {}): NoteAnnotation {
  return {
    id: ULID_1,
    kind: 'callout',
    anchorType: 'text',
    color: 'yellow',
    calloutStyle: 'definition',
    displayMode: 'popover',
    matchAll: false,
    title: 'virtual nodes',
    body: 'Multiple **tokens** per physical shard.',
    quote: {
      exact: 'virtual nodes',
      prefix: 'Adding ',
      suffix: ' reduces variance',
    },
    startOffset: 7,
    endOffset: 20,
    headingAnchor: 'ring-balance',
    targetRef: null,
    source: 'user',
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...over,
  };
}

describe('PA-282: AnnotationSelectionBar (desktop & coarse pointer)', () => {
  const sampleSnapshot: SelectionSnapshot = {
    text: 'virtual nodes',
    top: 120,
    left: 300,
    below: false,
    anchor: makeAnchor(),
    rect: { top: 130, left: 250, bottom: 150, width: 100, height: 20 },
  };

  it('renders desktop floating bar with 5 color dots, Remark, Callout, and Ask AI hook', () => {
    const html = renderToStaticMarkup(
      <AnnotationSelectionBar
        containerRef={{ current: null }}
        vaultId="vault-1"
        notePath="Architecture/Consistent Hashing.md"
        noteTitle="Consistent Hashing.md"
        onQuickHighlight={() => {}}
        onStartCompose={() => {}}
        onAskAi={() => {}}
        onTranslate={() => {}}
        testSnapshot={sampleSnapshot}
        testMode="desktop"
      />,
    );
    expect(html).toContain('pa-selection-bar');
    expect(html).not.toContain('pa-selection-dock');
    expect(html).toContain('Highlight Yellow');
    expect(html).toContain('Highlight Green');
    expect(html).toContain('Highlight Blue');
    expect(html).toContain('Highlight Pink');
    expect(html).toContain('Highlight Purple');
    expect(html).toContain('Remark');
    expect(html).toContain('Callout');
    expect(html).toContain('Ask AI');
    expect(html).toContain('Translate');
  });

  it('renders coarse-pointer docked bottom selection bar with dismiss control', () => {
    const html = renderToStaticMarkup(
      <AnnotationSelectionBar
        containerRef={{ current: null }}
        vaultId="vault-1"
        notePath="Architecture/Consistent Hashing.md"
        noteTitle="Consistent Hashing.md"
        onQuickHighlight={() => {}}
        onStartCompose={() => {}}
        onAskAi={() => {}}
        onTranslate={() => {}}
        testSnapshot={sampleSnapshot}
        testMode="coarse"
      />,
    );
    expect(html).toContain('pa-selection-dock');
    expect(html).toContain('Touch selection actions');
    expect(html).toContain('Dismiss selection bar');
    expect(html).toContain('Highlight Yellow');
    expect(html).toContain('Remark');
    expect(html).toContain('Callout');
    expect(html).toContain('Ask AI');
    expect(html).toContain('Translate');
  });

  it('renders Re-attach action when reattaching an unanchored annotation', () => {
    const html = renderToStaticMarkup(
      <AnnotationSelectionBar
        containerRef={{ current: null }}
        vaultId="vault-1"
        notePath="Architecture/Consistent Hashing.md"
        noteTitle="Consistent Hashing.md"
        reattachingAnnotation={makeAnnotation()}
        onConfirmReattach={() => {}}
        onCancelReattach={() => {}}
        testSnapshot={sampleSnapshot}
        testMode="desktop"
      />,
    );
    expect(html).toContain('Re-attach here');
    expect(html).toContain('Cancel');
    expect(html).not.toContain('Highlight Yellow');
  });

  it('hides creation controls in read-only mode (invalid sidecar) while keeping Ask AI', () => {
    const html = renderToStaticMarkup(
      <AnnotationSelectionBar
        containerRef={{ current: null }}
        vaultId="vault-1"
        notePath="Architecture/Consistent Hashing.md"
        noteTitle="Consistent Hashing.md"
        readOnly
        onQuickHighlight={() => {}}
        onStartCompose={() => {}}
        onAskAi={() => {}}
        onTranslate={() => {}}
        testSnapshot={sampleSnapshot}
        testMode="desktop"
      />,
    );
    expect(html).not.toContain('Highlight Yellow');
    expect(html).not.toContain('Remark');
    expect(html).toContain('Ask AI');
    expect(html).toContain('Translate');
  });

  it('eagerly captures full NoteSelectionAnchor snapshot from DOM selection', () => {
    const textNode = {
      nodeType: 3,
      textContent: 'Adding virtual nodes reduces variance',
      parentNode: null as unknown,
    };
    const h2Text = { nodeType: 3, textContent: 'Ring Balance', parentNode: null as unknown };
    const h2 = {
      nodeType: 1,
      tagName: 'H2',
      classList: { contains: () => false },
      getAttribute: (k: string) => (k === 'id' ? 'ring-balance' : null),
      childNodes: [h2Text],
      parentNode: null as unknown,
    };
    const p = {
      nodeType: 1,
      tagName: 'P',
      classList: { contains: () => false },
      getAttribute: () => null,
      childNodes: [textNode],
      parentNode: null as unknown,
    };
    const container = {
      nodeType: 1,
      tagName: 'ARTICLE',
      classList: { contains: () => false },
      getAttribute: () => null,
      childNodes: [h2, p],
      parentNode: null,
      contains: (n: unknown) =>
        n === container || n === h2 || n === p || n === textNode || n === h2Text,
    } as unknown as HTMLElement;
    h2Text.parentNode = h2;
    h2.parentNode = container;
    textNode.parentNode = p;
    p.parentNode = container;

    const fakeSelection = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'virtual nodes',
      getRangeAt: () => ({
        collapsed: false,
        commonAncestorContainer: textNode,
        startContainer: textNode,
        startOffset: 7,
        endContainer: textNode,
        endOffset: 20,
        getBoundingClientRect: () => ({ top: 200, left: 100, bottom: 220, width: 80, height: 20 }),
      }),
    } as unknown as Selection;

    const snap = captureSelectionSnapshot({
      container,
      selection: fakeSelection,
      vaultId: 'vault-1',
      notePath: 'Architecture/Consistent Hashing.md',
      noteTitle: 'Consistent Hashing.md',
      coarse: true,
      viewportWidth: 390,
      viewportHeight: 844,
    });

    expect(snap).not.toBeNull();
    expect(snap!.anchor).toEqual({
      vaultId: 'vault-1',
      notePath: 'Architecture/Consistent Hashing.md',
      noteTitle: 'Consistent Hashing.md',
      exact: 'virtual nodes',
      prefix: 'Ring BalanceAdding ',
      suffix: ' reduces variance',
      startOffset: 19,
      endOffset: 32,
      headingAnchor: 'ring-balance',
      headingLabel: 'Ring Balance',
    });
  });
});

describe('PA-282: AnnotationComposer smart defaults & rendering', () => {
  it('computes smart defaults for <=4-word single-line terms vs longer passages', () => {
    const shortDef = computeComposerDefaults('consistent hashing');
    expect(shortDef.isShortTerm).toBe(true);
    expect(shortDef.canMatchAll).toBe(true);
    expect(shortDef.calloutStyle).toBe('definition');
    expect(shortDef.displayMode).toBe('popover');
    expect(shortDef.title).toBe('consistent hashing');

    const longDef = computeComposerDefaults(
      'This spans more than four words across a single sentence.',
    );
    expect(longDef.isShortTerm).toBe(false);
    expect(longDef.canMatchAll).toBe(false);
    expect(longDef.calloutStyle).toBe('note');
    expect(longDef.displayMode).toBe('popover');
    expect(longDef.title).toBe('');

    const multilineDef = computeComposerDefaults('line one\nline two');
    expect(multilineDef.isShortTerm).toBe(false);
    expect(multilineDef.canMatchAll).toBe(false);
  });

  it('renders Callout composer with prefilled title & match-all checkbox for short term, and hides match-all for long quote', () => {
    const shortHtml = renderToStaticMarkup(
      <AnnotationComposer
        mode="create"
        initialKind="callout"
        quoteExact="virtual nodes"
        anchor={makeAnchor()}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(shortHtml).toContain('Highlight all occurrences in this note');
    expect(shortHtml).toContain('value="virtual nodes"');
    expect(shortHtml).toContain('Popover');
    expect(shortHtml).toContain('Inline card');

    const longHtml = renderToStaticMarkup(
      <AnnotationComposer
        mode="create"
        initialKind="callout"
        quoteExact="A longer multi-word passage explaining ring partitioning"
        anchor={makeAnchor({
          exact: 'A longer multi-word passage explaining ring partitioning',
        })}
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(longHtml).not.toContain('Highlight all occurrences in this note');
    expect(longHtml).toContain('Inline card');
  });
});

describe('PA-282: AnnotationPopover & InlineCalloutCard', () => {
  it('triggers hover preview only for mouse and pen, never finger touch', () => {
    expect(ANNOTATION_HOVER_DELAY_MS).toBe(180);
    expect(shouldTriggerAnnotationHover('mouse')).toBe(true);
    expect(shouldTriggerAnnotationHover('pen')).toBe(true);
    expect(shouldTriggerAnnotationHover('touch')).toBe(false);
    expect(shouldTriggerAnnotationHover(undefined)).toBe(false);
  });

  it('renders overlapping tabs, badges, recolor dots, Inline toggle, Ask AI, Delete, and Markdown body', () => {
    const ann1 = makeAnnotation({
      id: ULID_1,
      kind: 'callout',
      calloutStyle: 'definition',
      displayMode: 'popover',
      matchAll: true,
      source: 'ask_ai',
      title: 'Virtual Nodes',
      body: 'Distributes **load** evenly.',
    });
    const ann2 = makeAnnotation({
      id: ULID_2,
      kind: 'remark',
      color: 'blue',
      calloutStyle: null,
      title: null,
      body: 'Re-read before review.',
      source: 'user',
    });

    const html = renderToStaticMarkup(
      <AnnotationPopover
        annotations={[ann1, ann2]}
        activeId={ULID_1}
        mode="pinned"
        isSecondary
        onSelectAnnotation={() => {}}
        onRecolor={() => {}}
        onToggleDisplayMode={() => {}}
        onEdit={() => {}}
        onAskAi={() => {}}
        onDelete={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain('Overlapping annotations');
    expect(html).toContain('Virtual Nodes');
    expect(html).toContain('Remark');
    expect(html).toContain('Ask AI');
    expect(html).toContain('Matched across note');
    expect(html).toContain('<strong>load</strong>');
    expect(html).toContain('Recolor Yellow');
    expect(html).toContain('Inline');
    expect(html).toContain('Edit');
    expect(html).toContain('Delete');
  });

  it('renders InlineCalloutCard reusing Obsidian .callout CSS with Personal badge', () => {
    const ann = makeAnnotation({
      id: ULID_3,
      kind: 'callout',
      calloutStyle: 'tip',
      displayMode: 'inline',
      title: 'Replication factor',
      body: 'Keep `N >= 3` for quorum tolerance.',
    });

    const html = renderToStaticMarkup(
      <InlineCalloutCard
        annotation={ann}
        onSwitchToPopover={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    );

    expect(html).toContain('class="callout pa-ann-inline-card');
    expect(html).toContain('data-callout="tip"');
    expect(html).toContain('Personal');
    expect(html).toContain('Replication factor');
    expect(html).toContain('<code>N &gt;= 3</code>');
    expect(html).toContain('Switch to popover');
  });
});

describe('PA-282: AnnotationsPanel filtering, search, unanchored bucket, and invalid-state banner', () => {
  const annCallout = makeAnnotation({
    id: ULID_1,
    kind: 'callout',
    title: 'Quorum',
    quote: { exact: 'quorum read', prefix: '', suffix: '' },
    body: 'Requires majority.',
    startOffset: 10,
    endOffset: 21,
  });
  const annRemark = makeAnnotation({
    id: ULID_2,
    kind: 'remark',
    color: 'green',
    calloutStyle: null,
    title: null,
    quote: { exact: 'leader lease', prefix: '', suffix: '' },
    body: 'Clock skew caveat.',
    startOffset: 50,
    endOffset: 62,
  });
  const annHighlight = makeAnnotation({
    id: ULID_3,
    kind: 'highlight',
    color: 'pink',
    calloutStyle: null,
    title: null,
    quote: { exact: 'log compaction', prefix: '', suffix: '' },
    body: '',
    startOffset: 90,
    endOffset: 104,
  });
  const annOrphaned = makeAnnotation({
    id: ULID_4,
    kind: 'remark',
    color: 'blue',
    calloutStyle: null,
    title: null,
    quote: { exact: 'deleted legacy paragraph', prefix: '', suffix: '' },
    body: 'Old note about v1.',
    startOffset: 120,
    endOffset: 144,
  });

  const resolved: ResolvedAnnotationEntry[] = [
    {
      annotation: annCallout,
      reanchor: { status: 'exact_offset', tier: 1, start: 10, end: 21, matchedText: 'quorum read', similarity: 1 },
      secondaryMatches: [],
    },
    {
      annotation: annRemark,
      reanchor: { status: 'exact_offset', tier: 1, start: 50, end: 62, matchedText: 'leader lease', similarity: 1 },
      secondaryMatches: [],
    },
    {
      annotation: annHighlight,
      reanchor: { status: 'exact_offset', tier: 1, start: 90, end: 104, matchedText: 'log compaction', similarity: 1 },
      secondaryMatches: [],
    },
  ];

  it('renders filter chips (All/Callouts/Remarks/Highlights), document-ordered cards, and Unanchored bucket with Re-attach', () => {
    const html = renderToStaticMarkup(
      <AnnotationsPanel
        variant="docked"
        annotations={[annCallout, annRemark, annHighlight, annOrphaned]}
        resolved={resolved}
        orphaned={[annOrphaned]}
        annotationsVisible
        sidecarState="ok"
        onToggleAnnotationsVisible={() => {}}
        onFocusAnnotation={() => {}}
        onEditAnnotation={() => {}}
        onDeleteAnnotation={() => {}}
        onStartReattach={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain('All');
    expect(html).toContain('Callouts');
    expect(html).toContain('Remarks');
    expect(html).toContain('Highlights');
    expect(html).toContain('>Ink<');
    expect(html).toContain('Unanchored (note edited)');
    expect(html).toContain('Re-attach');
    expect(html).toContain('deleted legacy paragraph');

    // Verify document ordering: Quorum appears before leader lease which appears before log compaction
    const pos1 = html.indexOf('Quorum');
    const pos2 = html.indexOf('leader lease');
    const pos3 = html.indexOf('log compaction');
    expect(pos1).toBeGreaterThan(-1);
    expect(pos2).toBeGreaterThan(pos1);
    expect(pos3).toBeGreaterThan(pos2);
  });

  it('filters by kind and search query accurately', () => {
    expect(matchesAnnotationFilter(annCallout, 'callout', '')).toBe(true);
    expect(matchesAnnotationFilter(annRemark, 'callout', '')).toBe(false);
    expect(matchesAnnotationFilter(annRemark, 'all', 'clock skew')).toBe(true);
    expect(matchesAnnotationFilter(annHighlight, 'all', 'clock skew')).toBe(false);

    const filteredHtml = renderToStaticMarkup(
      <AnnotationsPanel
        variant="sheet"
        annotations={[annCallout, annRemark, annHighlight, annOrphaned]}
        resolved={resolved}
        orphaned={[annOrphaned]}
        annotationsVisible={false}
        sidecarState="ok"
        initialFilter="remark"
        initialSearchQuery="clock"
        onToggleAnnotationsVisible={() => {}}
        onFocusAnnotation={() => {}}
        onEditAnnotation={() => {}}
        onDeleteAnnotation={() => {}}
        onStartReattach={() => {}}
        onClose={() => {}}
      />,
    );

    expect(filteredHtml).toContain('pa-ann-sheet');
    expect(filteredHtml).toContain('Highlights are hidden on this note.');
    expect(filteredHtml).toContain('leader lease');
    expect(filteredHtml).not.toContain('Quorum');
    expect(filteredHtml).not.toContain('log compaction');
  });

  it('renders read-only invalid sidecar banner and disables mutations', () => {
    const html = renderToStaticMarkup(
      <AnnotationsPanel
        variant="docked"
        annotations={[]}
        resolved={[]}
        orphaned={[]}
        annotationsVisible
        sidecarState="invalid"
        sidecarError="Unexpected token in JSON"
        onToggleAnnotationsVisible={() => {}}
        onFocusAnnotation={() => {}}
        onEditAnnotation={() => {}}
        onDeleteAnnotation={() => {}}
        onStartReattach={() => {}}
        onClose={() => {}}
      />,
    );

    expect(html).toContain('pa-ann-invalid-banner');
    expect(html).toContain('Annotations file can&#x27;t be read; not modified.');
    expect(html).toContain('Unexpected token in JSON');
  });

  it('orders annotations by resolved start offset and parses ULID mark ids', () => {
    const ordered = orderResolvedForPanel(
      [resolved[2]!, resolved[0]!, resolved[1]!],
      [annHighlight, annCallout, annRemark],
    );
    expect(ordered.map((a) => a.id)).toEqual([ULID_1, ULID_2, ULID_3]);

    const fakeMark = {
      getAttribute: (k: string) =>
        k === 'data-ann-ids'
          ? `${ULID_2},${ULID_1}`
          : k === 'data-ann-primary'
            ? ULID_2
            : k === 'data-ann-secondary'
              ? '1'
              : null,
    } as unknown as Element;
    expect(parseMarkAnnotationIds(fakeMark)).toEqual({
      annIds: [ULID_2, ULID_1],
      primaryId: ULID_2,
      isSecondary: true,
    });
  });

  it('computes visual viewport keyboard inset cleanly', () => {
    expect(computeVisualViewportMetrics(844, { height: 520, offsetTop: 0 })).toEqual({
      kbInset: 324,
      vvHeight: 520,
    });
    expect(computeVisualViewportMetrics(844, { height: 860, offsetTop: 0 })).toEqual({
      kbInset: 0,
      vvHeight: 860,
    });
  });
});

describe('PA-282: Concurrency 409 refetch-and-retry-once runner', () => {
  it('refetches and retries once on 409 version_conflict', async () => {
    let attempts = 0;
    const seenVersions: Array<string | null> = [];
    const freshList: NoteAnnotationsListResponse = {
      path: 'Note.md',
      annotations: [makeAnnotation()],
      version: 'sha256-fresh-v2',
      state: 'ok',
    };

    const res = await runAnnotationMutationWithRetry({
      getVersion: () => 'sha256-stale-v1',
      mutate: async (baseVersion) => {
        attempts++;
        seenVersions.push(baseVersion);
        if (attempts === 1) {
          throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' });
        }
        return { version: 'sha256-after-v3' };
      },
      refetch: async () => freshList,
    });

    expect(attempts).toBe(2);
    expect(seenVersions).toEqual(['sha256-stale-v1', 'sha256-fresh-v2']);
    expect(res.retried).toBe(true);
    expect(res.result.version).toBe('sha256-after-v3');
  });

  it('aborts retry and throws when refetch discovers an invalid sidecar', async () => {
    let attempts = 0;
    await expect(
      runAnnotationMutationWithRetry({
        getVersion: () => 'sha256-stale-v1',
        mutate: async () => {
          attempts++;
          throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' });
        },
        refetch: async () => ({
          path: 'Note.md',
          annotations: [],
          version: null,
          state: 'invalid',
          error: 'Corrupt sidecar JSON',
        }),
      }),
    ).rejects.toThrow('Corrupt sidecar JSON');
    expect(attempts).toBe(1);
  });

  it('throws on second 409 so caller rolls back optimistic state and shows banner', async () => {
    let attempts = 0;
    await expect(
      runAnnotationMutationWithRetry({
        getVersion: () => 'sha256-v1',
        mutate: async () => {
          attempts++;
          throw Object.assign(new Error('Version conflict'), { status: 409, code: 'version_conflict' });
        },
        refetch: async () => ({
          path: 'Note.md',
          annotations: [makeAnnotation()],
          version: 'sha256-v2',
          state: 'ok',
        }),
      }),
    ).rejects.toThrow('Version conflict');
    expect(attempts).toBe(2);
  });
});

describe('PA-283: Batched anchor write-back 409 retry protects concurrent anchor changes', () => {
  it('drops items re-attached or modified on another device after 409 refetch while retrying unaffected siblings', async () => {
    const annA = makeAnnotation({
      id: ULID_1,
      quote: { exact: 'virtual nodes', prefix: 'Adding ', suffix: ' reduces' },
      startOffset: 10,
      endOffset: 23,
      headingAnchor: 'ring-balance',
    });
    const annB = makeAnnotation({
      id: ULID_2,
      color: 'yellow',
      quote: { exact: 'consistent hashing', prefix: 'Use ', suffix: ' for routing' },
      startOffset: 50,
      endOffset: 68,
      headingAnchor: 'ring-balance',
    });

    const baselineById = new Map<string, StoredAnnotationAnchorSnapshot>([
      [annA.id, snapshotStoredAnnotationAnchor(annA)],
      [annB.id, snapshotStoredAnnotationAnchor(annB)],
    ]);

    const updates: BatchNoteAnnotationAnchorPatchItem[] = [
      {
        id: annA.id,
        quote: { exact: 'virtual nodes', prefix: 'New intro. Adding ', suffix: ' reduces' },
        startOffset: 21,
        endOffset: 34,
        headingAnchor: 'ring-balance',
      },
      {
        id: annB.id,
        quote: { exact: 'consistent hashing', prefix: 'Use ', suffix: ' for routing' },
        startOffset: 61,
        endOffset: 79,
        headingAnchor: 'ring-balance',
      },
    ];

    // Device B concurrently re-attached annA to a different passage, and recolored annB (anchor unchanged).
    const annAReattachedOnDeviceB: NoteAnnotation = {
      ...annA,
      quote: { exact: 'reattached target span', prefix: 'Elsewhere ', suffix: ' end.' },
      startOffset: 300,
      endOffset: 322,
      headingAnchor: 'other-section',
    };
    const annBRecoloredOnDeviceB: NoteAnnotation = {
      ...annB,
      color: 'green',
    };

    const calls: Array<{ baseVersion: string; ids: string[] }> = [];
    const res = await runBatchAnchorWriteBackWithRetry({
      getVersion: () => 'sha256-v1',
      updates,
      baselineById,
      mutate: async (baseVersion, activeUpdates): Promise<NoteAnnotationsBatchMutationResponse> => {
        calls.push({ baseVersion, ids: activeUpdates.map((u) => u.id) });
        if (calls.length === 1) {
          throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' });
        }
        return {
          updatedIds: activeUpdates.map((u) => u.id),
          annotations: [
            annAReattachedOnDeviceB,
            {
              ...annBRecoloredOnDeviceB,
              startOffset: 61,
              endOffset: 79,
            },
          ],
          version: 'sha256-v3',
        };
      },
      refetch: async (): Promise<NoteAnnotationsListResponse> => ({
        path: 'Note.md',
        annotations: [annAReattachedOnDeviceB, annBRecoloredOnDeviceB],
        version: 'sha256-v2',
        state: 'ok',
      }),
    });

    expect(calls).toEqual([
      { baseVersion: 'sha256-v1', ids: [ULID_1, ULID_2] },
      { baseVersion: 'sha256-v2', ids: [ULID_2] },
    ]);
    expect(res.retried).toBe(true);
    expect(res.superseded).toBe(false);
    expect(res.result?.updatedIds).toEqual([ULID_2]);
    // Device B's re-attach on annA was preserved, never overwritten.
    expect(res.result?.annotations.find((a) => a.id === ULID_1)?.quote.exact).toBe(
      'reattached target span',
    );
  });

  it('skips retry cleanly without throwing when every queued item had its stored anchor modified or deleted elsewhere', async () => {
    const annA = makeAnnotation({
      id: ULID_1,
      quote: { exact: 'virtual nodes', prefix: 'Adding ', suffix: ' reduces' },
      startOffset: 10,
      endOffset: 23,
      headingAnchor: 'ring-balance',
    });
    const annB = makeAnnotation({
      id: ULID_2,
      quote: { exact: 'replica set', prefix: 'Each ', suffix: ' stays synced' },
      startOffset: 40,
      endOffset: 51,
      headingAnchor: 'ring-balance',
    });

    const baselineById = new Map<string, StoredAnnotationAnchorSnapshot>([
      [annA.id, snapshotStoredAnnotationAnchor(annA)],
      [annB.id, snapshotStoredAnnotationAnchor(annB)],
    ]);

    const updates: BatchNoteAnnotationAnchorPatchItem[] = [
      { id: annA.id, startOffset: 20, endOffset: 33 },
      { id: annB.id, startOffset: 50, endOffset: 61 },
    ];

    let attempts = 0;
    const freshList: NoteAnnotationsListResponse = {
      path: 'Note.md',
      annotations: [
        // annA's stored startOffset changed on another device; annB was deleted
        { ...annA, startOffset: 15, endOffset: 28 },
      ],
      version: 'sha256-v2',
      state: 'ok',
    };

    const res = await runBatchAnchorWriteBackWithRetry({
      getVersion: () => 'sha256-v1',
      updates,
      baselineById,
      mutate: async () => {
        attempts++;
        throw Object.assign(new Error('Conflict'), { status: 409, code: 'version_conflict' });
      },
      refetch: async () => freshList,
    });

    expect(attempts).toBe(1);
    expect(res.result).toBeNull();
    expect(res.retried).toBe(false);
    expect(res.superseded).toBe(true);
    expect(res.freshList).toBe(freshList);
  });

  it('filterSafeBatchAnchorUpdatesAfterRefetch detects changes to any anchor field and missing baselines', () => {
    const base = makeAnnotation({
      id: ULID_1,
      quote: { exact: 'target', prefix: 'pre ', suffix: ' post' },
      startOffset: 10,
      endOffset: 16,
      headingAnchor: 'sec-1',
    });
    const baseline = new Map<string, StoredAnnotationAnchorSnapshot>([
      [base.id, snapshotStoredAnnotationAnchor(base)],
    ]);
    const patch: BatchNoteAnnotationAnchorPatchItem = { id: base.id, startOffset: 20, endOffset: 26 };

    // Metadata-only changes (color, body, title) keep the update eligible for retry.
    expect(
      filterSafeBatchAnchorUpdatesAfterRefetch(
        [patch],
        baseline,
        [{ ...base, color: 'pink', body: 'updated note' }],
      ),
    ).toEqual([patch]);

    // Any stored anchor field change drops the update.
    const anchorVariants: NoteAnnotation[] = [
      { ...base, quote: { ...base.quote, exact: 'other' } },
      { ...base, quote: { ...base.quote, prefix: 'diff ' } },
      { ...base, quote: { ...base.quote, suffix: ' diff' } },
      { ...base, startOffset: 11 },
      { ...base, endOffset: 17 },
      { ...base, headingAnchor: 'sec-2' },
      { ...base, deleted: true },
    ];
    for (const variant of anchorVariants) {
      expect(filterSafeBatchAnchorUpdatesAfterRefetch([patch], baseline, [variant])).toEqual([]);
    }

    // Missing baseline conservatively drops the update.
    expect(filterSafeBatchAnchorUpdatesAfterRefetch([patch], new Map(), [base])).toEqual([]);
  });
});

describe('PA-286: TranslatePopover & context extraction', () => {
  it('renders TranslatePopover with To language selector, Fast AI badge, Context-aware footer, and close button', () => {
    const html = renderToStaticMarkup(
      <TranslatePopover
        vaultId="vault-1"
        request={{
          text: 'Consistent hashing minimizes key movement.',
          anchorRect: { top: 120, left: 200, bottom: 140, width: 120, height: 20 },
          context: { articleTitle: 'Consistent Hashing', sectionHeading: 'Overview' },
        }}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('pa-translate-popover');
    expect(html).toContain('data-annotation-ui="true"');
    expect(html).toContain('Fast AI');
    expect(html).toContain('Auto-detect');
    expect(html).toContain('aria-label="Translate to language"');
    expect(html).toContain('aria-label="Close translation"');
    expect(html).toContain('Context-aware');
    expect(html).toContain('Copy');
    expect(html).toContain('Close');
  });

  it('extracts surrounding paragraph context from Markdown source for Live/Source modes', () => {
    const md = '# Heading\n\nFirst paragraph here.\n\nConsistent hashing maps keys onto a ring using virtual nodes.\n\nThird paragraph.';
    const idx = md.indexOf('virtual nodes');
    expect(extractMarkdownSurroundingContext(md, idx, idx + 'virtual nodes'.length)).toBe(
      'Consistent hashing maps keys onto a ring using virtual nodes.',
    );
  });
});

describe('Native iOS bottom dock clearance for annotation overlays', () => {
  it('returns 0 outside native iOS dock-visible state and reserves clearance when dock is visible', () => {
    const origDocument = (globalThis as { document?: unknown }).document;
    const origWindow = (globalThis as { window?: unknown }).window;
    try {
      expect(getNativeDockBottomReserve()).toBe(0);

      // Regular browser (no ios-native class) -> 0
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          classList: { contains: () => false },
          dataset: { nativeDock: 'visible' },
        },
      };
      (globalThis as { window?: unknown }).window = {
        getComputedStyle: () => ({ getPropertyValue: () => '76px' }),
      };
      expect(getNativeDockBottomReserve()).toBe(0);

      // Native iOS with dock hidden (e.g., keyboard open or breakout) -> 0
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          classList: { contains: (cls: string) => cls === 'ios-native' },
          dataset: {},
        },
      };
      expect(getNativeDockBottomReserve()).toBe(0);

      // Native iOS with dock visible -> dock inset + home-indicator clearance
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          classList: { contains: (cls: string) => cls === 'ios-native' },
          dataset: { nativeDock: 'visible' },
        },
      };
      expect(getNativeDockBottomReserve()).toBe(100);

      // Native Android with dock hidden -> 0
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          classList: { contains: (cls: string) => cls === 'android-native' },
          dataset: {},
        },
      };
      expect(getNativeDockBottomReserve()).toBe(0);

      // Native Android with dock visible -> dock inset + gesture clearance
      (globalThis as { document?: unknown }).document = {
        documentElement: {
          classList: { contains: (cls: string) => cls === 'android-native' },
          dataset: { nativeDock: 'visible' },
        },
      };
      expect(getNativeDockBottomReserve()).toBe(100);
    } finally {
      if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = origDocument;
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  it('flips/clamps anchored annotation cards above the reserved native bottom dock zone', () => {
    const anchorNearBottom = { top: 680, left: 200, bottom: 700, width: 120, height: 20 };
    const cardHeight = 200;
    const viewportHeight = 820;

    // Without bottom dock reserve, spaceBelow = 820 - 700 - 12 = 108 (< 200, < spaceAbove = 624)
    // and with a higher anchor where spaceBelow barely fits without dock (anchor.bottom = 600):
    const anchorLowerMid = { top: 580, left: 200, bottom: 600, width: 120, height: 20 };
    const withoutDock = computeAnchoredCardPosition(anchorLowerMid, 320, cardHeight, 1024, viewportHeight, 0);
    expect(withoutDock.top).toBe(608); // fits below (608 + 200 <= 808)

    // With 100px native dock reserve, usableHeight = 720, spaceBelow = 108 < 200 -> flips above!
    const withDock = computeAnchoredCardPosition(anchorLowerMid, 320, cardHeight, 1024, viewportHeight, 100);
    expect(withDock.top).toBe(372); // 580 - 200 - 8
    expect(withDock.top + cardHeight).toBeLessThanOrEqual(viewportHeight - 100);

    // Near-bottom anchor also stays well above viewportHeight - bottomInset
    const nearBottomWithDock = computeAnchoredCardPosition(
      anchorNearBottom,
      320,
      cardHeight,
      1024,
      viewportHeight,
      100,
    );
    expect(nearBottomWithDock.top + cardHeight).toBeLessThanOrEqual(viewportHeight - 100);
  });
});
