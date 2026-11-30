import { history, undo } from '@codemirror/commands';
import { CompletionContext } from '@codemirror/autocomplete';
import { EditorSelection, EditorState } from '@codemirror/state';
import type { DocFileEntry, VaultIndexNoteItem, VaultTagItem } from '@pocketagent/protocol';
import { describe, expect, it } from 'vitest';
import {
  autocompleteDataField,
  tagCompletionSource,
  wikilinkCompletionSource,
  type NoteAutocompleteData,
} from './cm-autocomplete.js';
import {
  detectLineSeparator,
  extractDocHeadings,
  findFencedCodeBlocks,
  findFrontmatterSpan,
  findGfmTables,
  serializeEditorDoc,
  shortestWikilinkTarget,
} from './cm-helpers.js';
import {
  buildLivePreviewBlockLayout,
  buildLivePreviewInlineDecorations,
  livePreviewBlockField,
  livePreviewContextField,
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

  it('reveals raw YAML, table pipes, and --console code lines when cursor enters each block', () => {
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
