import { history, undo } from '@codemirror/commands';
import {
  EditorSelection,
  EditorState,
  type Extension,
  type TransactionSpec,
} from '@codemirror/state';
import { EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { buildCompletionVocabulary } from '../agent/vocabulary.js';
import {
  clearNoteDictationSpans,
  getCleanDictatedSpans,
  getDictatedSpans,
  getNoteDictationState,
  insertNoteDictationCommit,
  insertNoteDictationDelta,
  isNoteDictationActive,
  noteDictationExtension,
  setNoteDictationPartial,
  startNoteDictation,
  stopNoteDictation,
} from './cm-dictation.js';
import {
  noteInlineCompletionExtension,
  noteInlineCompletionStateField,
  setNoteModelCompletionEffect,
  type NoteInlineCompletionSources,
} from './cm-inline-completion.js';
import { createNoteModelCompletionHandler } from './cm-note-model-completion.js';
import { NoteModelCompletionController } from './note-model-autocomplete.js';

interface TestHarness {
  view: EditorView;
  getState: () => EditorState;
  dispatch: (spec: TransactionSpec) => void;
}

function createHarness(params: {
  doc: string;
  anchor?: number;
  inlineSources?: NoteInlineCompletionSources;
  extraExtensions?: Extension[];
}): TestHarness {
  let state = EditorState.create({
    doc: params.doc,
    selection: EditorSelection.cursor(params.anchor ?? params.doc.length),
    extensions: [
      history(),
      noteDictationExtension(),
      ...(params.inlineSources
        ? [
            noteInlineCompletionExtension({
              enabled: true,
              sources: params.inlineSources,
            }),
          ]
        : []),
      ...(params.extraExtensions ?? []),
    ],
  });

  const view = {
    get state() {
      return state;
    },
    get composing() {
      return false;
    },
    get hasFocus() {
      return true;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;

  return {
    view,
    getState: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state;
    },
  };
}

function collectWidgets(state: EditorState, view: EditorView): Array<{ pos: number; widget: WidgetType }> {
  const providers = state.facet(EditorView.decorations);
  const items: Array<{ pos: number; widget: WidgetType }> = [];
  for (const provider of providers) {
    const decoSet: DecorationSet = typeof provider === 'function' ? provider(view) : provider;
    const cursor = decoSet.iter();
    while (cursor.value) {
      const widget = cursor.value.spec.widget as WidgetType | undefined;
      if (widget) items.push({ pos: cursor.from, widget });
      cursor.next();
    }
  }
  return items;
}

describe('PA-318: cm-dictation CodeMirror 6 extension', () => {
  it('keeps the pinned anchor across edits elsewhere in the document without stealing user cursor', () => {
    const initial = 'Intro paragraph.\n\nDictation target:\n\nFooter notes.';
    const targetAnchor = initial.indexOf('\n\nFooter');
    const h = createHarness({ doc: initial, anchor: targetAnchor });

    const pinned = startNoteDictation(h.view);
    expect(pinned).toBe(targetAnchor);
    expect(isNoteDictationActive(h.getState())).toBe(true);

    // User moves cursor to top paragraph and edits it BEFORE the anchor.
    h.dispatch({
      selection: EditorSelection.cursor(5),
      changes: { from: 5, to: 5, insert: ' updated' },
    });
    expect(getNoteDictationState(h.getState())?.anchor).toBe(targetAnchor + ' updated'.length);

    // Incoming speech lands at the tracked anchor, NOT at the user's cursor in the intro paragraph.
    insertNoteDictationCommit(h.view, 'Spoken line here.');
    expect(h.getState().doc.toString()).toBe(
      'Intro updated paragraph.\n\nDictation target: Spoken line here.\n\nFooter notes.',
    );
    // User cursor stayed in the intro paragraph.
    expect(h.getState().selection.main.head).toBe(5);

    // User edits footer AFTER the anchor.
    const footerPos = h.getState().doc.toString().indexOf('Footer');
    h.dispatch({
      selection: EditorSelection.cursor(footerPos),
      changes: { from: footerPos, to: footerPos, insert: 'Extra ' },
    });

    // Next utterance still appends cleanly at the anchor after "Spoken line here."
    insertNoteDictationCommit(h.view, 'Second sentence.');
    expect(h.getState().doc.toString()).toBe(
      'Intro updated paragraph.\n\nDictation target: Spoken line here. Second sentence.\n\nExtra Footer notes.',
    );
  });

  it('uses zero-separator append for live_stt_grpc delta fragments vs space-merged commit via mergeDictatedText', () => {
    // 1. Zero-separator delta append
    const hDelta = createHarness({ doc: '', anchor: 0 });
    startNoteDictation(hDelta.view);
    insertNoteDictationDelta(hDelta.view, 'Hel');
    insertNoteDictationDelta(hDelta.view, 'lo');
    insertNoteDictationDelta(hDelta.view, ' world');
    insertNoteDictationDelta(hDelta.view, '!');
    expect(hDelta.getState().doc.toString()).toBe('Hello world!');

    // 2. Space-merged batch/realtime commit
    const hCommit = createHarness({ doc: 'Existing text', anchor: 13 });
    startNoteDictation(hCommit.view);
    insertNoteDictationCommit(hCommit.view, '  first sentence.  ');
    insertNoteDictationCommit(hCommit.view, 'Second sentence.');
    expect(hCommit.getState().doc.toString()).toBe(
      'Existing text first sentence. Second sentence.',
    );

    // 3. After a newline, commit does not insert a redundant leading space
    const hNewline = createHarness({ doc: '# Heading\n', anchor: 10 });
    startNoteDictation(hNewline.view);
    insertNoteDictationCommit(hNewline.view, 'Body text');
    expect(hNewline.getState().doc.toString()).toBe('# Heading\nBody text');
  });

  it('renders pulsing anchor widget and muted partial widget, clearing partial on commit and both on stop', () => {
    const h = createHarness({ doc: 'Hello', anchor: 5 });
    expect(collectWidgets(h.getState(), h.view)).toHaveLength(0);

    startNoteDictation(h.view);
    expect(collectWidgets(h.getState(), h.view)).toHaveLength(1); // anchor only

    setNoteDictationPartial(h.view, 'world');
    expect(getNoteDictationState(h.getState())?.partial).toBe('world');
    const withPartial = collectWidgets(h.getState(), h.view);
    expect(withPartial).toHaveLength(2); // partial + anchor at pos 5
    expect(withPartial.every((w) => w.pos === 5)).toBe(true);

    // Commit supersedes and clears partial immediately.
    insertNoteDictationCommit(h.view, 'world today');
    expect(getNoteDictationState(h.getState())?.partial).toBe('');
    expect(h.getState().doc.toString()).toBe('Hello world today');
    const afterCommit = collectWidgets(h.getState(), h.view);
    expect(afterCommit).toHaveLength(1);
    expect(afterCommit[0]!.pos).toBe('Hello world today'.length);

    // Stop clears all dictation widgets.
    stopNoteDictation(h.view);
    expect(collectWidgets(h.getState(), h.view)).toHaveLength(0);
  });

  it('tracks dictated spans, marks manually edited sub-ranges userEdited, and retains spans after stop for PA-319', () => {
    const h = createHarness({ doc: 'Header\n\n', anchor: 8 });
    startNoteDictation(h.view);

    insertNoteDictationDelta(h.view, 'The quick ');
    insertNoteDictationDelta(h.view, 'brown fox jumps');
    expect(h.getState().doc.toString()).toBe('Header\n\nThe quick brown fox jumps');

    // Consecutive non-edited dictation deltas coalesce cleanly into one span.
    let spans = getDictatedSpans(h.getState());
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ from: 8, to: 33, userEdited: false });

    // Edit OUTSIDE the dictated span (in Header) shifts span coordinates without marking userEdited.
    h.dispatch({ changes: { from: 0, to: 6, insert: 'My Header' } });
    spans = getDictatedSpans(h.getState());
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ from: 11, to: 36, userEdited: false });
    expect(h.getState().doc.sliceString(spans[0]!.from, spans[0]!.to)).toBe(
      'The quick brown fox jumps',
    );

    // User manually replaces "brown" inside the dictated span with "red".
    const brownStart = h.getState().doc.toString().indexOf('brown');
    h.dispatch({
      changes: { from: brownStart, to: brownStart + 'brown'.length, insert: 'red' },
    });

    spans = getDictatedSpans(h.getState());
    expect(spans.map((s) => ({
      text: h.getState().doc.sliceString(s.from, s.to),
      userEdited: s.userEdited,
    }))).toEqual([
      { text: 'The quick ', userEdited: false },
      { text: 'red', userEdited: true },
      { text: ' fox jumps', userEdited: false },
    ]);

    // Clean spans API for PA-319 excludes the userEdited sub-range.
    expect(
      getCleanDictatedSpans(h.getState()).map((s) => h.getState().doc.sliceString(s.from, s.to)),
    ).toEqual(['The quick ', ' fox jumps']);

    // Stopping retains spans so post-dictation PA-319 cleanup can read them.
    stopNoteDictation(h.view);
    expect(isNoteDictationActive(h.getState())).toBe(false);
    expect(getDictatedSpans(h.getState())).toHaveLength(3);

    // Explicit clear empties spans.
    clearNoteDictationSpans(h.view);
    expect(getDictatedSpans(h.getState())).toHaveLength(0);
  });

  it('suppresses PA-310/311 inline ghost-text autocomplete while dictation is active and restores afterward', () => {
    const vocab = buildCompletionVocabulary({
      symbols: ['KubernetesDeployment'],
    });
    const h = createHarness({
      doc: 'Deploy Kuber',
      anchor: 'Deploy Kuber'.length,
      inlineSources: { vocabulary: vocab },
    });

    // Before dictation: local inline ghost completion is active!
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      'netesDeployment',
    );

    // Starting dictation suppresses inline ghost immediately.
    startNoteDictation(h.view);
    const duringField = h.getState().field(noteInlineCompletionStateField);
    expect(duringField.dictating).toBe(true);
    expect(duringField.suppressed).toBe(true);
    expect(duringField.active).toBeNull();

    // Even injecting a model completion while dictating stays suppressed.
    h.dispatch({
      effects: setNoteModelCompletionEffect.of({
        baseText: 'Deploy Kuber',
        remainder: 'netes cluster',
        basePos: 12,
      }),
    });
    expect(h.getState().field(noteInlineCompletionStateField).active).toBeNull();

    // PA-311 model completion manual trigger refuses while dictating.
    const modelController = new NoteModelCompletionController();
    const completeNote = vi.fn();
    const modelHandler = createNoteModelCompletionHandler({
      controller: modelController,
      getConfig: () => ({
        vaultId: 'v1',
        relPath: 'note.md',
        enabled: true,
        autocompleteModelId: 'm-auto',
        globalMode: 'auto',
        vaultOverride: 'inherit',
      }),
      completeNote,
    });
    expect(modelHandler.triggerManual(h.view)).toBe(false);
    expect(completeNote).not.toHaveBeenCalled();

    // Stopping dictation restores inline ghost-text autocomplete.
    stopNoteDictation(h.view);
    expect(h.getState().field(noteInlineCompletionStateField).active?.remainder).toBe(
      'netesDeployment',
    );
  });

  it('allows clean Cmd/Ctrl+Z undo of dictated text without breaking the anchor', () => {
    const h = createHarness({ doc: 'Start: ', anchor: 7 });
    startNoteDictation(h.view);

    insertNoteDictationCommit(h.view, 'first mistake');
    expect(h.getState().doc.toString()).toBe('Start: first mistake');
    expect(getNoteDictationState(h.getState())?.anchor).toBe('Start: first mistake'.length);

    // Cmd/Ctrl+Z undoes the dictated text and maps anchor cleanly back to 7.
    expect(undo(h.view)).toBe(true);
    expect(h.getState().doc.toString()).toBe('Start: ');
    expect(isNoteDictationActive(h.getState())).toBe(true);
    expect(getNoteDictationState(h.getState())?.anchor).toBe(7);
    expect(getDictatedSpans(h.getState())).toHaveLength(0);

    // Continuing dictation inserts cleanly at the restored anchor.
    insertNoteDictationCommit(h.view, 'corrected text');
    expect(h.getState().doc.toString()).toBe('Start: corrected text');
    expect(getDictatedSpans(h.getState())).toHaveLength(1);
  });
});
