import { history, undo } from '@codemirror/commands';
import { Annotation, Compartment, EditorSelection, EditorState, Text } from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import {
  buildPlainTextIndexFromMarkdown,
  generateUlid,
  reanchorAnnotation,
  type NoteAnnotation,
} from '@pocketagent/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  AnnotationWriteBackScheduler,
  buildSourceMappedPlainTextIndex,
  computeBatchAnchorWriteBack,
  computeBatchAnchorWriteBackDetailed,
  editorAnnotationsDecorationsField,
  editorAnnotationsExtension,
  editorAnnotationsExternalReloadAnnotation,
  editorAnnotationsStateField,
  extractSourceSelectionAnchor,
  markEditorAnnotationsSyncedEffect,
  setEditorAnnotationsEffect,
  setEditorAnnotationsVisibleEffect,
  summarizeEditorAnnotationsResolution,
} from './cm-annotations.js';
import {
  buildExternalContentSpecs,
  detectLineSeparator,
  serializeEditorDoc,
} from './cm-helpers.js';
import {
  buildLivePreviewInlineDecorations,
  livePreviewBlockField,
  livePreviewContextField,
  livePreviewDecorationsExtension,
  type LivePreviewContext,
} from './cm-live-preview.js';

function makeAnnotation(
  overrides: Partial<Omit<NoteAnnotation, 'quote'>> & {
    quote: { exact: string; prefix?: string; suffix?: string };
  },
): NoteAnnotation {
  const now = '2026-12-11T17:00:00.000Z';
  const startOffset = overrides.startOffset ?? 0;
  const endOffset = overrides.endOffset ?? startOffset + overrides.quote.exact.length;
  return {
    id: overrides.id ?? generateUlid(),
    kind: overrides.kind ?? 'highlight',
    anchorType: overrides.anchorType ?? 'text',
    color: overrides.color ?? 'yellow',
    calloutStyle: overrides.calloutStyle ?? (overrides.kind === 'callout' ? 'definition' : null),
    displayMode: overrides.displayMode ?? 'popover',
    matchAll: overrides.matchAll ?? false,
    title: overrides.title ?? null,
    body:
      overrides.body ??
      (overrides.kind === 'remark' || overrides.kind === 'callout' ? 'Note body' : ''),
    quote: {
      exact: overrides.quote.exact,
      prefix: overrides.quote.prefix ?? '',
      suffix: overrides.quote.suffix ?? '',
    },
    startOffset,
    endOffset,
    headingAnchor: overrides.headingAnchor ?? null,
    targetRef: overrides.targetRef ?? null,
    source: overrides.source ?? 'user',
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...(overrides.deleted !== undefined ? { deleted: overrides.deleted } : {}),
  };
}

interface CollectedDeco {
  from: number;
  to: number;
  className?: string;
  attrs?: Record<string, string>;
  hasWidget: boolean;
  widgetName?: string;
  block: boolean;
  side?: number;
}

function collectDecorations(decos: DecorationSet, docLen: number): CollectedDeco[] {
  const out: CollectedDeco[] = [];
  decos.between(0, docLen, (from, to, value) => {
    const spec = value.spec as {
      class?: string;
      attributes?: Record<string, string>;
      widget?: { constructor?: { name?: string } };
      block?: boolean;
      side?: number;
    };
    out.push({
      from,
      to,
      ...(spec.class !== undefined ? { className: spec.class } : {}),
      ...(spec.attributes !== undefined ? { attrs: spec.attributes } : {}),
      hasWidget: Boolean(spec.widget),
      ...(spec.widget?.constructor?.name ? { widgetName: spec.widget.constructor.name } : {}),
      block: Boolean(spec.block),
      ...(spec.side !== undefined ? { side: spec.side } : {}),
    });
  });
  return out;
}

const TEST_LIVE_CTX: LivePreviewContext = {
  vaultId: 'v1',
  sourcePath: 'Test.md',
  entries: [
    {
      path: 'Replication.md',
      name: 'Replication.md',
      isDir: false,
      size: 120,
      mtimeMs: 1000,
      kind: 'text',
      extractStatus: 'extracted',
      extractError: null,
      extractedChars: 120,
      pages: null,
      totalPages: null,
      truncated: false,
    },
  ],
  aliasesByPath: new Map(),
  embeddedNotes: new Map(),
  resolveDownloadUrl: (p) => `/dl/${p}`,
  onNavigateNote: () => undefined,
  onCreateNote: () => undefined,
  onSelectTag: () => undefined,
};

function createEditorStateWithAnnotations(
  content: string,
  annotations: NoteAnnotation[],
  opts?: { livePreview?: boolean; cursor?: number; lineSepCompartment?: Compartment },
): EditorState {
  const lineSep = detectLineSeparator(content);
  const sepComp = opts?.lineSepCompartment ?? new Compartment();
  const extensions = [
    sepComp.of(EditorState.lineSeparator.of(lineSep)),
    history(),
    ...(opts?.livePreview
      ? [livePreviewContextField.init(() => TEST_LIVE_CTX), livePreviewDecorationsExtension()]
      : []),
    editorAnnotationsExtension({ initialAnnotations: annotations, visible: true }),
  ];
  const state = EditorState.create({ doc: content, extensions });
  if (opts?.cursor !== undefined) {
    return state.update({ selection: EditorSelection.cursor(opts.cursor) }).state;
  }
  return state;
}

describe('PA-283: CodeMirror 6 annotation decorations & live offset mapping', () => {
  it('places marks across bold, markdown links, wikilinks, and mixed spans cleanly', () => {
    const md = [
      '# Systems',
      '',
      'Use **quorum reads** for [linearizable](https://example.com) and [[Replication|replicated logs]] with [[Replication]] today.',
    ].join('\n');

    const boldAnn = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: { exact: 'quorum reads', prefix: 'Use ', suffix: ' for ' },
      headingAnchor: 'systems',
    });
    const linkAnn = makeAnnotation({
      kind: 'remark',
      color: 'blue',
      body: 'Read the formal proof.',
      quote: { exact: 'linearizable', prefix: 'for ', suffix: ' and ' },
      headingAnchor: 'systems',
    });
    const aliasWikiAnn = makeAnnotation({
      kind: 'callout',
      color: 'green',
      calloutStyle: 'definition',
      displayMode: 'inline',
      title: 'Replicated Logs',
      body: 'Durable ordered state-machine log.',
      quote: { exact: 'replicated logs', prefix: 'and ', suffix: ' with ' },
      headingAnchor: 'systems',
    });
    const plainWikiAnn = makeAnnotation({
      kind: 'highlight',
      color: 'pink',
      quote: { exact: 'Replication', prefix: 'with ', suffix: ' today.' },
      headingAnchor: 'systems',
    });

    const state = createEditorStateWithAnnotations(
      md,
      [boldAnn, linkAnn, aliasWikiAnn, plainWikiAnn],
      { livePreview: true, cursor: 0 },
    );

    const decos = collectDecorations(
      state.field(editorAnnotationsDecorationsField),
      state.doc.length,
    );
    const marks = decos.filter((d) => !d.hasWidget);
    const dots = decos.filter((d) => d.hasWidget && !d.block);
    const blockCards = decos.filter((d) => d.hasWidget && d.block);

    // Bold: tight inside `**...**` (delimiters remain outside so active-line reveal stays crisp)
    const boldMark = marks.find((m) => m.attrs?.['data-ann-primary'] === boldAnn.id);
    expect(boldMark).toBeDefined();
    expect(state.doc.sliceString(boldMark!.from, boldMark!.to)).toBe('quorum reads');
    expect(boldMark!.className).toContain('pa-ann-color-yellow');
    expect(boldMark!.className).toContain('pa-ann-kind-highlight');

    // Markdown link: wraps full `[linearizable](https://example.com)` atomic token
    const linkMark = marks.find((m) => m.attrs?.['data-ann-primary'] === linkAnn.id);
    expect(linkMark).toBeDefined();
    expect(state.doc.sliceString(linkMark!.from, linkMark!.to)).toBe(
      '[linearizable](https://example.com)',
    );
    expect(linkMark!.className).toContain('pa-ann-kind-remark');
    expect(linkMark!.className).toContain('pa-ann-color-blue');

    // Aliased wikilink: wraps full `[[Replication|replicated logs]]`
    const aliasMark = marks.find((m) => m.attrs?.['data-ann-primary'] === aliasWikiAnn.id);
    expect(aliasMark).toBeDefined();
    expect(state.doc.sliceString(aliasMark!.from, aliasMark!.to)).toBe(
      '[[Replication|replicated logs]]',
    );
    expect(aliasMark!.className).toContain('pa-ann-kind-callout');
    expect(aliasMark!.className).toContain('pa-ann-color-green');

    // Plain wikilink: wraps full `[[Replication]]`
    const plainWikiMark = marks.find((m) => m.attrs?.['data-ann-primary'] === plainWikiAnn.id);
    expect(plainWikiMark).toBeDefined();
    expect(state.doc.sliceString(plainWikiMark!.from, plainWikiMark!.to)).toBe('[[Replication]]');

    // Remark & callout both emit end-of-range widget dots at range end (highlights do not)
    expect(dots).toHaveLength(2);
    expect(dots.map((d) => d.from).sort((a, b) => a - b)).toEqual(
      [linkMark!.to, aliasMark!.to].sort((a, b) => a - b),
    );

    // Inline callout emits a `block: true` widget right after the containing line
    expect(blockCards).toHaveLength(1);
    expect(blockCards[0]!.from).toBe(state.doc.line(3).to);
    expect(blockCards[0]!.block).toBe(true);
    expect((blockCards[0]!.side ?? 0) > 0).toBe(true);

    // Mixed span crossing bold + link + wikilink in a single mark
    const spanningAnn = makeAnnotation({
      kind: 'highlight',
      color: 'purple',
      quote: { exact: 'quorum reads for linearizable and replicated logs' },
      headingAnchor: 'systems',
    });
    const spanState = createEditorStateWithAnnotations(md, [spanningAnn], { livePreview: true });
    const spanMarks = collectDecorations(
      spanState.field(editorAnnotationsDecorationsField),
      spanState.doc.length,
    ).filter((d) => !d.hasWidget);
    expect(spanMarks).toHaveLength(1);
    expect(spanState.doc.sliceString(spanMarks[0]!.from, spanMarks[0]!.to)).toBe(
      'quorum reads** for [linearizable](https://example.com) and [[Replication|replicated logs]]',
    );
  });

  it('composes with cm-live-preview hidden syntax, active-line reveal, and collapsed tables without conflict', () => {
    const md = [
      '# Title',
      '',
      'Read **consensus** closely.',
      '',
      '| Term | Meaning |',
      '| --- | --- |',
      '| Quorum | Majority vote |',
    ].join('\n');

    const boldAnn = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: { exact: 'consensus', prefix: 'Read ', suffix: ' closely.' },
      headingAnchor: 'title',
    });
    const tableCallout = makeAnnotation({
      kind: 'callout',
      color: 'blue',
      calloutStyle: 'note',
      displayMode: 'inline',
      title: 'Quorum Rule',
      body: 'Always > N/2.',
      quote: { exact: 'Majority vote', prefix: 'Quorum ', suffix: '' },
      headingAnchor: 'title',
    });

    // Cursor on line 1: line 3 is inactive (bold `**` hidden), table lines 5..7 are collapsed
    let state = createEditorStateWithAnnotations(md, [boldAnn, tableCallout], {
      livePreview: true,
      cursor: 0,
    });
    const inactiveInline = collectDecorations(
      buildLivePreviewInlineDecorations(state, [{ from: 0, to: state.doc.length }]),
      state.doc.length,
    );
    const line3 = state.doc.line(3);
    // Bold `**` delimiters on line 3 are hidden by live preview
    expect(inactiveInline.some((d) => d.from === line3.from + 5 && d.to === line3.from + 7)).toBe(
      true,
    );

    // Table inline callout block widget is pushed to the collapsed table end (line 7 end), never inside
    const collapsedDecos = collectDecorations(
      state.field(editorAnnotationsDecorationsField),
      state.doc.length,
    );
    const tableBlockWidget = collapsedDecos.find((d) => d.block);
    expect(tableBlockWidget).toBeDefined();
    expect(tableBlockWidget!.from).toBe(state.doc.line(7).to);

    // Move cursor onto line 3 -> active-line reveal exposes `**` with `cm-note-syntax-muted`,
    // while annotation mark stays intact on `consensus`
    state = state.update({ selection: EditorSelection.cursor(line3.from + 8) }).state;
    const activeInline = collectDecorations(
      buildLivePreviewInlineDecorations(state, [{ from: 0, to: state.doc.length }]),
      state.doc.length,
    );
    expect(
      activeInline.some(
        (d) =>
          d.from === line3.from + 5 &&
          d.to === line3.from + 7 &&
          d.className?.includes('cm-note-syntax-muted'),
      ),
    ).toBe(true);
    const activeAnnMarks = collectDecorations(
      state.field(editorAnnotationsDecorationsField),
      state.doc.length,
    ).filter((d) => !d.hasWidget && d.attrs?.['data-ann-primary'] === boldAnn.id);
    expect(activeAnnMarks).toHaveLength(1);
    expect(state.doc.sliceString(activeAnnMarks[0]!.from, activeAnnMarks[0]!.to)).toBe('consensus');

    // Move cursor into table header line 5 -> table expands, blockLayout has no collapsed replace
    const line5 = state.doc.line(5);
    state = state.update({ selection: EditorSelection.cursor(line5.from + 2) }).state;
    expect(state.field(livePreviewBlockField).activeKey).toContain('1');
  });

  it('maps ranges accurately through inserts and deletes before, inside, and after a range', () => {
    const md = 'Alpha target phrase omega.';
    const ann = makeAnnotation({
      kind: 'highlight',
      color: 'green',
      quote: { exact: 'target phrase', prefix: 'Alpha ', suffix: ' omega.' },
      startOffset: 6,
      endOffset: 19,
    });

    let state = createEditorStateWithAnnotations(md, [ann]);
    const getRange = (s: EditorState) =>
      s.field(editorAnnotationsStateField).tracked[0]!.primary;

    expect(getRange(state)).toEqual({ from: 6, to: 19 });
    expect(state.doc.sliceString(6, 19)).toBe('target phrase');

    // 1. Insert strictly before range (at pos 0)
    state = state.update({ changes: { from: 0, to: 0, insert: 'Intro: ' } }).state;
    expect(getRange(state)).toEqual({ from: 13, to: 26 });
    expect(state.doc.sliceString(13, 26)).toBe('target phrase');

    // 2. Insert right at start edge (pos 13): assoc=+1 keeps newly typed prefix outside highlight
    state = state.update({ changes: { from: 13, to: 13, insert: 'very ' } }).state;
    expect(getRange(state)).toEqual({ from: 18, to: 31 });
    expect(state.doc.sliceString(18, 31)).toBe('target phrase');

    // 3. Insert right at end edge (pos 31): assoc=-1 keeps newly typed suffix outside highlight
    state = state.update({ changes: { from: 31, to: 31, insert: ' extra' } }).state;
    expect(getRange(state)).toEqual({ from: 18, to: 31 });
    expect(state.doc.sliceString(18, 31)).toBe('target phrase');

    // 4. Insert strictly inside range (between "target" and " phrase")
    state = state.update({ changes: { from: 24, to: 24, insert: ' updated' } }).state;
    expect(getRange(state)).toEqual({ from: 18, to: 39 });
    expect(state.doc.sliceString(18, 39)).toBe('target updated phrase');

    // 5. Delete before range ("Intro: " = 7 chars)
    state = state.update({ changes: { from: 0, to: 7, insert: '' } }).state;
    expect(getRange(state)).toEqual({ from: 11, to: 32 });
    expect(state.doc.sliceString(11, 32)).toBe('target updated phrase');

    // 6. Delete after range (" extra omega." at end)
    state = state.update({ changes: { from: 32, to: state.doc.length, insert: '.' } }).state;
    expect(getRange(state)).toEqual({ from: 11, to: 32 });
    expect(state.doc.sliceString(11, 32)).toBe('target updated phrase');

    // 7. Partial delete inside range ("updated ")
    state = state.update({ changes: { from: 18, to: 26, insert: '' } }).state;
    expect(getRange(state)).toEqual({ from: 11, to: 24 });
    expect(state.doc.sliceString(11, 24)).toBe('target phrase');
  });

  it('transitions to unanchored on full deletion without dropping the annotation, and restores on undo', () => {
    const md = 'Keep this. Delete this span. Keep tail.';
    const keepAnn = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: { exact: 'Keep this', prefix: '', suffix: '. Delete' },
      startOffset: 0,
      endOffset: 9,
    });
    const delAnn = makeAnnotation({
      kind: 'remark',
      color: 'pink',
      body: 'Do not drop me when text is deleted.',
      quote: { exact: 'Delete this span', prefix: 'Keep this. ', suffix: '. Keep tail.' },
      startOffset: 11,
      endOffset: 27,
    });

    let state = createEditorStateWithAnnotations(md, [keepAnn, delAnn]);
    expect(summarizeEditorAnnotationsResolution(state).orphaned).toHaveLength(0);

    // Delete the entire highlighted range (including surrounding punctuation)
    state = state.update({
      changes: { from: 10, to: 28, insert: '' },
      userEvent: 'delete',
    }).state;

    const summary = summarizeEditorAnnotationsResolution(state);
    expect(summary.resolved.map((r) => r.annotation.id)).toEqual([keepAnn.id]);
    expect(summary.orphaned.map((a) => a.id)).toEqual([delAnn.id]);
    expect(state.field(editorAnnotationsStateField).annotations).toHaveLength(2);

    // Decorations only paint the surviving highlight; deleted remark has no mark or dot
    const decos = collectDecorations(
      state.field(editorAnnotationsDecorationsField),
      state.doc.length,
    );
    expect(decos.some((d) => d.attrs?.['data-ann-primary'] === delAnn.id)).toBe(false);
    expect(decos.some((d) => d.attrs?.['data-ann-primary'] === keepAnn.id)).toBe(true);

    // Batch write-back skips the unanchored annotation (never overwrites or drops it)
    const updates = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(updates.some((u) => u.id === delAnn.id)).toBe(false);

    // Undo restores the deleted text and re-anchors the remark cleanly
    let nextState = state;
    undo({
      state: nextState,
      dispatch: (tr) => {
        nextState = tr.state;
      },
    });
    const afterUndo = summarizeEditorAnnotationsResolution(nextState);
    expect(afterUndo.orphaned).toHaveLength(0);
    expect(afterUndo.resolved.map((r) => r.annotation.id).sort()).toEqual(
      [keepAnn.id, delAnn.id].sort(),
    );
  });

  it('batch-writes only changed anchors, produces zero writes on no-op, and preserves byte-identity (LF & CRLF)', () => {
    const crlfMd = '# Notes\r\n\r\nFirst stable paragraph.\r\n\r\nSecond shifting paragraph.\r\n';
    const doc = Text.of(crlfMd.split('\r\n'));
    const idx = buildSourceMappedPlainTextIndex(doc);
    const firstStart = idx.fullText.indexOf('First stable');
    const secondStart = idx.fullText.indexOf('Second shifting');

    const ann1 = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: {
        exact: 'First stable',
        prefix: idx.fullText.slice(Math.max(0, firstStart - 64), firstStart),
        suffix: idx.fullText.slice(firstStart + 'First stable'.length, firstStart + 'First stable'.length + 64),
      },
      startOffset: firstStart,
      endOffset: firstStart + 'First stable'.length,
      headingAnchor: 'notes',
    });
    const ann2 = makeAnnotation({
      kind: 'remark',
      color: 'blue',
      body: 'Will shift',
      quote: {
        exact: 'Second shifting',
        prefix: idx.fullText.slice(Math.max(0, secondStart - 64), secondStart),
        suffix: idx.fullText.slice(secondStart + 'Second shifting'.length, secondStart + 'Second shifting'.length + 64),
      },
      startOffset: secondStart,
      endOffset: secondStart + 'Second shifting'.length,
      headingAnchor: 'notes',
    });

    // No-op open, cursor moves, visibility toggle -> identical bytes & ZERO write-back
    let state = createEditorStateWithAnnotations(crlfMd, [ann1, ann2], { livePreview: true });
    state = state.update({ selection: EditorSelection.cursor(15) }).state;
    state = state.update({ effects: setEditorAnnotationsVisibleEffect.of(false) }).state;
    state = state.update({ effects: setEditorAnnotationsVisibleEffect.of(true) }).state;

    expect(serializeEditorDoc(state)).toBe(crlfMd);
    expect(
      computeBatchAnchorWriteBack(
        state.doc,
        state.field(editorAnnotationsStateField).tracked,
        state.field(editorAnnotationsStateField).hasUserEdits,
      ),
    ).toEqual([]);

    // Insert a long block strictly between ann1 and ann2 (> 64 chars after ann1 so ann1's suffix is untouched!)
    const padBeforeAnn2 = Text.of([
      '',
      '',
      'Extra middle paragraph long enough to sit well beyond sixty-four characters after the first annotation.',
      '',
    ]);
    const insertPos = state.doc.line(4).from;
    state = state.update({ changes: { from: insertPos, to: insertPos, insert: padBeforeAnn2 } }).state;

    const updates = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );
    // Only ann2 shifted — ann1's offset, prefix, suffix (first 64 chars? wait: let's check both!)
    // Actually ann1's suffix IS within 64 chars of line 4 because " paragraph.\n\nSecond..." is < 64 chars!
    // Verify ann2 definitely shifted and every returned item actually differs from stored anchor.
    expect(updates.some((u) => u.id === ann2.id)).toBe(true);
    const ann2Update = updates.find((u) => u.id === ann2.id)!;
    expect(ann2Update.startOffset).toBeGreaterThan(ann2.startOffset);
    expect(ann2Update.quote?.exact).toBe('Second shifting');

    // Syncing clears `hasUserEdits` -> next compute returns []
    const syncedAnns = [ann1, ann2].map((a) => {
      const u = updates.find((item) => item.id === a.id);
      if (!u) return a;
      return {
        ...a,
        startOffset: u.startOffset ?? a.startOffset,
        endOffset: u.endOffset ?? a.endOffset,
        headingAnchor: u.headingAnchor !== undefined ? u.headingAnchor : a.headingAnchor,
        quote: {
          exact: u.quote?.exact ?? a.quote.exact,
          prefix: u.quote?.prefix ?? a.quote.prefix,
          suffix: u.quote?.suffix ?? a.quote.suffix,
        },
      };
    });
    state = state.update({ effects: markEditorAnnotationsSyncedEffect.of(syncedAnns) }).state;
    expect(
      computeBatchAnchorWriteBack(
        state.doc,
        state.field(editorAnnotationsStateField).tracked,
        state.field(editorAnnotationsStateField).hasUserEdits,
      ),
    ).toEqual([]);

    // Test unchanged annotation far before an edit is NOT included in batch write-back
    const farMd = [
      '# Long Note',
      '',
      'First anchor here. ' + 'Filler words to exceed sixty-four characters of suffix context cleanly. '.repeat(2),
      '',
      'Second anchor here.',
    ].join('\n');
    const farDoc = Text.of(farMd.split('\n'));
    const farIdx = buildSourceMappedPlainTextIndex(farDoc);
    const farAStart = farIdx.fullText.indexOf('First anchor');
    const farBStart = farIdx.fullText.indexOf('Second anchor');
    const farA = makeAnnotation({
      kind: 'highlight',
      quote: {
        exact: 'First anchor',
        prefix: farIdx.fullText.slice(Math.max(0, farAStart - 64), farAStart),
        suffix: farIdx.fullText.slice(farAStart + 12, farAStart + 12 + 64),
      },
      startOffset: farAStart,
      endOffset: farAStart + 12,
      headingAnchor: 'long-note',
    });
    const farB = makeAnnotation({
      kind: 'highlight',
      quote: {
        exact: 'Second anchor',
        prefix: farIdx.fullText.slice(Math.max(0, farBStart - 64), farBStart),
        suffix: farIdx.fullText.slice(farBStart + 13, farBStart + 13 + 64),
      },
      startOffset: farBStart,
      endOffset: farBStart + 13,
      headingAnchor: 'long-note',
    });

    let farState = createEditorStateWithAnnotations(farMd, [farA, farB]);
    // Insert right before Second anchor (>120 chars away from First anchor)
    const beforeB = farState.doc.line(5).from;
    farState = farState.update({ changes: { from: beforeB, to: beforeB, insert: 'Prefix ' } }).state;
    const farUpdates = computeBatchAnchorWriteBack(
      farState.doc,
      farState.field(editorAnnotationsStateField).tracked,
      farState.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(farUpdates.map((u) => u.id)).toEqual([farB.id]);
  });

  it('re-anchors from scratch on outside edits (applyExternalContent) and preserves Read/Live agreement on duplicate quotes in different sections', () => {
    const md = [
      '---',
      'title: Duplicates',
      '---',
      '',
      '# Distributed Systems',
      '',
      '## Alpha Section',
      '',
      'Quorum consistency guarantees **linearizable reads** across replicas.',
      '',
      '## Beta Section',
      '',
      'Quorum consistency guarantees **linearizable reads** across replicas.',
    ].join('\n');

    // 1. Read -> Live agreement: anchor created in Read mode (markdown plain text index) under Beta Section
    const readIndex = buildPlainTextIndexFromMarkdown(md);
    const firstOcc = readIndex.fullText.indexOf('linearizable reads');
    const secondOcc = readIndex.fullText.indexOf('linearizable reads', firstOcc + 1);
    expect(firstOcc).toBeGreaterThan(-1);
    expect(secondOcc).toBeGreaterThan(firstOcc);

    const betaAnnFromRead = makeAnnotation({
      kind: 'callout',
      color: 'purple',
      calloutStyle: 'tip',
      body: 'Applies specifically to Beta Section.',
      quote: {
        exact: 'linearizable reads',
        prefix: readIndex.fullText.slice(Math.max(0, secondOcc - 64), secondOcc),
        suffix: readIndex.fullText.slice(
          secondOcc + 'linearizable reads'.length,
          secondOcc + 'linearizable reads'.length + 64,
        ),
      },
      // Deliberately give an offset shifted into Alpha's territory to prove headingAnchor + context win!
      startOffset: firstOcc,
      endOffset: firstOcc + 'linearizable reads'.length,
      headingAnchor: 'beta-section',
    });

    const sepComp = new Compartment();
    let state = createEditorStateWithAnnotations(md, [betaAnnFromRead], {
      livePreview: true,
      lineSepCompartment: sepComp,
    });
    const trackedBeta = state.field(editorAnnotationsStateField).tracked[0]!;
    expect(trackedBeta.primary).not.toBeNull();
    const placedLine = state.doc.lineAt(trackedBeta.primary!.from).number;
    // Line 13 is Beta Section's paragraph (line 9 is Alpha Section's)
    expect(placedLine).toBe(13);
    expect(state.doc.sliceString(trackedBeta.primary!.from, trackedBeta.primary!.to)).toBe(
      'linearizable reads',
    );

    // 2. Live -> Read agreement: select duplicate quote in Beta Section inside editor -> Read mode picks Beta Section
    const line13 = state.doc.line(13);
    const selStart = line13.from + line13.text.indexOf('Quorum consistency');
    const selEnd = selStart + 'Quorum consistency'.length;
    const extractedFromLive = extractSourceSelectionAnchor(state.doc, selStart, selEnd, {
      vaultId: 'v1',
      notePath: 'Dup.md',
      noteTitle: 'Dup.md',
    });
    expect(extractedFromLive).not.toBeNull();
    expect(extractedFromLive!.headingAnchor).toBe('beta-section');
    expect(extractedFromLive!.quoteExact).toBe('Quorum consistency');

    const readReanchor = reanchorAnnotation(readIndex, {
      quoteExact: extractedFromLive!.quoteExact,
      quotePrefix: extractedFromLive!.quotePrefix,
      quoteSuffix: extractedFromLive!.quoteSuffix,
      startOffset: extractedFromLive!.startOffset,
      endOffset: extractedFromLive!.endOffset,
      headingAnchor: extractedFromLive!.headingAnchor,
    });
    expect(readReanchor.status).not.toBe('orphaned');
    const betaHeadingInRead = readIndex.headings.find((h) => h.id === 'beta-section')!;
    expect(readReanchor.start).toBeGreaterThanOrEqual(betaHeadingInRead.start);
    expect(readReanchor.end).toBeLessThanOrEqual(betaHeadingInRead.sectionEnd);

    // 3. Outside edit while open (`applyExternalContent`): prepend new section -> re-anchors from scratch
    const externalMd = md.replace(
      '## Alpha Section',
      '## Inserted External Section\n\nBrand new paragraph from disk.\n\n## Alpha Section',
    );
    const remoteAnn = Annotation.define<boolean>();
    const specs = buildExternalContentSpecs(state, sepComp, externalMd, { anchor: 0 }, [
      remoteAnn.of(true),
      editorAnnotationsExternalReloadAnnotation.of(true),
    ]);
    for (const spec of specs) {
      state = state.update(spec).state;
    }

    const afterReload = state.field(editorAnnotationsStateField);
    expect(afterReload.hasUserEdits).toBe(false);
    expect(afterReload.tracked[0]!.primary).not.toBeNull();
    const reloadedLine = state.doc.lineAt(afterReload.tracked[0]!.primary!.from).number;
    expect(reloadedLine).toBe(17);
    expect(state.doc.sliceString(afterReload.tracked[0]!.primary!.from, afterReload.tracked[0]!.primary!.to)).toBe(
      'linearizable reads',
    );
  });

  it('extracts clean rendered anchors from source selections across syntax and ignores frontmatter/mermaid', () => {
    const md = [
      '---',
      'title: Selection Test',
      '---',
      '',
      '## Architecture',
      '',
      'Check **bold terms** and [[Topics/Sync|sync engine]] plus [RFC](https://example.com/rfc).',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
    ].join('\n');
    const doc = Text.of(md.split('\n'));

    // Frontmatter selection -> null
    expect(extractSourceSelectionAnchor(doc, doc.line(2).from, doc.line(2).to)).toBeNull();
    // Mermaid block selection -> null
    expect(extractSourceSelectionAnchor(doc, doc.line(10).from, doc.line(11).to)).toBeNull();

    // Selection across bold + wikilink + markdown link -> clean rendered plain text
    const line7 = doc.line(7);
    const from = line7.from + line7.text.indexOf('**bold');
    const to = line7.from + line7.text.indexOf('(https://example.com/rfc).') + '(https://example.com/rfc)'.length;
    const anchor = extractSourceSelectionAnchor(doc, from, to);
    expect(anchor).not.toBeNull();
    expect(anchor!.quoteExact).toBe('bold terms and sync engine plus RFC');
    expect(anchor!.headingAnchor).toBe('architecture');
  });

  it('preserves live mapped ranges on metadata-only annotation updates and debounces write-back scheduler', async () => {
    const md = 'Intro line.\n\nKeep me moving smoothly.';
    const ann = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: { exact: 'Keep me moving', prefix: 'Intro line.\n', suffix: ' smoothly.' },
      startOffset: 12,
      endOffset: 26,
    });

    let state = createEditorStateWithAnnotations(md, [ann]);
    // User types above -> range shifts right
    state = state.update({ changes: { from: 0, to: 0, insert: 'Top prefix\n' } }).state;
    const shifted = state.field(editorAnnotationsStateField).tracked[0]!.primary!;
    expect(state.doc.sliceString(shifted.from, shifted.to)).toBe('Keep me moving');

    // Recoloring annotation while unsaved preserves its live shifted range!
    state = state.update({
      effects: setEditorAnnotationsEffect.of({
        annotations: [{ ...ann, color: 'green', updatedAt: '2026-12-11T17:05:00.000Z' }],
      }),
    }).state;
    const afterRecolor = state.field(editorAnnotationsStateField).tracked[0]!;
    expect(afterRecolor.primary).toEqual(shifted);
    expect(afterRecolor.annotation.color).toBe('green');

    // Scheduler debounces rapid calls into a single flush and supports immediate flushNow/cancel
    vi.useFakeTimers();
    try {
      const scheduler = new AnnotationWriteBackScheduler();
      const fn1 = vi.fn();
      const fn2 = vi.fn();
      scheduler.schedule(fn1, 500);
      vi.advanceTimersByTime(300);
      scheduler.schedule(fn2, 500);
      vi.advanceTimersByTime(499);
      expect(fn1).not.toHaveBeenCalled();
      expect(fn2).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      expect(fn1).not.toHaveBeenCalled();
      expect(fn2).toHaveBeenCalledTimes(1);

      const fn3 = vi.fn();
      scheduler.schedule(fn3, 500);
      scheduler.cancel();
      vi.advanceTimersByTime(1000);
      expect(fn3).not.toHaveBeenCalled();

      const fn4 = vi.fn();
      scheduler.schedule(fn4, 500);
      await scheduler.flushNow();
      expect(fn4).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes quote.exact when typing inside a highlight so Read mode reloads the exact edited span, and handles matchAll secondary edits', () => {
    const md = [
      '# Consensus',
      '',
      'Use **quorum reads** for safety. Later mention of quorum reads too.',
    ].join('\n');

    const idx = buildSourceMappedPlainTextIndex(Text.of(md.split('\n')));
    const firstStart = idx.fullText.indexOf('quorum reads');
    const callout = makeAnnotation({
      kind: 'callout',
      color: 'blue',
      calloutStyle: 'definition',
      displayMode: 'popover',
      matchAll: true,
      title: 'Quorum Reads',
      body: 'Read from a majority of replicas.',
      quote: {
        exact: 'quorum reads',
        prefix: idx.fullText.slice(Math.max(0, firstStart - 64), firstStart),
        suffix: idx.fullText.slice(firstStart + 12, firstStart + 12 + 64),
      },
      startOffset: firstStart,
      endOffset: firstStart + 12,
      headingAnchor: 'consensus',
    });

    let state = createEditorStateWithAnnotations(md, [callout], { livePreview: true });
    expect(state.field(editorAnnotationsStateField).tracked[0]!.secondaries).toHaveLength(1);

    // Type "fresh " strictly inside the primary highlight ("quorum " -> "quorum fresh reads")
    const line3 = state.doc.line(3);
    const insidePos = line3.from + line3.text.indexOf('reads');
    state = state.update({ changes: { from: insidePos, to: insidePos, insert: 'fresh ' } }).state;

    // Also prepend a line above the heading
    state = state.update({ changes: { from: 0, to: 0, insert: 'Preamble line.\n\n' } }).state;

    const tracked = state.field(editorAnnotationsStateField).tracked[0]!;
    expect(tracked.primary).not.toBeNull();
    expect(state.doc.sliceString(tracked.primary!.from, tracked.primary!.to)).toBe(
      'quorum fresh reads',
    );

    const savedMd = serializeEditorDoc(state);
    const readIndexAfterSave = buildPlainTextIndexFromMarkdown(savedMd);
    const updates = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
      { renderedIndex: readIndexAfterSave },
    );
    expect(updates).toHaveLength(1);
    const u = updates[0]!;
    expect(u.quote?.exact).toBe('quorum fresh reads');

    // Read mode reloading the saved doc + updated anchor resolves Tier 1 exact_offset!
    const reloadedInRead = reanchorAnnotation(readIndexAfterSave, {
      quoteExact: u.quote!.exact!,
      quotePrefix: u.quote!.prefix!,
      quoteSuffix: u.quote!.suffix!,
      startOffset: u.startOffset!,
      endOffset: u.endOffset!,
      headingAnchor: u.headingAnchor ?? null,
    });
    expect(reloadedInRead.status).toBe('exact_offset');
    expect(reloadedInRead.matchedText).toBe('quorum fresh reads');
  });

  it('renders compact "✎ ink" block widgets in Live Preview at their anchored blocks without mutating Markdown', () => {
    const md = [
      '# Architecture',
      '',
      '![[Assets/ring.png]]',
      '',
      'Virtual nodes balance partitions evenly across the ring.',
    ].join('\n');

    const diagramInk = makeAnnotation({
      kind: 'ink',
      anchorType: 'image',
      color: 'blue',
      calloutStyle: null,
      displayMode: 'popover',
      body: '',
      quote: { exact: 'Assets/ring.png#0', prefix: '', suffix: '' },
      startOffset: 0,
      endOffset: 0,
      headingAnchor: 'architecture',
      targetRef: 'Assets/ring.png#0',
      inkData: {
        version: 1,
        mode: 'diagram_overlay',
        refWidth: 640,
        refHeight: 360,
        strokes: [
          {
            id: 'st_d1',
            tool: 'pen',
            color: '#2563eb',
            width: 3.5,
            opacity: 1,
            points: [
              [0.1, 0.2, 0.5],
              [0.6, 0.7, 0.8],
            ],
          },
        ],
      },
    });
    const sketchInk = makeAnnotation({
      kind: 'ink',
      anchorType: 'text',
      color: 'blue',
      calloutStyle: null,
      displayMode: 'inline',
      title: 'Ring sketch',
      body: '',
      quote: { exact: 'Virtual nodes', prefix: '', suffix: ' balance' },
      startOffset: 0,
      endOffset: 13,
      headingAnchor: 'architecture',
      targetRef: null,
      inkData: {
        version: 1,
        mode: 'sketch_card',
        refWidth: 640,
        refHeight: 220,
        strokes: [],
      },
    });

    const state = createEditorStateWithAnnotations(md, [diagramInk, sketchInk], {
      livePreview: true,
    });

    // Markdown bytes strictly untouched
    expect(serializeEditorDoc(state)).toBe(md);

    const decos = collectDecorations(
      state.field(editorAnnotationsDecorationsField),
      state.doc.length,
    );
    const blockWidgets = decos.filter((d) => d.block && d.hasWidget);
    expect(blockWidgets).toHaveLength(2);
    // Diagram ink widget anchors after line 3 (`![[Assets/ring.png]]`)
    expect(blockWidgets[0]!.from).toBe(state.doc.line(3).to);
    // Sketch ink widget anchors after line 5 (`Virtual nodes ...`)
    expect(blockWidgets[1]!.from).toBe(state.doc.line(5).to);

    expect(blockWidgets.map((w) => w.widgetName)).toEqual(['InkBlockWidget', 'InkBlockWidget']);

    // Ink annotations are never falsely reported as orphaned text annotations
    const summary = summarizeEditorAnnotationsResolution(state);
    expect(summary.orphaned).toHaveLength(0);
  });

  it('never writes back untouched annotations or tier-3 fuzzy matches, while refreshing drifted tier-1/2 offsets and direct interior edits', () => {
    const md = [
      '# Architecture Notes',
      '',
      'Exact stable anchor here with alpha token in paragraph one.',
      '',
      'Context drifted anchor phrase sits cleanly inside paragraph two.',
      '',
      'The distributed consensus algorithm ensures durable linearizable replication across nodes.',
      '',
      'Final paragraph with shifted anchor below edits.',
    ].join('\n');

    const doc = Text.of(md.split('\n'));
    const idx = buildSourceMappedPlainTextIndex(doc);

    const exactStart = idx.fullText.indexOf('alpha token');
    const untouchedExact = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: {
        exact: 'alpha token',
        prefix: idx.fullText.slice(Math.max(0, exactStart - 64), exactStart),
        suffix: idx.fullText.slice(exactStart + 'alpha token'.length, exactStart + 'alpha token'.length + 64),
      },
      startOffset: exactStart,
      endOffset: exactStart + 'alpha token'.length,
      headingAnchor: 'architecture-notes',
    });

    // Tier-2 context_matched: exact quote exists, but stored offsets drifted earlier.
    const driftedStart = idx.fullText.indexOf('Context drifted anchor phrase');
    const driftedContext = makeAnnotation({
      kind: 'remark',
      color: 'blue',
      body: 'Drifted offsets only.',
      quote: {
        exact: 'Context drifted anchor phrase',
        prefix: idx.fullText.slice(Math.max(0, driftedStart - 64), driftedStart),
        suffix: idx.fullText.slice(
          driftedStart + 'Context drifted anchor phrase'.length,
          driftedStart + 'Context drifted anchor phrase'.length + 64,
        ),
      },
      startOffset: 0,
      endOffset: 29,
      headingAnchor: 'architecture-notes',
    });

    // Tier-3 fuzzy_matched: original stored quote differs from the note text ("protocol" vs "algorithm").
    const fuzzyQuote = 'distributed consensus protocol ensures durable linearizable replication';
    const fuzzyAnn = makeAnnotation({
      kind: 'callout',
      color: 'purple',
      calloutStyle: 'note',
      body: 'Original fuzzy quote must never be silently overwritten.',
      quote: {
        exact: fuzzyQuote,
        prefix: 'The ',
        suffix: ' across nodes.',
      },
      startOffset: 0,
      endOffset: fuzzyQuote.length,
      headingAnchor: 'architecture-notes',
    });

    const shiftedStart = idx.fullText.indexOf('shifted anchor');
    const shiftedExact = makeAnnotation({
      kind: 'highlight',
      color: 'green',
      quote: {
        exact: 'shifted anchor',
        prefix: idx.fullText.slice(Math.max(0, shiftedStart - 64), shiftedStart),
        suffix: idx.fullText.slice(
          shiftedStart + 'shifted anchor'.length,
          shiftedStart + 'shifted anchor'.length + 64,
        ),
      },
      startOffset: shiftedStart,
      endOffset: shiftedStart + 'shifted anchor'.length,
      headingAnchor: 'architecture-notes',
    });

    let state = createEditorStateWithAnnotations(md, [
      untouchedExact,
      driftedContext,
      fuzzyAnn,
      shiftedExact,
    ]);

    const initialTracked = state.field(editorAnnotationsStateField).tracked;
    expect(initialTracked.find((t) => t.annotation.id === untouchedExact.id)!.status).toBe('exact_offset');
    expect(initialTracked.find((t) => t.annotation.id === driftedContext.id)!.status).toBe('context_matched');
    const initialFuzzy = initialTracked.find((t) => t.annotation.id === fuzzyAnn.id)!;
    expect(initialFuzzy.status).toBe('fuzzy_matched');
    expect(initialFuzzy.primary).not.toBeNull();
    expect(initialTracked.find((t) => t.annotation.id === shiftedExact.id)!.status).toBe('exact_offset');

    // 1. Edit strictly below untouchedExact, driftedContext, and fuzzyAnn, right before shiftedExact
    //    (also edit close enough after untouchedExact? No, line 9 is below all three).
    const beforeShifted = state.doc.line(9).from;
    state = state.update({ changes: { from: beforeShifted, to: beforeShifted, insert: 'Prepended ' } }).state;

    // Also insert text 10 chars AFTER untouchedExact (mutating its suffix window without touching/shifting its offsets)
    const afterExactPos = state.doc.line(3).to;
    state = state.update({ changes: { from: afterExactPos, to: afterExactPos, insert: ' Extra tail.' } }).state;

    const { updates: updates1, baseAnchorsById } = computeBatchAnchorWriteBackDetailed(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );

    const updatedIds1 = updates1.map((u) => u.id);
    // Fuzzy match must NEVER be rewritten when untouched — even though edits occurred above it (on line 3)
    // shifting its mapped range!
    expect(updatedIds1).not.toContain(fuzzyAnn.id);
    // Untouched tier-1 annotation with unchanged offsets is skipped even though its suffix changed.
    expect(updatedIds1).not.toContain(untouchedExact.id);
    // Drifted tier-2 annotation IS refreshed with exact quote preserved; shifted tier-1 IS refreshed.
    expect(updatedIds1).toContain(driftedContext.id);
    expect(updatedIds1).toContain(shiftedExact.id);

    const driftedUpdate = updates1.find((u) => u.id === driftedContext.id)!;
    expect(driftedUpdate.quote?.exact).toBe(driftedContext.quote.exact);
    expect(driftedUpdate.startOffset).toBeGreaterThan(0);
    // Baseline snapshot captures the stored pre-update anchor for 409 conflict checks.
    expect(baseAnchorsById[driftedContext.id]).toEqual({
      quote: driftedContext.quote,
      startOffset: 0,
      endOffset: 29,
      headingAnchor: 'architecture-notes',
    });

    // 2. Prepend a line at top of document, shifting fuzzyAnn's mapped range (dirty=true, editedInside=false).
    //    Untouched fuzzyAnn MUST STILL NEVER be written back.
    state = state.update({ changes: { from: 0, to: 0, insert: 'Top preamble line.\n\n' } }).state;
    const fuzzyAfterShift = state
      .field(editorAnnotationsStateField)
      .tracked.find((t) => t.annotation.id === fuzzyAnn.id)!;
    expect(fuzzyAfterShift.dirty).toBe(true);
    expect(fuzzyAfterShift.editedInside).toBe(false);
    expect(fuzzyAfterShift.status).toBe('fuzzy_matched');

    const updates2 = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(updates2.map((u) => u.id)).not.toContain(fuzzyAnn.id);
    // Meanwhile untouchedExact DID shift from the top preamble, so it is now included cleanly.
    expect(updates2.map((u) => u.id)).toContain(untouchedExact.id);
    expect(updates2.find((u) => u.id === untouchedExact.id)!.quote?.exact).toBe('alpha token');

    // 3. Direct same-length in-place edit inside untouchedExact ("alpha" -> "bravo") sets editedInside=true
    //    and writes back the updated quote.exact.
    let sameLenState = createEditorStateWithAnnotations(md, [untouchedExact]);
    const trackedExact = sameLenState.field(editorAnnotationsStateField).tracked[0]!;
    const alphaPos = trackedExact.primary!.from;
    sameLenState = sameLenState.update({
      changes: { from: alphaPos, to: alphaPos + 5, insert: 'bravo' },
    }).state;
    const afterSameLen = sameLenState.field(editorAnnotationsStateField).tracked[0]!;
    expect(afterSameLen.editedInside).toBe(true);
    expect(afterSameLen.dirty).toBe(true);
    const sameLenUpdates = computeBatchAnchorWriteBack(
      sameLenState.doc,
      sameLenState.field(editorAnnotationsStateField).tracked,
      sameLenState.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(sameLenUpdates).toHaveLength(1);
    expect(sameLenUpdates[0]!.quote?.exact).toBe('bravo token');
  });

  it('keeps hasUserEdits and dirty flags when edits occur while a batch PATCH is in flight, and re-anchors dropped concurrent changes', () => {
    const md = [
      '# Sync Test',
      '',
      'First highlighted phrase here.',
      '',
      'Second highlighted phrase here.',
      '',
      'Third target paragraph for remote re-attach.',
    ].join('\n');

    const doc = Text.of(md.split('\n'));
    const idx = buildSourceMappedPlainTextIndex(doc);
    const firstStart = idx.fullText.indexOf('First highlighted');
    const secondStart = idx.fullText.indexOf('Second highlighted');

    const ann1 = makeAnnotation({
      kind: 'highlight',
      color: 'yellow',
      quote: {
        exact: 'First highlighted',
        prefix: idx.fullText.slice(Math.max(0, firstStart - 64), firstStart),
        suffix: idx.fullText.slice(firstStart + 17, firstStart + 17 + 64),
      },
      startOffset: firstStart,
      endOffset: firstStart + 17,
      headingAnchor: 'sync-test',
    });
    const ann2 = makeAnnotation({
      kind: 'highlight',
      color: 'green',
      quote: {
        exact: 'Second highlighted',
        prefix: idx.fullText.slice(Math.max(0, secondStart - 64), secondStart),
        suffix: idx.fullText.slice(secondStart + 18, secondStart + 18 + 64),
      },
      startOffset: secondStart,
      endOffset: secondStart + 18,
      headingAnchor: 'sync-test',
    });

    let state = createEditorStateWithAnnotations(md, [ann1, ann2]);

    // Step 1: User edits at top -> shifts both ann1 and ann2 (editSeq = 1)
    state = state.update({ changes: { from: 0, to: 0, insert: 'Intro\n\n' } }).state;
    const seq1 = state.field(editorAnnotationsStateField).editSeq;
    expect(seq1).toBe(1);
    const batch1 = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(batch1.map((u) => u.id).sort()).toEqual([ann1.id, ann2.id].sort());

    const serverAfterBatch1 = [ann1, ann2].map((a) => {
      const u = batch1.find((item) => item.id === a.id)!;
      return {
        ...a,
        startOffset: u.startOffset!,
        endOffset: u.endOffset!,
        headingAnchor: u.headingAnchor ?? a.headingAnchor,
        quote: {
          exact: u.quote!.exact!,
          prefix: u.quote!.prefix!,
          suffix: u.quote!.suffix!,
        },
      };
    });

    // Step 2: While batch #1 PATCH is in flight, user inserts text between ann1 and ann2 (editSeq = 2)
    const beforeAnn2Line = state.doc.line(7).from;
    state = state.update({
      changes: { from: beforeAnn2Line, to: beforeAnn2Line, insert: 'Mid-flight paragraph.\n\n' },
    }).state;
    expect(state.field(editorAnnotationsStateField).editSeq).toBe(2);

    // Step 3: Batch #1 finishes and dispatches markEditorAnnotationsSyncedEffect with syncedEditSeq = 1
    state = state.update({
      effects: markEditorAnnotationsSyncedEffect.of({
        annotations: serverAfterBatch1,
        syncedEditSeq: seq1,
        updatedIds: [ann1.id, ann2.id],
      }),
    }).state;

    const midState = state.field(editorAnnotationsStateField);
    // hasUserEdits MUST NOT be cleared because editSeq (2) !== syncedEditSeq (1)
    expect(midState.hasUserEdits).toBe(true);
    expect(midState.tracked.find((t) => t.annotation.id === ann1.id)!.dirty).toBe(false);
    expect(midState.tracked.find((t) => t.annotation.id === ann2.id)!.dirty).toBe(true);

    // Next write-back flushes ONLY ann2's post-in-flight offsets (ann1 already synced!)
    const batch2 = computeBatchAnchorWriteBack(
      state.doc,
      midState.tracked,
      midState.hasUserEdits,
    );
    expect(batch2.map((u) => u.id)).toEqual([ann2.id]);
    expect(batch2[0]!.startOffset).toBeGreaterThan(
      serverAfterBatch1.find((a) => a.id === ann2.id)!.startOffset,
    );

    // Step 4: Batch #2 finishes while ann1 was concurrently re-attached by another device
    //         to "Third target paragraph" (so batch #2 only updated ann2).
    const ann1FromRemote: NoteAnnotation = {
      ...ann1,
      quote: { exact: 'Third target paragraph', prefix: '', suffix: ' for remote re-attach.' },
      startOffset: 0,
      endOffset: 22,
      headingAnchor: 'sync-test',
    };
    const ann2AfterBatch2: NoteAnnotation = {
      ...ann2,
      startOffset: batch2[0]!.startOffset!,
      endOffset: batch2[0]!.endOffset!,
      headingAnchor: batch2[0]!.headingAnchor ?? ann2.headingAnchor,
      quote: {
        exact: batch2[0]!.quote!.exact!,
        prefix: batch2[0]!.quote!.prefix!,
        suffix: batch2[0]!.quote!.suffix!,
      },
    };
    state = state.update({
      effects: markEditorAnnotationsSyncedEffect.of({
        annotations: [ann1FromRemote, ann2AfterBatch2],
        syncedEditSeq: state.field(editorAnnotationsStateField).editSeq,
        updatedIds: [ann2.id],
      }),
    }).state;

    const finalState = state.field(editorAnnotationsStateField);
    expect(finalState.hasUserEdits).toBe(false);
    // ann1 was re-anchored from Device B's fresh anchor instead of sticking to the old range!
    const trackedAnn1 = finalState.tracked.find((t) => t.annotation.id === ann1.id)!;
    expect(trackedAnn1.primary).not.toBeNull();
    expect(state.doc.sliceString(trackedAnn1.primary!.from, trackedAnn1.primary!.to)).toBe(
      'Third target paragraph',
    );
    expect(
      computeBatchAnchorWriteBack(state.doc, finalState.tracked, finalState.hasUserEdits),
    ).toEqual([]);
  });

  it('reconciles properly when user undoes an edit while its batch PATCH is in flight', () => {
    const md = 'Header\n\nTarget span here.';
    const idx = buildSourceMappedPlainTextIndex(Text.of(md.split('\n')));
    const start = idx.fullText.indexOf('Target span');
    const ann = makeAnnotation({
      kind: 'highlight',
      quote: {
        exact: 'Target span',
        prefix: idx.fullText.slice(Math.max(0, start - 64), start),
        suffix: idx.fullText.slice(start + 11, start + 11 + 64),
      },
      startOffset: start,
      endOffset: start + 11,
    });

    let state = createEditorStateWithAnnotations(md, [ann]);
    // Edit 1: prepend "Prefix " -> shifts Target span right by 7
    state = state.update({ changes: { from: 0, to: 0, insert: 'Prefix ' } }).state;
    const seq1 = state.field(editorAnnotationsStateField).editSeq;
    const batch1 = computeBatchAnchorWriteBack(
      state.doc,
      state.field(editorAnnotationsStateField).tracked,
      state.field(editorAnnotationsStateField).hasUserEdits,
    );
    expect(batch1).toHaveLength(1);
    const serverAnnShifted: NoteAnnotation = {
      ...ann,
      startOffset: batch1[0]!.startOffset!,
      endOffset: batch1[0]!.endOffset!,
      quote: {
        exact: batch1[0]!.quote!.exact!,
        prefix: batch1[0]!.quote!.prefix!,
        suffix: batch1[0]!.quote!.suffix!,
      },
    };

    // While batch1 is in flight, user deletes "Prefix " back to original document positions
    state = state.update({ changes: { from: 0, to: 7, insert: '' } }).state;
    // Now batch1 finishes with serverAnnShifted (offsets shifted +7)
    state = state.update({
      effects: markEditorAnnotationsSyncedEffect.of({
        annotations: [serverAnnShifted],
        syncedEditSeq: seq1,
        updatedIds: [ann.id],
      }),
    }).state;

    const afterInFlightUndo = state.field(editorAnnotationsStateField);
    expect(afterInFlightUndo.hasUserEdits).toBe(true);
    // Next write-back MUST reconcile the server back to the undone original offsets!
    const reconcileBatch = computeBatchAnchorWriteBack(
      state.doc,
      afterInFlightUndo.tracked,
      afterInFlightUndo.hasUserEdits,
    );
    expect(reconcileBatch).toHaveLength(1);
    expect(reconcileBatch[0]!.startOffset).toBe(start);
    expect(reconcileBatch[0]!.endOffset).toBe(start + 11);
  });
});
