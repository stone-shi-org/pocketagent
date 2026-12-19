import { completionStatus, startCompletion } from '@codemirror/autocomplete';
import { history, indentWithTab, undo } from '@codemirror/commands';
import {
  EditorSelection,
  EditorState,
  type Extension,
  type TransactionSpec,
} from '@codemirror/state';
import {
  EditorView,
  keymap,
  runScopeHandlers,
  type DecorationSet,
  type WidgetType,
} from '@codemirror/view';
import type { VaultIndexNoteItem } from '@pocketagent/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS,
  AUTOCOMPLETE_SHOWN_DWELL_MS,
  AutocompleteMetricsCollector,
} from '../agent/autocomplete-metrics.js';
import { buildWordDictionary } from '../agent/dictionary.js';
import { buildNgramTable } from '../agent/ngram.js';
import { buildCompletionVocabulary } from '../agent/vocabulary.js';
import { noteAutocompleteExtension } from './cm-autocomplete.js';
import {
  NOTE_NGRAM_MIN_COUNT,
  NOTE_NGRAM_MIN_SHARE,
  acceptNoteInlineCompletion,
  acceptNoteInlineCompletionWord,
  buildNoteNgramTable,
  buildNoteVocabulary,
  countNotePersonalWords,
  createNoteInlineCompletionMetricsObserver,
  createNoteLocalIndexCache,
  dismissNoteInlineCompletion,
  isNoteCursorSuppressed,
  noteInlineCompletionExtension,
  noteInlineCompletionMetricsExtension,
  noteInlineCompletionObserverFacet,
  noteInlineCompletionStateField,
  setNoteInlineCompletionComposingEffect,
  setNoteInlineCompletionEnabledEffect,
  setNoteInlineCompletionSourcesEffect,
  setNoteModelCompletionEffect,
  stripLineMarkerPrefix,
  type NoteInlineCompletionObserver,
  type NoteInlineCompletionSources,
} from './cm-inline-completion.js';
import { detectLineSeparator, serializeEditorDoc } from './cm-helpers.js';

interface TestViewHarness {
  view: EditorView;
  getState: () => EditorState;
  setComposing: (value: boolean) => void;
  dispatch: (spec: TransactionSpec) => void;
  pressKey: (
    key: string,
    mods?: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  ) => { handled: boolean; defaultPrevented: boolean };
}

function makeKeyEvent(
  key: string,
  mods: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
): KeyboardEvent {
  const ev = {
    key,
    code: '',
    ctrlKey: Boolean(mods.ctrlKey),
    altKey: Boolean(mods.altKey),
    metaKey: Boolean(mods.metaKey),
    shiftKey: Boolean(mods.shiftKey),
    defaultPrevented: false,
    isComposing: false,
    target: null,
    getModifierState: () => false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
  };
  return ev as unknown as KeyboardEvent;
}

function createHarness(params: {
  doc: string;
  anchor?: number;
  head?: number;
  selection?: EditorSelection;
  sources?: NoteInlineCompletionSources;
  enabled?: boolean;
  observer?: NoteInlineCompletionObserver;
  extraExtensions?: Extension[];
}): TestViewHarness {
  const lineSep = detectLineSeparator(params.doc);
  let state = EditorState.create({
    doc: params.doc,
    selection:
      params.selection ??
      (params.anchor !== undefined
        ? EditorSelection.range(params.anchor, params.head ?? params.anchor)
        : EditorSelection.cursor(params.doc.replace(/\r\n/g, '\n').length)),
    extensions: [
      EditorState.lineSeparator.of(lineSep),
      EditorState.allowMultipleSelections.of(true),
      history(),
      ...(params.extraExtensions ?? []),
      noteInlineCompletionExtension({
        enabled: params.enabled ?? true,
        sources: params.sources ?? {},
        ...(params.observer ? { observer: params.observer } : {}),
      }),
      keymap.of([indentWithTab]),
    ],
  });

  let composing = false;
  const view = {
    get state() {
      return state;
    },
    get composing() {
      return composing;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;

  return {
    view,
    getState: () => state,
    setComposing: (value: boolean) => {
      composing = value;
    },
    dispatch: (spec) => {
      state = state.update(spec).state;
    },
    pressKey: (key, mods) => {
      const ev = makeKeyEvent(key, mods);
      const handled = runScopeHandlers(view, ev, 'editor');
      return { handled, defaultPrevented: ev.defaultPrevented };
    },
  };
}

function collectWidgetDecorations(
  state: EditorState,
  view: EditorView,
): Array<{ from: number; side: number; widget: WidgetType }> {
  const providers = state.facet(EditorView.decorations);
  const out: Array<{ from: number; side: number; widget: WidgetType }> = [];
  for (const p of providers) {
    const set: DecorationSet = typeof p === 'function' ? p(view) : p;
    set.between(0, state.doc.length, (from, _to, deco) => {
      const spec = deco.spec as { widget?: WidgetType; side?: number };
      if (spec.widget) {
        out.push({ from, side: spec.side ?? deco.startSide, widget: spec.widget });
      }
    });
  }
  return out;
}

function makeNoteItem(overrides: Partial<VaultIndexNoteItem> & { path: string; title: string }): VaultIndexNoteItem {
  return {
    aliases: [],
    tags: [],
    isMarkdown: true,
    mtimeMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('cm-inline-completion (PA-310)', () => {
  it('resolves mid-document end-of-line completion and emits a side: 1 ghost widget decoration', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const doc = 'Intro line\nCheck Kube\nTrailing line';
    const cursorPos = 'Intro line\nCheck Kube'.length;
    const h = createHarness({ doc, anchor: cursorPos, sources: { vocabulary } });

    const field = h.getState().field(noteInlineCompletionStateField);
    expect(field.active).toMatchObject({
      pos: cursorPos,
      prefix: 'Check Kube',
      fullText: 'Check KubernetesRunbook',
      remainder: 'rnetesRunbook',
      displayRemainder: 'rnetesRunbook',
      source: 'vocabulary',
      multiline: false,
    });

    const widgets = collectWidgetDecorations(h.getState(), h.view);
    expect(widgets).toHaveLength(1);
    expect(widgets[0]!.from).toBe(cursorPos);
    expect(widgets[0]!.side).toBe(1);

    // Verify widget DOM attributes using a minimal stub document (web vitest runs in Node).
    const attrs = new Map<string, string>();
    const fakeEl = {
      className: '',
      textContent: '',
      setAttribute: (k: string, v: string) => attrs.set(k, v),
    };
    vi.stubGlobal('document', { createElement: () => fakeEl });
    try {
      const dom = widgets[0]!.widget.toDOM(h.view) as unknown as typeof fakeEl;
      expect(dom.className).toBe('cm-note-inline-completion-ghost');
      expect(dom.textContent).toBe('rnetesRunbook');
      expect(attrs.get('aria-hidden')).toBe('true');
      expect(attrs.get('data-testid')).toBe('note-inline-completion-ghost');
      expect(attrs.get('data-source')).toBe('vocabulary');
      expect(widgets[0]!.widget.ignoreEvent({} as Event)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('allows completion before trailing horizontal whitespace or closing punctuation, not before text', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });

    for (const [doc, offset] of [
      ['(See Kube)', 9],
      ['See Kube.', 8],
      ['See Kube   ', 8],
      ['See Kube, ', 8],
    ] as const) {
      const h = createHarness({ doc, anchor: offset, sources: { vocabulary } });
      expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
        'rnetesRunbook',
      );
    }

    const midWord = createHarness({
      doc: 'See Kube now',
      anchor: 8,
      sources: { vocabulary },
    });
    expect(midWord.getState().field(noteInlineCompletionStateField).active).toBeNull();
  });

  it('accepts full completion on unmodified Tab (undoable) and leaves modified Tab alone', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const h = createHarness({
      doc: 'Line 1\nUse Kube\nLine 3',
      anchor: 'Line 1\nUse Kube'.length,
      sources: { vocabulary },
    });

    // Shift-Tab must not accept the ghost.
    const shiftTab = h.pressKey('Tab', { shiftKey: true });
    expect(h.getState().doc.toString()).not.toContain('KubernetesRunbook');
    // Unmodified Tab accepts the full remainder while preserving surrounding lines.
    const tab = h.pressKey('Tab');
    expect(tab.handled).toBe(true);
    expect(h.getState().doc.toString()).toBe('Line 1\nUse KubernetesRunbook\nLine 3');
    expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();
    expect(shiftTab.handled).toBe(true); // indentWithTab handles Shift-Tab (dedent)

    // Ctrl+Z / undo cleanly reverts the accepted completion.
    undo(h.view);
    expect(h.getState().doc.toString()).toBe('Line 1\nUse Kube\nLine 3');
  });

  it('accepts next word on Ctrl+ArrowRight and Alt+ArrowRight', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['PocketAgent Architecture Guide'] });
    const h = createHarness({
      doc: 'Read Pock',
      sources: { vocabulary },
    });
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      'etAgent Architecture Guide',
    );

    expect(h.pressKey('ArrowRight', { ctrlKey: true }).handled).toBe(true);
    expect(h.getState().doc.toString()).toBe('Read PocketAgent');
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      ' Architecture Guide',
    );

    expect(h.pressKey('ArrowRight', { altKey: true }).handled).toBe(true);
    expect(h.getState().doc.toString()).toBe('Read PocketAgent Architecture');

    // Plain ArrowRight and Ctrl+Alt+ArrowRight must not accept or be intercepted.
    const h2 = createHarness({ doc: 'Read Pock', sources: { vocabulary } });
    expect(h2.pressKey('ArrowRight').handled).toBe(false);
    expect(h2.getState().doc.toString()).toBe('Read Pock');
    expect(h2.pressKey('ArrowRight', { ctrlKey: true, altKey: true }).handled).toBe(false);
    expect(h2.getState().doc.toString()).toBe('Read Pock');
  });

  it('dismisses on Escape until next edit or actual cursor move', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const h = createHarness({ doc: 'See Kube', sources: { vocabulary } });
    expect(h.getState().field(noteInlineCompletionStateField).active).not.toBeNull();

    expect(h.pressKey('Escape').handled).toBe(true);
    expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();
    expect(h.getState().field(noteInlineCompletionStateField).dismissed).toBe(true);

    // A no-op selection dispatch or background source refresh must NOT un-dismiss.
    h.dispatch({ selection: EditorSelection.cursor(8) });
    h.dispatch({ effects: setNoteInlineCompletionSourcesEffect.of({ vocabulary }) });
    expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();

    // Moving the cursor clears dismissal; returning to end shows the ghost again.
    h.dispatch({ selection: EditorSelection.cursor(4) });
    expect(h.getState().field(noteInlineCompletionStateField).dismissed).toBe(false);
    h.dispatch({ selection: EditorSelection.cursor(8) });
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      'rnetesRunbook',
    );

    // Dismiss again, then edit -> clears dismissal and resolves for the new text.
    expect(dismissNoteInlineCompletion(h.view)).toBe(true);
    expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();
    h.dispatch({
      changes: { from: 8, to: 8, insert: 'r' },
      selection: EditorSelection.cursor(9),
    });
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe('netesRunbook');
  });

  it('preserves Tab indentation on empty/bullet/task/blockquote lines and inside code blocks', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const sources: NoteInlineCompletionSources = { vocabulary };

    const markerLines = ['', '  ', '- ', '* ', '+ ', '- [ ] ', '- [x] ', '> ', '1. ', '2) ', '## '];
    for (const line of markerLines) {
      const h = createHarness({ doc: line, sources });
      expect(h.getState().field(noteInlineCompletionStateField).active, `line=${JSON.stringify(line)}`).toBeNull();
      const before = h.getState().doc.toString();
      const res = h.pressKey('Tab');
      expect(res.handled, `line=${JSON.stringify(line)}`).toBe(true);
      expect(h.getState().doc.toString().length, `line=${JSON.stringify(line)}`).toBeGreaterThan(
        before.length,
      );
    }

    // Inside a fenced code block (closed and unclosed), Tab must indent rather than complete.
    for (const [doc, pos] of [
      ['```ts\nconst Kube\n```', '```ts\nconst Kube'.length],
      ['```ts\nconst Kube', '```ts\nconst Kube'.length],
    ] as const) {
      const h = createHarness({ doc, anchor: pos, sources });
      expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();
      h.pressKey('Tab');
      expect(h.getState().doc.toString()).not.toContain('KubernetesRunbook');
      expect(h.getState().doc.toString().length).toBeGreaterThan(doc.length);
    }

    // After a bullet/task/blockquote/heading prefix WITH text, completion IS allowed.
    for (const line of ['- Kube', '- [ ] Kube', '> Kube', '## Kube']) {
      const h = createHarness({ doc: line, sources });
      expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
        'rnetesRunbook',
      );
    }
  });

  it('suppresses during IME composition, non-empty selection, multi-cursor, and completionStatus !== null', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const sources: NoteInlineCompletionSources = { vocabulary };

    // IME via state effect and view.composing
    const hIme = createHarness({ doc: 'See Kube', sources });
    hIme.dispatch({ effects: setNoteInlineCompletionComposingEffect.of(true) });
    expect(hIme.getState().field(noteInlineCompletionStateField).active).toBeNull();
    hIme.dispatch({ effects: setNoteInlineCompletionComposingEffect.of(false) });
    expect(hIme.getState().field(noteInlineCompletionStateField).active).not.toBeNull();
    hIme.setComposing(true);
    expect(acceptNoteInlineCompletion(hIme.view)).toBe(false);
    expect(acceptNoteInlineCompletionWord(hIme.view)).toBe(false);
    hIme.setComposing(false);

    // Non-empty selection
    const hSel = createHarness({ doc: 'See Kube', anchor: 4, head: 8, sources });
    expect(hSel.getState().field(noteInlineCompletionStateField).active).toBeNull();

    // Multi-cursor
    const hMulti = createHarness({
      doc: 'Kube\nKube',
      selection: EditorSelection.create([EditorSelection.cursor(4), EditorSelection.cursor(9)]),
      sources,
    });
    expect(hMulti.getState().field(noteInlineCompletionStateField).active).toBeNull();

    // @codemirror/autocomplete popup open (`completionStatus !== null`)
    const hPopup = createHarness({
      doc: 'See Kube',
      sources,
      extraExtensions: [
        noteAutocompleteExtension({
          notes: [makeNoteItem({ path: 'Kubernetes.md', title: 'Kubernetes' })],
          tags: [],
          entries: [],
          sourcePath: 'index.md',
        }),
      ],
    });
    expect(hPopup.getState().field(noteInlineCompletionStateField).active).not.toBeNull();
    startCompletion(hPopup.view);
    expect(completionStatus(hPopup.getState())).not.toBeNull();
    expect(hPopup.getState().field(noteInlineCompletionStateField).active).toBeNull();
    expect(acceptNoteInlineCompletion(hPopup.view)).toBe(false);
  });

  it('suppresses inside frontmatter, code, wikilinks/tags, URLs, math, and tables', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['KubernetesRunbook'] });
    const sources: NoteInlineCompletionSources = { vocabulary };

    const suppressedCases: Array<[string, string, number?]> = [
      ['closed frontmatter ---', '---\ntitle: Kube\n---\nBody', '---\ntitle: Kube'.length],
      ['closed frontmatter ...', '---\ntitle: Kube\n...\nBody', '---\ntitle: Kube'.length],
      ['unclosed frontmatter', '---\ntitle: Kube'],
      ['closed fenced backtick', '```js\nKube\n```', '```js\nKube'.length],
      ['closed fenced tilde', '~~~\nKube\n~~~', '~~~\nKube'.length],
      ['unclosed fenced code', '```ts\nKube'],
      ['opening fence line', '```Kube'],
      ['closed inline code', 'Use `Kube`', 'Use `Kube'.length],
      ['double backtick inline code', 'Use ``Kube``', 'Use ``Kube'.length],
      ['unclosed inline code', 'Use `Kube'],
      ['wikilink open', 'See [[Kube'],
      ['wikilink before ]]', 'See [[Kube]]', 'See [[Kube'.length],
      ['embed open', 'See ![[Kube'],
      ['tag at end', 'See #Kube'],
      ['nested tag', 'See #ops/Kube'],
      ['md link closed URL', 'See [docs](https://example.com/Kube)', 'See [docs](https://example.com/Kube'.length],
      ['md link unclosed URL', 'See [docs](https://example.com/Kube'],
      ['md link relative URL', 'See [docs](./notes/Kube'],
      ['md link angle URL', 'See [docs](<./My Kube>)', 'See [docs](<./My Kube'.length],
      ['md link balanced parens', 'See [w](https://en.wikipedia.org/wiki/Kube_(x))', 'See [w](https://en.wikipedia.org/wiki/Kube_(x)'.length],
      ['md image URL', '![alt](assets/Kube'],
      ['ref link def', '[ref]: https://example.com/Kube'],
      ['autolink URL', 'Visit <https://example.com/Kube>', 'Visit <https://example.com/Kube'.length],
      ['bare https URL', 'Visit https://example.com/Kube'],
      ['bare http URL', 'Visit http://localhost:8787/Kube'],
      ['bare mailto URL', 'Email mailto:Kube'],
      ['bare www URL', 'Visit www.example.com/Kube'],
      ['inline math closed', 'Let $x + Kube$', 'Let $x + Kube'.length],
      ['inline math unclosed', 'Let $x + Kube'],
      ['inline math latex paren closed', 'Let \\(Kube\\)', 'Let \\(Kube'.length],
      ['inline math latex paren unclosed', 'Let \\(Kube'],
      ['block math single line', '$$Kube$$', '$$Kube'.length],
      ['block math multiline closed', '$$\nKube\n$$', '$$\nKube'.length],
      ['block math multiline unclosed', '$$\nKube'],
      ['block math bracket multiline', '\\[\nKube\n\\]', '\\[\nKube'.length],
      ['gfm table with leading pipe', '| A | B |\n| --- | --- |\n| Kube |', '| A | B |\n| --- | --- |\n| Kube'.length],
      ['gfm table without leading pipe', 'A | B\n--- | ---\nfoo | Kube'],
      ['new table row starting with pipe', '| Name | Kube'],
    ];

    for (const [label, doc, pos] of suppressedCases) {
      const h = createHarness({ doc, ...(pos !== undefined ? { anchor: pos } : {}), sources });
      expect(
        h.getState().field(noteInlineCompletionStateField).active,
        `expected suppressed: ${label}`,
      ).toBeNull();
    }

    const allowedCases: Array<[string, string, number?]> = [
      ['after frontmatter', '---\ntitle: Test\n---\nKube'],
      ['after horizontal rule', '---\nKube'],
      ['after fenced code', '```\nfoo\n```\nKube'],
      ['after closed inline code', 'Use `foo` and Kube'],
      ['after escaped backtick', 'Use \\`Kube'],
      ['after closed wikilink', 'See [[Other]] and Kube'],
      ['after tag + space', 'See #ops Kube'],
      ['after bare URL + space', 'Visit https://example.com Kube'],
      ['after md link + space', 'See [docs](https://example.com) Kube'],
      ['normal parens', 'See (Kube)', 'See (Kube'.length],
      ['after closed inline math', 'Let $x + 1$ and Kube'],
      ['currency dollars', 'Costs $5 and $10 for Kube'],
      ['dollar inside inline code', 'Use `$x` and Kube'],
      ['after closed block math', '$$\nx\n$$\nKube'],
      ['after gfm table', '| A | B |\n| --- | --- |\n| 1 | 2 |\n\nKube'],
      ['inside bold emphasis', 'See **Kube'],
      ['inside second bold emphasis', 'See **bold** and **Kube'],
    ];

    for (const [label, doc, pos] of allowedCases) {
      const h = createHarness({ doc, ...(pos !== undefined ? { anchor: pos } : {}), sources });
      expect(
        h.getState().field(noteInlineCompletionStateField).active?.remainder,
        `expected allowed: ${label}`,
      ).toBe('rnetesRunbook');
    }
  });

  it('enforces priority ordering: vocabulary > ngram > dictionary > model', () => {
    const vocabulary = buildCompletionVocabulary({ symbols: ['prodCluster'] });
    const ngramTable = buildNgramTable(
      ['deploy to production', 'deploy to production', 'deploy to production'],
      { minCount: 3, minShare: 0.75 },
    );
    const wordDictionary = buildWordDictionary(['product', 'zebra']);

    // All three match `prod` -> vocabulary wins.
    const hVocab = createHarness({
      doc: 'deploy to prod',
      sources: { vocabulary, ngramTable, wordDictionary },
    });
    expect(hVocab.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'vocabulary',
      remainder: 'Cluster',
    });

    // Without vocabulary -> ngram wins over dictionary.
    const hNgram = createHarness({
      doc: 'deploy to prod',
      sources: { ngramTable, wordDictionary },
    });
    expect(hNgram.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'ngram',
      remainder: 'uction',
    });

    // Without vocabulary or ngram -> dictionary wins.
    const hDict = createHarness({
      doc: 'deploy to prod',
      sources: { wordDictionary },
    });
    expect(hDict.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'dictionary',
      remainder: 'uct',
    });

    // Model completion must never replace an active local ghost, and fills an empty ghost.
    const hModel = createHarness({
      doc: 'deploy to prod',
      sources: { wordDictionary },
    });
    hModel.dispatch({
      effects: setNoteModelCompletionEffect.of({
        baseText: 'deploy to prod',
        remainder: 'uction servers now',
        basePos: 14,
      }),
    });
    expect(hModel.getState().field(noteInlineCompletionStateField).active?.source).toBe(
      'dictionary',
    );

    const hModelOnly = createHarness({
      doc: 'deploy to prod',
      sources: {},
    });
    hModelOnly.dispatch({
      effects: setNoteModelCompletionEffect.of({
        baseText: 'deploy to prod',
        remainder: 'uction servers\nnext line',
        basePos: 14,
        requestId: 'req-1',
        modelId: 'm-1',
      }),
    });
    expect(hModelOnly.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'model',
      remainder: 'uction servers\nnext line',
      displayRemainder: 'uction servers…',
      multiline: true,
      requestId: 'req-1',
      modelId: 'm-1',
    });

    // Typing into the model ghost keeps the remaining suffix alive.
    hModelOnly.dispatch({
      changes: { from: 14, to: 14, insert: 'uc' },
      selection: EditorSelection.cursor(16),
    });
    expect(hModelOnly.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      'tion servers\nnext line',
    );
  });

  it('builds note vocabulary from note identifiers/acronyms/Jira/headings and vault titles/aliases only', () => {
    const padding = 'plain prose '.repeat(400); // > 4,000 chars so second chunk is exercised
    const noteText = [
      '---',
      'yamlSecretKey: HiddenFrontmatterToken',
      '---',
      '# Observability Pipeline',
      'Working on PA-310 with SQLITE and NoteIndexBuilder.',
      padding,
      'Later we mention DeepTailSymbol.',
      'No git checkout feat/some-branch or /slashcmd should leak.',
    ].join('\n');

    const vocab = buildNoteVocabulary(noteText, {
      indexNotes: [
        makeNoteItem({
          path: 'guides/runbook.md',
          title: 'Incident Runbook',
          aliases: ['PagerDuty Guide'],
        }),
        makeNoteItem({
          path: 'assets/diagram.png',
          title: 'DiagramImageAsset',
          isMarkdown: false,
        }),
        makeNoteItem({
          path: 'weird.md',
          title: '/not-a-command',
          aliases: ['#not-a-tag', '[[NotALink]]', 'https://example.com'],
        }),
      ],
      aliasesByPath: new Map([['guides/runbook.md', ['OnCall Playbook']]]),
    });

    const values = new Set(vocab.entries.map((e) => e.value));
    expect(values.has('PA-310')).toBe(true);
    expect(values.has('SQLITE')).toBe(true);
    expect(values.has('NoteIndexBuilder')).toBe(true);
    expect(values.has('DeepTailSymbol')).toBe(true);
    expect(values.has('Observability Pipeline')).toBe(true);
    expect(values.has('Incident Runbook')).toBe(true);
    expect(values.has('PagerDuty Guide')).toBe(true);
    expect(values.has('OnCall Playbook')).toBe(true);

    // Excluded items
    expect(values.has('HiddenFrontmatterToken')).toBe(false);
    expect(values.has('DiagramImageAsset')).toBe(false);
    expect(values.has('feat/some-branch')).toBe(false);
    expect(values.has('/slashcmd')).toBe(false);
    expect(values.has('/not-a-command')).toBe(false);
    expect(values.has('#not-a-tag')).toBe(false);
    expect(values.has('[[NotALink]]')).toBe(false);
    expect(values.has('https://example.com')).toBe(false);
  });

  it('builds strict current-note n-gram table and skips non-prose blocks', () => {
    expect(NOTE_NGRAM_MIN_COUNT).toBe(3);
    expect(NOTE_NGRAM_MIN_SHARE).toBe(0.75);

    const note = [
      '---',
      'summary: ship to staging',
      '---',
      '```txt',
      'ship to staging',
      'ship to staging',
      'ship to staging',
      '```',
      '- deploy to production',
      '- deploy to production',
      '- deploy to production',
      'deploy to canary', // 3/4 = 0.75 -> accepted!
      'review the draft',
      'review the draft', // 2 < 3 -> rejected!
      'open the door',
      'open the door',
      'open the door',
      'open the window',
      'open the gate', // 3/5 = 0.6 < 0.75 -> rejected!
    ].join('\n');

    const table = buildNoteNgramTable(note);
    expect(table.bigrams.get('ship\0to')).toBeUndefined();
    expect(table.bigrams.get('deploy\0to')?.word).toBe('production');
    expect(table.bigrams.get('review\0the')).toBeUndefined();
    expect(table.bigrams.get('open\0the')).toBeUndefined();

    // Trailing space and leading space resolution
    const hSpace = createHarness({ doc: 'deploy to ', sources: { ngramTable: table } });
    expect(hSpace.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'ngram',
      remainder: 'production',
    });

    const hWord = createHarness({ doc: 'deploy to', sources: { ngramTable: table } });
    expect(hWord.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'ngram',
      remainder: ' production',
    });
  });

  it('boosts personal words from current note and ignores non-Latin/CJK dictionary tokens', () => {
    // Pad 200 dummy words so base ranks sit below personal-word scores (100 / count).
    const filler = Array.from({ length: 200 }, (_, i) => `fillerword${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}`);
    const baseWords = [...filler, 'telemetry', 'telegraph'];
    const personal = countNotePersonalWords('Check telegraph logs and telegraph metrics.');
    expect(personal.get('telegraph')).toBe(2);
    expect(personal.has('check')).toBe(false);

    const dict = buildWordDictionary(baseWords, personal);
    const hCap = createHarness({ doc: 'Telegr', sources: { wordDictionary: dict } });
    expect(hCap.getState().field(noteInlineCompletionStateField).active).toMatchObject({
      source: 'dictionary',
      remainder: 'aph',
    });

    // Non-Latin / CJK scripts gracefully produce no dictionary ghost and do not trigger dictionary load.
    for (const text of ['你好世界', 'こんにちは', 'café', '한국어']) {
      const h = createHarness({ doc: text, sources: { wordDictionary: dict } });
      const field = h.getState().field(noteInlineCompletionStateField);
      expect(field.active).toBeNull();
      expect(field.wantsDictionary).toBe(false);
    }

    // Plain 3+ ASCII word sets wantsDictionary = true.
    const hAscii = createHarness({ doc: 'hel', sources: {} });
    expect(hAscii.getState().field(noteInlineCompletionStateField).wantsDictionary).toBe(true);
  });

  it('respects enabled toggle, observer hooks, CRLF multiline accept, cache reuse, and zero fetch', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const onAccept = vi.fn();
      const onDismiss = vi.fn();
      const cache = createNoteLocalIndexCache();
      const words = ['refactoring'];
      const note = 'Start note';
      const notes1 = [makeNoteItem({ path: 'A.md', title: 'AlphaNote' })];
      const s1 = cache.update({ noteText: note, indexNotes: notes1, englishWords: words });
      // Changing only vault notes keeps the same wordDictionary and ngramTable references.
      const s2 = cache.update({
        noteText: note,
        indexNotes: [makeNoteItem({ path: 'B.md', title: 'BetaNote' })],
        englishWords: words,
      });
      expect(s2.wordDictionary).toBe(s1.wordDictionary);
      expect(s2.ngramTable).toBe(s1.ngramTable);
      expect(s2.vocabulary).not.toBe(s1.vocabulary);

      // Adding a single-occurrence word does not rebuild the 40k-word dictionary.
      const s3 = cache.update({
        noteText: 'Start note unique',
        indexNotes: notes1,
        englishWords: words,
      });
      expect(s3.wordDictionary).toBe(s1.wordDictionary);

      const h = createHarness({
        doc: 'Line 1\r\nRefact\r\nLine 3',
        anchor: 'Line 1\nRefact'.length,
        sources: s1,
        extraExtensions: [noteInlineCompletionObserverFacet.of({ onAccept, onDismiss })],
      });
      expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe('oring');

      // Disabling clears ghost and wantsDictionary.
      h.dispatch({ effects: setNoteInlineCompletionEnabledEffect.of(false) });
      expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();
      expect(h.getState().field(noteInlineCompletionStateField).wantsDictionary).toBe(false);

      // Re-enabling restores ghost; Escape fires onDismiss.
      h.dispatch({ effects: setNoteInlineCompletionEnabledEffect.of(true) });
      expect(dismissNoteInlineCompletion(h.view)).toBe(true);
      expect(onDismiss).toHaveBeenCalledTimes(1);

      // Multi-line model completion preserves CRLF on full accept and notifies onAccept.
      const hCrlf = createHarness({
        doc: 'Hello \r\nEnd',
        anchor: 6,
        observer: { onAccept },
      });
      hCrlf.dispatch({
        effects: setNoteModelCompletionEffect.of({
          baseText: 'Hello ',
          remainder: 'world\nagain',
          basePos: 6,
        }),
      });
      expect(acceptNoteInlineCompletion(hCrlf.view)).toBe(true);
      expect(serializeEditorDoc(hCrlf.getState())).toBe('Hello world\r\nagain\r\nEnd');
      expect(onAccept).toHaveBeenCalledWith(
        expect.objectContaining({ acceptedChunk: 'world\nagain', partial: false }),
      );

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes pure helpers stripLineMarkerPrefix and isNoteCursorSuppressed', () => {
    expect(stripLineMarkerPrefix('> - [ ] hello')).toBe('hello');
    expect(stripLineMarkerPrefix('  12. item ')).toBe('item ');
    expect(stripLineMarkerPrefix('### Heading')).toBe('Heading');
    expect(stripLineMarkerPrefix('#tag')).toBe('#tag');
    expect(stripLineMarkerPrefix('- [ ] ')).toBe('');

    const state = EditorState.create({ doc: 'Visit https://example.com/abc' });
    expect(isNoteCursorSuppressed(state.doc, state.doc.length)).toBe(true);
  });

  it('PA-313: emits surface="note" impressions, accepts, dismisses, typed-through, diverged, and batches via collector with zero requests per keystroke', async () => {
    vi.useFakeTimers();
    try {
      let now = 100_000;
      const sent: Array<{ body: { events: unknown[] }; keepalive?: boolean }> = [];
      const send = vi.fn(async (body: { events: unknown[] }, opts?: { keepalive?: boolean }) => {
        sent.push({ body, ...(opts?.keepalive ? { keepalive: true } : {}) });
      });
      const collector = new AutocompleteMetricsCollector({
        send,
        bindLifecycle: false,
      });

      const metricsHandle = createNoteInlineCompletionMetricsObserver({
        collector,
        device: 'desktop',
        now: () => now,
      });
      collector.registerTracker(metricsHandle.tracker);

      // Verify `noteInlineCompletionMetricsExtension` registers an observer on `noteInlineCompletionObserverFacet`.
      const extState = EditorState.create({
        doc: 'Hello',
        extensions: [noteInlineCompletionMetricsExtension({ collector })],
      });
      expect(extState.facet(noteInlineCompletionObserverFacet).length).toBeGreaterThanOrEqual(1);

      const sources: NoteInlineCompletionSources = {
        wordDictionary: buildWordDictionary(['refactoring', 'deployment']),
      };

      // Helper wrapping `createHarness` that also forwards state transitions to the facet observer
      // (since the Node-only test harness does not mount a DOM EditorView ViewPlugin).
      const createTrackedHarness = (doc: string, anchor?: number) => {
        const h = createHarness({
          doc,
          ...(anchor !== undefined ? { anchor } : {}),
          sources,
          extraExtensions: [noteInlineCompletionObserverFacet.of(metricsHandle.observer)],
        });
        const notify = () => {
          const st = h.getState();
          const field = st.field(noteInlineCompletionStateField);
          const pos = st.selection.main.head;
          const line = st.doc.lineAt(pos);
          metricsHandle.observer.onChange?.({
            active: field.active,
            linePrefix: line.text.slice(0, pos - line.from),
            pos,
            suppressed: field.suppressed,
            enabled: field.enabled,
            state: st,
          });
        };
        const origDispatch = h.dispatch.bind(h);
        h.dispatch = (spec) => {
          origDispatch(spec);
          notify();
        };
        return { h, notify };
      };

      // 1. Sub-300 ms flicker is dropped without emitting any event.
      const { h: h1, notify: notify1 } = createTrackedHarness('refact');
      notify1();
      expect(h1.getState().field(noteInlineCompletionStateField).active?.remainder).toBe('oring');
      now += 100;
      h1.dispatch({
        changes: { from: 6, to: 6, insert: 'z' },
        selection: EditorSelection.cursor(7),
      });
      expect(collector.pendingCount).toBe(0);
      expect(send).not.toHaveBeenCalled();

      // 2. >= 300 ms dwell snapshot on keepalive flush, then full accept sets `alreadyCountedShown: true`.
      const { h: h2, notify: notify2 } = createTrackedHarness('refact');
      notify2();
      now += AUTOCOMPLETE_SHOWN_DWELL_MS + 20;
      await collector.flush({ keepalive: true });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.keepalive).toBe(true);
      expect(sent[0]!.body.events).toEqual([
        expect.objectContaining({
          surface: 'note',
          source: 'dictionary',
          contextLevel: 'basic',
          outcome: 'shown',
          suggestionChars: 5,
          typedPrefixChars: 6,
        }),
      ]);
      expect((sent[0]!.body.events[0] as Record<string, unknown>).typedText).toBeUndefined();
      expect((sent[0]!.body.events[0] as Record<string, unknown>).suggestionText).toBeUndefined();

      now += 50;
      expect(acceptNoteInlineCompletion(h2.view)).toBe(true);
      notify2();
      expect(send).toHaveBeenCalledTimes(1); // still zero per-keystroke requests

      // 3. Model completion with `contextLevel: 'rich'`: partial accept then Escape dismiss.
      const { h: h3, notify: notify3 } = createTrackedHarness('Notes: ');
      notify3();
      h3.dispatch({
        effects: setNoteModelCompletionEffect.of({
          baseText: 'Notes: ',
          remainder: 'alpha beta',
          basePos: 7,
          requestId: 'req-note-1',
          modelId: 'mod-note',
          wireMode: 'chat-completions',
          latencyMs: 140,
          contextLevel: 'rich',
        }),
      });
      now += 40;
      expect(acceptNoteInlineCompletionWord(h3.view)).toBe(true);
      notify3();
      expect(h3.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(' beta');
      now += 40;
      expect(dismissNoteInlineCompletion(h3.view)).toBe(true);
      notify3();

      // 4. Typed-through and diverged (>= 300 ms).
      const { h: h4, notify: notify4 } = createTrackedHarness('depl');
      notify4();
      for (const ch of 'oyment') {
        now += 30;
        const pos = h4.getState().selection.main.head;
        h4.dispatch({ changes: { from: pos, to: pos, insert: ch }, selection: EditorSelection.cursor(pos + 1) });
      }
      expect(send).toHaveBeenCalledTimes(1); // zero requests during typing

      // 5. Jumping to a different line sharing the same prefix counts as `diverged`, not `typed_through`.
      const { h: h5, notify: notify5 } = createTrackedHarness('refact\nrefactoring', 6);
      notify5();
      now += AUTOCOMPLETE_SHOWN_DWELL_MS + 100;
      h5.dispatch({ selection: EditorSelection.cursor('refact\nrefactoring'.length) });

      // Periodic 30 s timer flushes the batched events in one call.
      await vi.advanceTimersByTimeAsync(AUTOCOMPLETE_METRICS_FLUSH_INTERVAL_MS);
      expect(sent).toHaveLength(2);
      const batch = sent[1]!.body.events as Array<Record<string, unknown>>;
      expect(batch.every((e) => e.surface === 'note')).toBe(true);
      expect(batch.map((e) => e.outcome)).toEqual([
        'accepted_full',
        'accepted_partial',
        'dismissed',
        'typed_through',
        'diverged',
      ]);
      expect(batch[0]).toMatchObject({ alreadyCountedShown: true, acceptedChars: 5 });
      expect(batch[1]).toMatchObject({
        source: 'model',
        requestId: 'req-note-1',
        modelId: 'mod-note',
        wireMode: 'chat-completions',
        contextLevel: 'rich',
        latencyMs: 140,
        acceptedChars: 5,
      });
      expect(batch[2]).toMatchObject({ source: 'model', contextLevel: 'rich' });
      expect(batch[3]).toMatchObject({ source: 'dictionary', typedThroughChars: 6 });
      expect(batch[4]).toMatchObject({ source: 'dictionary', outcome: 'diverged', typedThroughChars: 0 });

      metricsHandle.dispose();
      collector.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
