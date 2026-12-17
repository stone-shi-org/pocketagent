import { history, insertNewline, undo } from '@codemirror/commands';
import { CompletionContext } from '@codemirror/autocomplete';
import { Annotation, Compartment, EditorSelection, EditorState } from '@codemirror/state';
import type { DocFileEntry, VaultIndexNoteItem, VaultTagItem } from '@pocketagent/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  autocompleteDataField,
  tagCompletionSource,
  wikilinkCompletionSource,
  type NoteAutocompleteData,
} from './cm-autocomplete.js';
import {
  buildExternalContentSpecs,
  cmDocLength,
  detectLineSeparator,
  extractDocHeadings,
  findFencedCodeBlocks,
  findFrontmatterSpan,
  findGfmTables,
  findMathBlocks,
  serializeEditorDoc,
  shortestWikilinkTarget,
} from './cm-helpers.js';
import {
  buildLivePreviewBlockLayout,
  buildLivePreviewInlineDecorations,
  livePreviewBlockField,
  livePreviewContextField,
  livePreviewDecorationsExtension,
  scanBlockStructure,
  setLivePreviewContextEffect,
  type LivePreviewContext,
} from './cm-live-preview.js';
import {
  insertLinkCommand,
  toggleBoldCommand,
  toggleCheckboxCommand,
  toggleExistingCheckboxCommand,
  toggleItalicCommand,
  toggleStrikethroughCommand,
} from './cm-shortcuts.js';

const FIXTURE_ENTRIES: DocFileEntry[] = [
  {
    path: 'Welcome.md',
    name: 'Welcome.md',
    isDir: false,
    size: 512,
    mtimeMs: 1000,
    kind: 'text',
    extractStatus: 'extracted',
    extractError: null,
    extractedChars: 512,
    pages: null,
    totalPages: null,
    truncated: false,
  },
  {
    path: 'Topics/Architecture.md',
    name: 'Architecture.md',
    isDir: false,
    size: 400,
    mtimeMs: 1000,
    kind: 'text',
    extractStatus: 'extracted',
    extractError: null,
    extractedChars: 400,
    pages: null,
    totalPages: null,
    truncated: false,
  },
  {
    path: 'Topics/Summary.md',
    name: 'Summary.md',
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
  {
    path: 'Assets/diagram.png',
    name: 'diagram.png',
    isDir: false,
    size: 64,
    mtimeMs: 1000,
    kind: 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  },
];

const FIXTURE_INDEX_NOTES: VaultIndexNoteItem[] = [
  {
    path: 'Welcome.md',
    title: 'Welcome',
    aliases: ['Home'],
    tags: ['home'],
    isMarkdown: true,
    mtimeMs: 1000,
  },
  {
    path: 'Topics/Architecture.md',
    title: 'Architecture',
    aliases: ['System Design', 'Arch'],
    tags: ['design', 'project/alpha'],
    isMarkdown: true,
    mtimeMs: 1000,
  },
  {
    path: 'A/Index.md',
    title: 'Index',
    aliases: [],
    tags: [],
    isMarkdown: true,
    mtimeMs: 1000,
  },
  {
    path: 'B/Index.md',
    title: 'Index',
    aliases: [],
    tags: [],
    isMarkdown: true,
    mtimeMs: 1000,
  },
];

const FIXTURE_TAGS: VaultTagItem[] = [
  { tag: 'project/alpha', count: 3, directCount: 3, occurrenceCount: 5 },
  { tag: 'project', count: 4, directCount: 1, occurrenceCount: 6 },
  { tag: 'design', count: 2, directCount: 2, occurrenceCount: 2 },
];

function makeLiveContext(): LivePreviewContext {
  return {
    vaultId: 'v1',
    sourcePath: 'Welcome.md',
    entries: FIXTURE_ENTRIES,
    aliasesByPath: new Map([['Topics/Architecture.md', ['System Design', 'Arch']]]),
    embeddedNotes: new Map([['Topics/Summary.md', '## Highlights\n\nKey takeaway here.']]),
    resolveDownloadUrl: (relPath, inline) => `/api/doc-workspaces/v1/files/download?path=${encodeURIComponent(relPath)}${inline ? '&inline=1' : ''}`,
    onNavigateNote: () => undefined,
    onCreateNote: () => undefined,
    onSelectTag: () => undefined,
  };
}

function createLiveState(doc: string, anchor?: number): EditorState {
  const lineSep = detectLineSeparator(doc);
  const cmLen = doc.replace(/\r\n/g, '\n').length;
  const resolvedAnchor = anchor === undefined ? cmLen : Math.min(anchor, cmLen);
  return EditorState.create({
    doc,
    selection: { anchor: resolvedAnchor },
    extensions: [
      EditorState.lineSeparator.of(lineSep),
      history(),
      livePreviewContextField.init(() => makeLiveContext()),
      livePreviewBlockField,
    ],
  });
}

function collectDecorations(decoSet: ReturnType<typeof buildLivePreviewInlineDecorations>): Array<{
  from: number;
  to: number;
  spec: Record<string, unknown>;
}> {
  const out: Array<{ from: number; to: number; spec: Record<string, unknown> }> = [];
  const iter = decoSet.iter();
  while (iter.value) {
    out.push({ from: iter.from, to: iter.to, spec: iter.value.spec as Record<string, unknown> });
    iter.next();
  }
  return out;
}

describe('PA-194 CodeMirror 6 Live Preview — Byte Preservation', () => {
  const QUIRKY_LF_NOTE = [
    '---',
    '# comment preserved verbatim',
    'title:   "Odd Spacing"',
    'tags:',
    '  - project/alpha',
    '  - design',
    '---',
    '',
    '# Welcome Heading',
    '',
    'Paragraph with **bold**, *italic*, ~~strike~~, `inline()`, and **[[Architecture]]**.',
    '',
    '* star bullet with trailing spaces   ',
    '+ plus bullet',
    '- [ ] unchecked task',
    '- [x] checked task',
    '',
    '| Col A|Col B   |',
    '|---|:---:|',
    '| alpha |  [[Architecture|Arch Link]] |',
    '',
    '```ts',
    'const x = 42;',
    '```',
    '',
    '~~~sh',
    'echo "tilde fence"',
    '~~~',
    '',
    '![[diagram.png|320]]',
    '![[Summary]]',
    '',
    'Reference [link][ref1] stays untouched.',
    '',
    '[ref1]: https://example.com  "Title"',
  ].join('\n'); // Deliberately no trailing newline

  it('keeps LF markdown byte-identical on open, edit, and undo', () => {
    const beforeBytes = Buffer.from(QUIRKY_LF_NOTE, 'utf8');
    let state = createLiveState(QUIRKY_LF_NOTE);
    expect(Buffer.compare(Buffer.from(serializeEditorDoc(state), 'utf8'), beforeBytes)).toBe(0);

    // Edit the document, then revert via CodeMirror undo history.
    state = state.update({
      changes: { from: 0, insert: 'TEMP ' },
      userEvent: 'input',
    }).state;
    expect(serializeEditorDoc(state)).not.toBe(QUIRKY_LF_NOTE);

    const dispatch = (tr: ReturnType<EditorState['update']>): void => {
      state = tr.state;
    };
    expect(undo({ state, dispatch })).toBe(true);
    expect(Buffer.compare(Buffer.from(serializeEditorDoc(state), 'utf8'), beforeBytes)).toBe(0);
  });

  it('keeps CRLF + UTF-8 BOM markdown byte-identical on open, edit, and undo', () => {
    const crlfDoc =
      '\uFEFF---\r\ntitle: CRLF Note\r\n---\r\n\r\n# Heading\r\n\r\n* item one\r\n- [ ] task\r\n';
    expect(detectLineSeparator(crlfDoc)).toBe('\r\n');
    const beforeBytes = Buffer.from(crlfDoc, 'utf8');

    let state = createLiveState(crlfDoc);
    expect(Buffer.compare(Buffer.from(serializeEditorDoc(state), 'utf8'), beforeBytes)).toBe(0);

    state = state.update({
      changes: { from: state.doc.length, insert: 'extra line\r\n' },
      userEvent: 'input',
    }).state;
    const dispatch = (tr: ReturnType<EditorState['update']>): void => {
      state = tr.state;
    };
    expect(undo({ state, dispatch })).toBe(true);
    expect(Buffer.compare(Buffer.from(serializeEditorDoc(state), 'utf8'), beforeBytes)).toBe(0);
  });

  it('reloads across LF <-> CRLF line-ending flips without stray CR or collapsed lines', () => {
    const lineSepCompartment = new Compartment();
    const remoteAnnotation = Annotation.define<boolean>();
    const lfDoc = '# Title\nline 1\nline 2\n';
    const crlfDoc = '# Title\r\nline 1\r\nline 2\r\n';

    const applyReload = (
      current: EditorState,
      nextContent: string,
      anchor: number,
    ): { state: EditorState; txCount: number } => {
      const specs = buildExternalContentSpecs(
        current,
        lineSepCompartment,
        nextContent,
        { anchor },
        remoteAnnotation.of(true),
      );
      let s = current;
      for (const spec of specs) {
        s = s.update(spec).state;
      }
      return { state: s, txCount: specs.length };
    };

    let state = EditorState.create({
      doc: lfDoc,
      extensions: [
        lineSepCompartment.of(EditorState.lineSeparator.of(detectLineSeparator(lfDoc))),
        history(),
      ],
    });
    expect(state.lineBreak).toBe('\n');
    expect(state.doc.lines).toBe(4);

    // 1. Flip LF -> CRLF on disk
    const toCrlf = applyReload(state, crlfDoc, 10);
    state = toCrlf.state;
    expect(toCrlf.txCount).toBe(2);
    expect(state.lineBreak).toBe('\r\n');
    expect(state.doc.lines).toBe(4);
    for (let ln = 1; ln <= state.doc.lines; ln++) {
      expect(state.doc.line(ln).text).not.toContain('\r');
    }
    expect(serializeEditorDoc(state)).toBe(crlfDoc);
    expect(serializeEditorDoc(state)).not.toContain('\r\r\n');

    // Subsequent user edit (typing + Enter via CM6 insertNewline) after LF -> CRLF
    // reload must save clean CRLF bytes with no stray CR or bare LF.
    state = state.update({
      changes: { from: state.doc.line(2).to, insert: ' edited' },
      selection: { anchor: state.doc.line(2).to + ' edited'.length },
      userEvent: 'input',
    }).state;
    expect(
      insertNewline({
        state,
        dispatch(tr) {
          state = tr.state;
        },
      }),
    ).toBe(true);
    state = state.update({
      changes: { from: state.selection.main.head, insert: 'line 1b' },
      userEvent: 'input',
    }).state;
    const afterEdit = serializeEditorDoc(state);
    expect(afterEdit).toBe('# Title\r\nline 1 edited\r\nline 1b\r\nline 2\r\n');
    expect(afterEdit).not.toContain('\r\r\n');

    // 2. Flip CRLF -> LF on disk
    const toLf = applyReload(state, lfDoc, 8);
    state = toLf.state;
    expect(toLf.txCount).toBe(2);
    expect(state.lineBreak).toBe('\n');
    expect(state.doc.lines).toBe(4);
    expect(state.doc.line(1).text).toBe('# Title');
    expect(state.doc.line(2).text).toBe('line 1');
    expect(serializeEditorDoc(state)).toBe(lfDoc);

    // 3. Same line-ending reload uses a single transaction
    const sameSep = applyReload(state, '# Title\nupdated\n', 4);
    expect(sameSep.txCount).toBe(1);
    expect(serializeEditorDoc(sameSep.state)).toBe('# Title\nupdated\n');

    // 4. Mixed line-ending reload clamps selection safely to exact CM6 doc length
    const mixed = 'a\r\nb\nc';
    expect(cmDocLength(mixed)).toBe(mixed.length);
    const toMixed = applyReload(sameSep.state, mixed, 999);
    expect(toMixed.state.selection.main.anchor).toBe(toMixed.state.doc.length);
    expect(serializeEditorDoc(toMixed.state)).toBe(mixed);
  });
});

describe('PA-194 CodeMirror 6 Live Preview — Block & Inline Decorations', () => {
  const SAMPLE_DOC = [
    '---',
    'title: Demo',
    'tags: [design]',
    '---',
    '',
    '# Title',
    '',
    'Text with **bold**, *em*, `code`, [[Architecture]], and #design',
    '- [ ] open item',
    '- [x] done item',
    '',
    '| Name | Role |',
    '| --- | --- |',
    '| Alice | Eng |',
    '',
    '```ts',
    'const n = 1;',
    '```',
    '',
    '![[diagram.png]]',
    '![[Summary]]',
    '',
    'Tail cursor line',
  ].join('\n');

  it('renders frontmatter, table, code block, and standalone embeds as block widgets when cursor is elsewhere', () => {
    const state = createLiveState(SAMPLE_DOC, SAMPLE_DOC.length);
    const layout = buildLivePreviewBlockLayout(state);
    const decos = collectDecorations(layout.decorations);

    const blockWidgets = decos.filter((d) => d.spec.block === true && d.spec.widget !== undefined);
    // Frontmatter + Table + CodeBlock + diagram.png + Summary = 5 block widgets
    expect(blockWidgets.length).toBe(5);

    const fm = findFrontmatterSpan(state.doc);
    expect(fm).not.toBeNull();
    expect(blockWidgets.some((d) => d.from === fm!.from && d.to === fm!.to)).toBe(true);

    const codeBlocks = findFencedCodeBlocks(state.doc, fm!.endLine + 1);
    expect(codeBlocks.length).toBe(1);
    expect(codeBlocks[0]!.lang).toBe('ts');
    expect(blockWidgets.some((d) => d.from === codeBlocks[0]!.from && d.to === codeBlocks[0]!.to)).toBe(true);

    const tables = findGfmTables(state.doc, [
      [fm!.startLine, fm!.endLine],
      [codeBlocks[0]!.startLine, codeBlocks[0]!.endLine],
    ]);
    expect(tables.length).toBe(1);
    expect(blockWidgets.some((d) => d.from === tables[0]!.from && d.to === tables[0]!.to)).toBe(true);
  });

  it('reveals raw YAML, table pipes, and syntax-highlighted code lines when cursor enters each block', () => {
    // Cursor inside frontmatter (line 2)
    let state = createLiveState(SAMPLE_DOC, SAMPLE_DOC.indexOf('title: Demo'));
    let decos = collectDecorations(buildLivePreviewBlockLayout(state).decorations);
    expect(decos.some((d) => d.spec.class === 'cm-note-frontmatter-source-line')).toBe(true);
    expect(decos.some((d) => d.from === 0 && d.spec.block === true)).toBe(false);

    // Cursor inside fenced code block
    state = createLiveState(SAMPLE_DOC, SAMPLE_DOC.indexOf('const n = 1;'));
    decos = collectDecorations(buildLivePreviewBlockLayout(state).decorations);
    const codeLines = decos.filter((d) => String(d.spec.class ?? '').includes('cm-note-code-line'));
    expect(codeLines.length).toBe(3);
    expect(decos.some((d) => d.spec.class === 'note-syn-keyword')).toBe(true);
    expect(decos.some((d) => d.spec.class === 'note-syn-number')).toBe(true);

    // Cursor inside table
    state = createLiveState(SAMPLE_DOC, SAMPLE_DOC.indexOf('Alice'));
    decos = collectDecorations(buildLivePreviewBlockLayout(state).decorations);
    const tableLines = decos.filter((d) => d.spec.class === 'cm-note-table-source-line');
    expect(tableLines.length).toBe(3);
  });

  it('hides markdown syntax on inactive lines and reveals it on the active line', () => {
    const stateInactive = createLiveState(SAMPLE_DOC, SAMPLE_DOC.length);
    const inlineInactive = collectDecorations(
      buildLivePreviewInlineDecorations(stateInactive, [{ from: 0, to: SAMPLE_DOC.length }]),
    );

    const headingLine = stateInactive.doc.line(6); // `# Title`
    // Heading prefix `# ` is replaced/hidden off-active-line
    expect(
      inlineInactive.some(
        (d) => d.from === headingLine.from && d.to === headingLine.from + 2 && d.spec.widget === undefined && d.spec.class === undefined,
      ),
    ).toBe(true);
    expect(
      inlineInactive.some(
        (d) => d.from === headingLine.from && String(d.spec.class ?? '').includes('cm-note-h1'),
      ),
    ).toBe(true);

    const proseLine = stateInactive.doc.line(8);
    // Bold, italic, inline code marks, wikilink widget, and tag widget all exist
    expect(inlineInactive.some((d) => d.from >= proseLine.from && d.to <= proseLine.to && d.spec.class === 'cm-note-strong')).toBe(true);
    expect(inlineInactive.some((d) => d.from >= proseLine.from && d.to <= proseLine.to && d.spec.class === 'cm-note-em')).toBe(true);
    expect(inlineInactive.some((d) => d.from >= proseLine.from && d.to <= proseLine.to && d.spec.class === 'cm-note-inline-code')).toBe(true);

    // Move cursor onto proseLine -> syntax markers are muted, NOT hidden via replace!
    const stateActive = createLiveState(SAMPLE_DOC, proseLine.from + 5);
    const inlineActive = collectDecorations(
      buildLivePreviewInlineDecorations(stateActive, [{ from: proseLine.from, to: proseLine.to }]),
    );
    const hiddenOnActiveLine = inlineActive.filter(
      (d) => d.from >= proseLine.from && d.to <= proseLine.to && d.spec.class === undefined,
    );
    expect(hiddenOnActiveLine.length).toBe(0);
    expect(inlineActive.some((d) => d.spec.class === 'cm-note-syntax-muted')).toBe(true);
  });

  it('decorates nested bold wikilinks (**[[Architecture]]**) without overlapping replacements', () => {
    const doc = 'See **[[Architecture]]** today\nCursor line';
    const state = createLiveState(doc, doc.length);
    const decos = collectDecorations(
      buildLivePreviewInlineDecorations(state, [{ from: 0, to: doc.length }]),
    );
    expect(decos.some((d) => d.spec.class === 'cm-note-strong')).toBe(true);
    expect(decos.some((d) => d.spec.widget !== undefined)).toBe(true);
  });

  it('reuses cached block layout across cursor moves and matches full scan across incremental edits', () => {
    const richDoc = [
      '---',
      'title: Incremental',
      'tags: [design]',
      '---',
      '',
      '# Section 1',
      'Plain prose line A',
      'Plain prose line B',
      '',
      '| K | V |',
      '| --- | --- |',
      '| a | 1 |',
      '',
      '```ts',
      'const alpha = 1;',
      'const beta = 2;',
      '```',
      '',
      '![[diagram.png]]',
      '![alt](Assets/diagram.png)',
      '',
      'Middle prose line',
      '',
      '| X | Y |',
      '| --- | --- |',
      '| p | q |',
      '',
      '~~~sh',
      'echo hi',
      '~~~',
      '',
      'Tail prose line',
    ].join('\n');

    let state = createLiveState(richDoc, richDoc.indexOf('Plain prose line A'));

    const assertMatchesFullScan = (label: string): void => {
      const incremental = state.field(livePreviewBlockField);
      const fullCache = scanBlockStructure(state.doc);
      const fullLayout = buildLivePreviewBlockLayout(state);
      expect(incremental.cache, label).toEqual(fullCache);
      expect(Array.from(incremental.excludedLines).sort((a, b) => a - b), label).toEqual(
        Array.from(fullLayout.excludedLines).sort((a, b) => a - b),
      );
    };

    assertMatchesFullScan('initial');

    // 1. Pure prose cursor moves keep the exact same BlockLayoutAnalysis instance.
    const layoutBeforeMove = state.field(livePreviewBlockField);
    state = state.update({
      selection: { anchor: state.doc.toString().indexOf('Plain prose line B') + 3 },
    }).state;
    expect(state.field(livePreviewBlockField)).toBe(layoutBeforeMove);

    state = state.update({
      selection: { anchor: state.doc.toString().indexOf('Tail prose line') + 2 },
    }).state;
    expect(state.field(livePreviewBlockField)).toBe(layoutBeforeMove);

    // 2. Entering and leaving a code block reuses the exact same cached block spans.
    const cacheBeforeBlockMove = state.field(livePreviewBlockField).cache;
    state = state.update({
      selection: { anchor: state.doc.toString().indexOf('const alpha') },
    }).state;
    expect(state.field(livePreviewBlockField)).not.toBe(layoutBeforeMove);
    expect(state.field(livePreviewBlockField).cache).toBe(cacheBeforeBlockMove);
    assertMatchesFullScan('cursor enters code block');

    // 3. Edit prose inline (no newline) and insert/delete multiple newlines.
    const proseA = state.doc.line(7);
    state = state.update({
      changes: { from: proseA.to, insert: ' updated' },
    }).state;
    assertMatchesFullScan('inline prose edit');

    state = state.update({
      changes: { from: state.doc.line(7).to, insert: '\nnew line 1\nnew line 2' },
    }).state;
    assertMatchesFullScan('prose multi-line insert');

    state = state.update({
      changes: { from: state.doc.line(8).from, to: state.doc.line(10).from },
    }).state;
    assertMatchesFullScan('prose multi-line delete');

    // 4. Edit inside a fenced code block body (insert, add line, remove line).
    const codeLinePos = state.doc.toString().indexOf('const alpha = 1;');
    const codeLine = state.doc.lineAt(codeLinePos);
    const fmRefBefore = state.field(livePreviewBlockField).cache.frontmatter;
    state = state.update({
      changes: { from: codeLine.to, insert: '\nconst gamma = 3;' },
    }).state;
    expect(state.field(livePreviewBlockField).cache.frontmatter).toBe(fmRefBefore);
    assertMatchesFullScan('code block body newline insert');

    const gammaLine = state.doc.lineAt(state.doc.toString().indexOf('const gamma = 3;'));
    state = state.update({
      changes: { from: gammaLine.from - 1, to: gammaLine.to },
    }).state;
    assertMatchesFullScan('code block body line delete');

    // 5. GFM table edits: append row, break delimiter, restore delimiter, delete table.
    const tableRowPos = state.doc.toString().indexOf('| a | 1 |');
    const tableRowLine = state.doc.lineAt(tableRowPos);
    state = state.update({
      changes: { from: tableRowLine.to, insert: '\n| b | 2 |' },
    }).state;
    assertMatchesFullScan('table append row');

    const delimPos = state.doc.toString().indexOf('| --- | --- |');
    state = state.update({
      changes: { from: delimPos, to: delimPos + 13, insert: 'not a table' },
    }).state;
    assertMatchesFullScan('table break delimiter');

    const brokenPos = state.doc.toString().indexOf('not a table');
    state = state.update({
      changes: { from: brokenPos, to: brokenPos + 11, insert: '| --- | --- |' },
    }).state;
    assertMatchesFullScan('table restore delimiter');

    // 6. Standalone embed creation & removal in prose.
    const midPos = state.doc.toString().indexOf('Middle prose line');
    const midLine = state.doc.lineAt(midPos);
    state = state.update({
      changes: { from: midLine.to, insert: '\n![[Summary]]' },
    }).state;
    assertMatchesFullScan('insert standalone embed');

    const summaryPos = state.doc.toString().indexOf('![[Summary]]');
    state = state.update({
      changes: { from: summaryPos, insert: 'inline ' },
    }).state;
    assertMatchesFullScan('turn standalone embed inline');

    // 7. Add and remove a fenced code block (fence delimiter fallback).
    state = state.update({
      changes: { from: state.doc.length, insert: '\n```js\nlet z = 0;\n```' },
    }).state;
    assertMatchesFullScan('append new fenced code block');

    const lastFenceFrom = state.doc.line(state.doc.lines).from;
    state = state.update({
      changes: { from: lastFenceFrom, to: state.doc.length, insert: 'removed fence' },
    }).state;
    assertMatchesFullScan('unclose fenced code block');

    // 8. Frontmatter edits (modify property, remove closing delimiter, restore).
    state = state.update({
      changes: { from: state.doc.line(2).to, insert: ' v2' },
    }).state;
    assertMatchesFullScan('frontmatter property edit');

    const fmCloseLine = state.doc.line(4);
    state = state.update({
      changes: { from: fmCloseLine.from, to: fmCloseLine.to, insert: 'open-still' },
    }).state;
    assertMatchesFullScan('unclose frontmatter');

    // Re-closing an unclosed line-1 `---` from a distant line must rescan frontmatter!
    const line6 = state.doc.line(6);
    state = state.update({
      changes: { from: line6.from, to: line6.to, insert: '---' },
    }).state;
    assertMatchesFullScan('re-close frontmatter from later line');

    // 9. Multi-cursor simultaneous edit in prose.
    const pos1 = state.doc.toString().indexOf('Plain prose line A');
    const pos2 = state.doc.toString().indexOf('Tail prose line');
    state = state.update({
      changes: [
        { from: pos1, insert: '[1] ' },
        { from: pos2, insert: '[2] ' },
      ],
    }).state;
    assertMatchesFullScan('multi-cursor prose edit');
  });
});

describe('PA-194 Obsidian Keyboard Shortcuts', () => {
  function runCmd(
    doc: string,
    selection: { anchor: number; head?: number },
    cmd: typeof toggleBoldCommand,
  ): { doc: string; anchor: number; head: number; handled: boolean } {
    let state = EditorState.create({
      doc,
      selection: EditorSelection.single(selection.anchor, selection.head ?? selection.anchor),
    });
    const handled = cmd({
      state,
      dispatch(tr) {
        state = tr.state;
      },
    });
    return {
      doc: state.doc.toString(),
      anchor: state.selection.main.anchor,
      head: state.selection.main.head,
      handled,
    };
  }

  it('toggles bold (**...**) and unwraps cleanly', () => {
    const wrapped = runCmd('hello world', { anchor: 6, head: 11 }, toggleBoldCommand);
    expect(wrapped.doc).toBe('hello **world**');
    const unwrapped = runCmd(wrapped.doc, { anchor: wrapped.anchor, head: wrapped.head }, toggleBoldCommand);
    expect(unwrapped.doc).toBe('hello world');
  });

  it('toggles italic (*...*) without mangling **bold**', () => {
    const boldText = 'hello **world**';
    const nested = runCmd(boldText, { anchor: 8, head: 13 }, toggleItalicCommand);
    expect(nested.doc).toBe('hello ***world***');
    const backToBold = runCmd(nested.doc, { anchor: nested.anchor, head: nested.head }, toggleItalicCommand);
    expect(backToBold.doc).toBe('hello **world**');
  });

  it('toggles strikethrough (~~...~~)', () => {
    const res = runCmd('old text', { anchor: 0, head: 3 }, toggleStrikethroughCommand);
    expect(res.doc).toBe('~~old~~ text');
  });

  it('inserts markdown links and handles URL selections', () => {
    const textSel = runCmd('Read docs here', { anchor: 5, head: 9 }, insertLinkCommand);
    expect(textSel.doc).toBe('Read [docs](url) here');
    expect(textSel.doc.slice(textSel.anchor, textSel.head)).toBe('url');

    const urlSel = runCmd('https://example.com', { anchor: 0, head: 19 }, insertLinkCommand);
    expect(urlSel.doc).toBe('[](https://example.com)');
    expect(urlSel.anchor).toBe(1);
  });

  it('toggles checkboxes preserving exact list marker and spacing', () => {
    const plain = runCmd('  Buy milk', { anchor: 4 }, toggleCheckboxCommand);
    expect(plain.doc).toBe('  - [ ] Buy milk');

    const checked = runCmd(plain.doc, { anchor: 10 }, toggleCheckboxCommand);
    expect(checked.doc).toBe('  - [x] Buy milk');

    const starTask = runCmd('* [X] Ship PA-194', { anchor: 8 }, toggleCheckboxCommand);
    expect(starTask.doc).toBe('* [ ] Ship PA-194');

    const nonTask = runCmd('Just prose', { anchor: 2 }, toggleExistingCheckboxCommand);
    expect(nonTask.handled).toBe(false);
    expect(nonTask.doc).toBe('Just prose');
  });
});

describe('PA-194 Autocomplete ([[ wikilinks, ![[ embeds, and # tags)', () => {
  function makeAutocompleteState(doc: string): EditorState {
    const data: NoteAutocompleteData = {
      notes: FIXTURE_INDEX_NOTES,
      tags: FIXTURE_TAGS,
      entries: FIXTURE_ENTRIES,
      sourcePath: 'Welcome.md',
    };
    return EditorState.create({
      doc,
      extensions: [autocompleteDataField.init(() => data)],
    });
  }

  it('computes shortest unique wikilink target and disambiguates duplicate basenames', () => {
    expect(shortestWikilinkTarget('Topics/Architecture.md', FIXTURE_INDEX_NOTES)).toBe('Architecture');
    expect(shortestWikilinkTarget('A/Index.md', FIXTURE_INDEX_NOTES)).toBe('A/Index');
    expect(shortestWikilinkTarget('B/Index.md', FIXTURE_INDEX_NOTES)).toBe('B/Index');
  });

  it('completes [[ notes by title and alias, ![[ image embeds, and [[# headings', () => {
    const s1 = makeAutocompleteState('See [[Arch');
    const r1 = wikilinkCompletionSource(new CompletionContext(s1, s1.doc.length, false));
    expect(r1).not.toBeNull();
    expect(r1!.options.some((o) => o.label === 'Architecture')).toBe(true);

    const sAlias = makeAutocompleteState('See [[System');
    const rAlias = wikilinkCompletionSource(new CompletionContext(sAlias, sAlias.doc.length, false));
    expect(rAlias).not.toBeNull();
    expect(rAlias!.options[0]!.label).toBe('Architecture');
    expect(rAlias!.options[0]!.detail).toContain('alias: System Design');

    const sEmbed = makeAutocompleteState('Look: ![[diag');
    const rEmbed = wikilinkCompletionSource(new CompletionContext(sEmbed, sEmbed.doc.length, false));
    expect(rEmbed).not.toBeNull();
    expect(rEmbed!.options.some((o) => o.label === 'diagram.png')).toBe(true);

    const sHeading = makeAutocompleteState('# Intro\n## Deep Dive\nJump [[#Deep');
    const rHeading = wikilinkCompletionSource(new CompletionContext(sHeading, sHeading.doc.length, false));
    expect(rHeading).not.toBeNull();
    expect(rHeading!.options.map((o) => o.label)).toEqual(['#Deep Dive']);
    expect(extractDocHeadings(sHeading.doc).length).toBe(2);
  });

  it('completes #tags from vault index and local buffer while ignoring headings, URLs, and code', () => {
    const sTag = makeAutocompleteState('Tagged #localtag\nAdd #des');
    const rTag = tagCompletionSource(new CompletionContext(sTag, sTag.doc.length, false));
    expect(rTag).not.toBeNull();
    // Must suggest `#design` first and NEVER autocomplete the partial `#des` to itself.
    expect(rTag!.options[0]!.label).toBe('#design');
    expect(rTag!.options.map((o) => o.label)).not.toContain('#des');

    const sNested = makeAutocompleteState('Add #pro');
    const rNested = tagCompletionSource(new CompletionContext(sNested, sNested.doc.length, false));
    expect(rNested).not.toBeNull();
    expect(rNested!.options.map((o) => o.label)).toContain('#project/alpha');

    const sLocal = makeAutocompleteState('Tagged #localtag\nAgain #loc');
    const rLocal = tagCompletionSource(new CompletionContext(sLocal, sLocal.doc.length, false));
    expect(rLocal).not.toBeNull();
    expect(rLocal!.options.map((o) => o.label)).toContain('#localtag');

    // Ignore ATX heading `#`, URL fragment, and fenced code blocks
    const sHeading = makeAutocompleteState('#');
    expect(tagCompletionSource(new CompletionContext(sHeading, 1, false))).toBeNull();

    const sUrl = makeAutocompleteState('https://example.com#pro');
    expect(tagCompletionSource(new CompletionContext(sUrl, sUrl.doc.length, false))).toBeNull();

    const sCode = makeAutocompleteState('```md\n#pro');
    // Unclosed fence isn't matched as closed fence; closed fence skips properly:
    const sClosedCode = makeAutocompleteState('```md\n#pro\n```');
    expect(tagCompletionSource(new CompletionContext(sClosedCode, 10, false))).toBeNull();
    expect(sCode.doc.length).toBeGreaterThan(0);
  });
});

describe('CodeMirror 6 Live Preview — LaTeX Math', () => {
  it('replaces inline $...$ math with a widget when inactive and reveals muted delimiters when active', () => {
    const doc = '- **logQ Correction:** Subtract $\\log Q(v)$ and $a_1 + b_2$.\nSecond line';
    const inactiveState = createLiveState(doc, doc.length);
    const inactiveDecos = collectDecorations(
      buildLivePreviewInlineDecorations(inactiveState, [{ from: 0, to: inactiveState.doc.length }]),
    );

    const mathWidgets = inactiveDecos.filter(
      (d) => d.spec.widget && (d.spec.widget as { tex?: string }).tex !== undefined,
    );
    expect(mathWidgets.map((w) => (w.spec.widget as { tex: string }).tex)).toEqual([
      '\\log Q(v)',
      'a_1 + b_2',
    ]);
    // Underscores inside `$a_1 + b_2$` must never produce italic emphasis marks.
    expect(inactiveDecos.some((d) => d.spec.class === 'cm-note-em')).toBe(false);

    // Cursor on line 1 reveals raw TeX with `cm-note-math-active` and muted `$` delimiters.
    const activeState = createLiveState(doc, 10);
    const activeDecos = collectDecorations(
      buildLivePreviewInlineDecorations(activeState, [{ from: 0, to: activeState.doc.length }]),
    );
    expect(activeDecos.some((d) => d.spec.class === 'cm-note-math-active')).toBe(true);
    expect(
      activeDecos.some(
        (d) => d.spec.widget && (d.spec.widget as { tex?: string }).tex !== undefined,
      ),
    ).toBe(false);
  });

  it('detects and decorates multi-line and single-line display math blocks and ignores fenced code', () => {
    const doc = [
      'Intro',
      '$$',
      '\\mathcal{L} = -\\log Q(v)',
      '$$',
      '$$E = mc^2$$',
      '```tex',
      '$$',
      'x = 1',
      '$$',
      '```',
      'Outro',
    ].join('\n');

    const state = createLiveState(doc, doc.length);
    const cache = scanBlockStructure(state.doc);
    expect(cache.mathBlocks.length).toBe(2);
    expect(cache.mathBlocks[0]!.tex).toBe('\\mathcal{L} = -\\log Q(v)');
    expect(cache.mathBlocks[1]!.tex).toBe('E = mc^2');

    // Inactive: both math blocks are replaced by MathBlockWidget.
    const inactiveLayout = buildLivePreviewBlockLayout(state);
    const inactiveBlockDecos = collectDecorations(inactiveLayout.decorations);
    const mathBlockWidgets = inactiveBlockDecos.filter(
      (d) => d.spec.block === true && d.spec.widget && (d.spec.widget as { tex?: string }).tex !== undefined,
    );
    expect(mathBlockWidgets.length).toBe(2);

    // Active: cursor inside line 3 shows source lines + live preview widget below.
    const activePos = state.doc.line(3).from + 2;
    const activeState = createLiveState(doc, activePos);
    const activeLayout = buildLivePreviewBlockLayout(activeState);
    const activeBlockDecos = collectDecorations(activeLayout.decorations);
    expect(activeBlockDecos.some((d) => d.spec.class === 'cm-note-math-source-line')).toBe(true);
    expect(
      activeBlockDecos.some(
        (d) =>
          d.spec.side === 1 &&
          d.spec.widget &&
          (d.spec.widget as { tex?: string }).tex === '\\mathcal{L} = -\\log Q(v)',
      ),
    ).toBe(true);

    // Editing prose before the math block shifts cached math block offsets incrementally.
    const tr = state.update({ changes: { from: 0, insert: 'Header\n' } });
    const nextLayout = tr.state.field(livePreviewBlockField);
    expect(nextLayout.cache.mathBlocks[0]!.startLine).toBe(3);
    expect(nextLayout.cache.mathBlocks[0]!.endLine).toBe(5);
    expect(findMathBlocks(tr.state.doc, [[7, 11]]).length).toBe(2);
  });

  it('assembles complete livePreviewDecorationsExtension without browser globals in Node', () => {
    const state = EditorState.create({
      doc: '# Title\n\n![[diagram.png]]\n\nBody',
      extensions: [
        livePreviewContextField.init(() => makeLiveContext()),
        livePreviewDecorationsExtension(),
      ],
    });
    expect(state.field(livePreviewBlockField).cache.standaloneEmbeds.length).toBe(1);
  });

  it('renders task due date and priority metadata as pills when inactive and muted spans when active', () => {
    const doc = [
      '- [ ] Study group 2 [due::2026-12-15] [priority::high] `[due::2099-01-01]`',
      '- [ ] Emoji task 📅 2026-12-16 ⏫',
      '- Regular bullet [due::2026-12-20]',
      'Footer',
    ].join('\n');

    // Cursor on Footer line: both task lines are inactive -> pills replace metadata tokens.
    const inactiveState = createLiveState(doc, doc.length);
    const inactiveDecos = collectDecorations(
      buildLivePreviewInlineDecorations(inactiveState, [{ from: 0, to: inactiveState.doc.length }]),
    );
    const pillWidgets = inactiveDecos.filter(
      (d) =>
        d.spec.widget &&
        typeof (d.spec.widget as { field?: unknown }).field === 'string' &&
        typeof (d.spec.widget as { value?: unknown }).value === 'string',
    );
    expect(
      pillWidgets.map((w) => {
        const widget = w.spec.widget as { field: string; value: string };
        return `${widget.field}:${widget.value}`;
      }),
    ).toEqual(['due:2026-12-15', 'priority:high', 'due:2026-12-16', 'priority:high']);
    // Non-task bullet must NOT produce a task pill.
    expect(
      pillWidgets.some((w) => (w.spec.widget as { value: string }).value === '2026-12-20'),
    ).toBe(false);

    // Cursor on line 1: line 1 metadata tokens get `cm-note-task-meta-active` instead of widget replacement.
    const activeState = createLiveState(doc, 10);
    const activeDecos = collectDecorations(
      buildLivePreviewInlineDecorations(activeState, [{ from: 0, to: activeState.doc.length }]),
    );
    const activeMetaMarks = activeDecos.filter(
      (d) => d.spec.class === 'cm-note-task-meta-active',
    );
    expect(activeMetaMarks.length).toBe(2);
    expect(doc.slice(activeMetaMarks[0]!.from, activeMetaMarks[0]!.to)).toBe('[due::2026-12-15]');
    expect(doc.slice(activeMetaMarks[1]!.from, activeMetaMarks[1]!.to)).toBe('[priority::high]');
  });
});

describe('CodeMirror 6 Live Preview — Code Block Line Wrap', () => {
  it('propagates codeWrap context into Live Preview CodeBlockWidget and updates DOM in place', () => {
    const doc = ['```ts', 'const veryLongLine = "hello world";', '```', '', 'Cursor line'].join('\n');
    const onToggleCodeWrap = vi.fn();

    const makeMockDomElement = (tag: string): any => {
      const listeners = new Map<string, Array<(e: any) => void>>();
      const attrs: Record<string, string> = {};
      const el: any = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        type: '',
        children: [] as any[],
        get ownerDocument() {
          return mockDoc;
        },
        setAttribute: (k: string, v: string) => {
          attrs[k] = v;
        },
        getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
        appendChild: (child: any) => {
          el.children.push(child);
          return child;
        },
        append: (...items: any[]) => {
          for (const item of items) el.children.push(item);
        },
        replaceChildren: (...items: any[]) => {
          el.children = [...items];
        },
        addEventListener: (type: string, fn: (e: any) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch: (type: string, event: any) => {
          for (const fn of listeners.get(type) ?? []) fn(event);
        },
        classList: {
          contains: (cls: string) => el.className.split(/\s+/).filter(Boolean).includes(cls),
          add: (cls: string) => {
            const parts = el.className.split(/\s+/).filter(Boolean);
            if (!parts.includes(cls)) el.className = [...parts, cls].join(' ');
          },
          remove: (cls: string) => {
            el.className = el.className
              .split(/\s+/)
              .filter((c: string) => c && c !== cls)
              .join(' ');
          },
          toggle: (cls: string, force?: boolean) => {
            const has = el.classList.contains(cls);
            const next = force === undefined ? !has : Boolean(force);
            if (next) el.classList.add(cls);
            else el.classList.remove(cls);
            return next;
          },
        },
      };
      return el;
    };

    const mockDoc = {
      createElement: (tag: string) => makeMockDomElement(tag),
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
      createDocumentFragment: () => makeMockDomElement('#fragment'),
    };

    const findDescendant = (root: any, pred: (node: any) => boolean): any => {
      if (pred(root)) return root;
      for (const child of root.children ?? []) {
        if (typeof child === 'object' && child !== null) {
          const hit = findDescendant(child, pred);
          if (hit) return hit;
        }
      }
      return null;
    };

    vi.stubGlobal('document', mockDoc);

    try {
      const stateUnwrapped = EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          livePreviewContextField.init(() => ({
            ...makeLiveContext(),
            codeWrap: false,
            onToggleCodeWrap,
          })),
          livePreviewBlockField,
        ],
      });

      const decosUnwrapped = collectDecorations(stateUnwrapped.field(livePreviewBlockField).decorations);
      const widgetUnwrapped = decosUnwrapped[0]!.spec.widget as {
        wrapped?: boolean;
        eq: (other: unknown) => boolean;
        toDOM: (view: unknown) => any;
        updateDOM: (dom: any, view: unknown) => boolean;
      };
      expect(widgetUnwrapped.wrapped).toBe(false);

      const stateWrapped = stateUnwrapped.update({
        effects: setLivePreviewContextEffect.of({
          ...makeLiveContext(),
          codeWrap: true,
          onToggleCodeWrap,
        }),
      }).state;
      const decosWrapped = collectDecorations(stateWrapped.field(livePreviewBlockField).decorations);
      const widgetWrapped = decosWrapped[0]!.spec.widget as typeof widgetUnwrapped;
      expect(widgetWrapped.wrapped).toBe(true);
      expect(widgetUnwrapped.eq(widgetWrapped)).toBe(false);

      const mockView = { requestMeasure: vi.fn() };
      const hostDom = widgetUnwrapped.toDOM(mockView);
      const wrapEl = findDescendant(hostDom, (n) => n.classList?.contains('cm-note-code-widget'));
      const wrapBtn = findDescendant(hostDom, (n) => n.classList?.contains('cm-note-code-wrap-btn'));

      expect(wrapEl).not.toBeNull();
      expect(wrapBtn).not.toBeNull();
      expect(wrapEl.classList.contains('cm-note-code-wrap')).toBe(false);
      expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
      expect(wrapBtn.getAttribute('title')).toBe('Enable line wrap');

      // Mousedown prevents editor cursor jump; click invokes toggle callback.
      const mdEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapBtn.dispatch('mousedown', mdEvent);
      expect(mdEvent.preventDefault).toHaveBeenCalled();
      expect(mdEvent.stopPropagation).toHaveBeenCalled();
      expect(onToggleCodeWrap).not.toHaveBeenCalled();

      const clickEvent = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
      wrapBtn.dispatch('click', clickEvent);
      expect(clickEvent.preventDefault).toHaveBeenCalled();
      expect(clickEvent.stopPropagation).toHaveBeenCalled();
      expect(onToggleCodeWrap).toHaveBeenCalledTimes(1);

      // Updating the widget to wrapped=true mutates DOM in place and requests CM6 height re-measure.
      expect(widgetWrapped.updateDOM(hostDom, mockView)).toBe(true);
      expect(mockView.requestMeasure).toHaveBeenCalledTimes(1);
      expect(wrapEl.classList.contains('cm-note-code-wrap')).toBe(true);
      expect(wrapBtn.classList.contains('active')).toBe(true);
      expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
      expect(wrapBtn.getAttribute('title')).toBe('Disable line wrap');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
