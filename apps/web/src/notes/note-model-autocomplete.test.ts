import {
  EditorSelection,
  EditorState,
  type Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { NoteCompletionRequest, NoteCompletionResponse, PlannerSettingsDto } from '@pocketagent/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCachedNoteAutocompleteContextLevel,
  getCachedNoteAutocompleteMode,
  loadAutocompleteModelId,
  resetAutocompleteModelCache,
  setCachedNoteAutocompleteContextLevel,
  setCachedNoteAutocompleteMode,
  subscribeNoteAutocompleteContextLevelChanged,
  subscribeNoteAutocompleteModeChanged,
} from '../agent/prompt-autocomplete.js';
import { buildCompletionVocabulary } from '../agent/vocabulary.js';
import {
  dismissNoteInlineCompletionEffect,
  noteInlineCompletionExtension,
  noteInlineCompletionStateField,
  setNoteInlineCompletionSourcesEffect,
  type NoteInlineCompletionSources,
} from './cm-inline-completion.js';
import {
  createNoteModelCompletionHandler,
  type NoteModelCompletionConfig,
} from './cm-note-model-completion.js';
import {
  NOTE_MODEL_COMPLETION_DEBOUNCE_MS,
  NOTE_MODEL_PREFIX_MAX_CHARS,
  NOTE_MODEL_SUFFIX_MAX_CHARS,
  NoteModelCompletionController,
  extractNoteCompletionContext,
  hasSufficientNoteLinePrefix,
  type NoteCursorSnapshot,
} from './note-model-autocomplete.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createEditorHarness(opts: {
  doc?: string;
  anchor?: number;
  config?: Partial<NoteModelCompletionConfig>;
  sources?: NoteInlineCompletionSources;
  completeNote?: (
    vaultId: string,
    body: NoteCompletionRequest,
    signal?: AbortSignal,
  ) => Promise<NoteCompletionResponse>;
}) {
  const controller = new NoteModelCompletionController();
  let hasFocus = true;
  let composing = false;
  const config: NoteModelCompletionConfig = {
    vaultId: 'vault-1',
    relPath: 'Notes/Plan.md',
    noteName: 'Plan.md',
    enabled: true,
    autocompleteModelId: 'mod-1',
    globalMode: 'auto',
    vaultOverride: 'inherit',
    device: 'desktop',
    ...opts.config,
  };
  const completeNote =
    opts.completeNote ??
    vi.fn(async () => ({ completion: 'smoothly.', latencyMs: 12, wireMode: 'chat-completions' as const }));

  const doc = opts.doc ?? '';
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(opts.anchor ?? doc.length),
    extensions: [
      noteInlineCompletionExtension({
        enabled: config.enabled,
        sources: opts.sources ?? {},
      }),
    ],
  });

  const handler = createNoteModelCompletionHandler({
    controller,
    getConfig: () => config,
    completeNote,
  });

  const view = {
    get state() {
      return state;
    },
    get hasFocus() {
      return hasFocus;
    },
    get composing() {
      return composing;
    },
    dispatch(spec: TransactionSpec) {
      const tr: Transaction = state.update(spec);
      const prevSel = state.selection;
      state = tr.state;
      handler.handleUpdate(view, {
        state,
        docChanged: tr.docChanged,
        selectionSet: tr.selection !== undefined && !prevSel.eq(tr.newSelection),
        focusChanged: false,
        transactions: [tr],
      });
    },
  } as unknown as EditorView;

  const setFocus = (next: boolean) => {
    if (next === hasFocus) return;
    hasFocus = next;
    handler.handleUpdate(view, {
      state,
      docChanged: false,
      selectionSet: false,
      focusChanged: true,
      transactions: [],
    });
  };

  const setComposing = (next: boolean) => {
    composing = next;
  };

  const typeText = (text: string) => {
    const pos = state.selection.main.head;
    view.dispatch({
      changes: { from: pos, to: pos, insert: text },
      selection: EditorSelection.cursor(pos + text.length),
      userEvent: 'input.type',
    });
  };

  const moveCursor = (pos: number) => {
    view.dispatch({ selection: EditorSelection.cursor(pos) });
  };

  const activeGhost = () => state.field(noteInlineCompletionStateField).active;

  return {
    view,
    controller,
    config,
    handler,
    completeNote,
    setFocus,
    setComposing,
    typeText,
    moveCursor,
    activeGhost,
    getState: () => state,
  };
}

describe('PA-311: note model autocomplete helpers & cache', () => {
  afterEach(() => {
    resetAutocompleteModelCache();
    vi.useRealTimers();
  });

  it('uses a calm default debounce in the 600-800 ms range', () => {
    expect(NOTE_MODEL_COMPLETION_DEBOUNCE_MS).toBeGreaterThanOrEqual(600);
    expect(NOTE_MODEL_COMPLETION_DEBOUNCE_MS).toBeLessThanOrEqual(800);
  });

  it('checks minimum line prefix length for Latin and CJK scripts', () => {
    expect(hasSufficientNoteLinePrefix('')).toBe(false);
    expect(hasSufficientNoteLinePrefix('   ')).toBe(false);
    expect(hasSufficientNoteLinePrefix('hello')).toBe(false);
    expect(hasSufficientNoteLinePrefix('hello ')).toBe(false);
    expect(hasSufficientNoteLinePrefix('hello!')).toBe(true);
    expect(hasSufficientNoteLinePrefix('We will')).toBe(true);
    expect(hasSufficientNoteLinePrefix('今天')).toBe(false);
    expect(hasSufficientNoteLinePrefix('今天去')).toBe(true);
    expect(hasSufficientNoteLinePrefix('日本語')).toBe(true);
  });

  it('extracts bounded active-note context (skipping frontmatter, keeping heading chain)', () => {
    const noteText = [
      '---',
      'title: Secret FM',
      'tags: [work]',
      '---',
      '# Project Alpha',
      '## Architecture',
      'Intro text.',
      '### Storage',
      'We chose SQLite because it is fast.',
    ].join('\n');
    const pos = noteText.indexOf('because') + 'because '.length;
    const ctx = extractNoteCompletionContext({
      noteText,
      pos,
      notePath: 'work/Project Alpha.md',
    });
    expect(ctx.title).toBe('Project Alpha');
    expect(ctx.headings).toEqual(['Project Alpha', 'Architecture', 'Storage']);
    expect(ctx.prefix).not.toContain('Secret FM');
    expect(ctx.prefix.endsWith('We chose SQLite because ')).toBe(true);
    expect(ctx.suffix).toBe('it is fast.');

    const huge = 'a'.repeat(NOTE_MODEL_PREFIX_MAX_CHARS + 500) + 'b'.repeat(NOTE_MODEL_SUFFIX_MAX_CHARS + 500);
    const bounded = extractNoteCompletionContext({
      noteText: huge,
      pos: NOTE_MODEL_PREFIX_MAX_CHARS + 500,
      notePath: 'big.md',
    });
    expect(bounded.prefix.length).toBe(NOTE_MODEL_PREFIX_MAX_CHARS);
    expect(bounded.suffix.length).toBe(NOTE_MODEL_SUFFIX_MAX_CHARS);
  });

  it('caches noteAutocompleteMode per host and notifies subscribers', async () => {
    expect(getCachedNoteAutocompleteMode('h1')).toBe('off');
    expect(getCachedNoteAutocompleteContextLevel('h1')).toBe('basic');
    const events: Array<[string, string]> = [];
    const ctxEvents: Array<[string, string]> = [];
    const unsub = subscribeNoteAutocompleteModeChanged((host, mode) => events.push([host, mode]));
    const unsubCtx = subscribeNoteAutocompleteContextLevelChanged((host, level) =>
      ctxEvents.push([host, level]),
    );

    setCachedNoteAutocompleteMode('h1', 'manual');
    setCachedNoteAutocompleteContextLevel('h1', 'rich');
    expect(getCachedNoteAutocompleteMode('h1')).toBe('manual');
    expect(getCachedNoteAutocompleteContextLevel('h1')).toBe('rich');
    expect(events).toEqual([['h1', 'manual']]);
    expect(ctxEvents).toEqual([['h1', 'rich']]);

    await loadAutocompleteModelId(
      {
        getPlannerSettings: async () =>
          ({
            autocompleteModelId: 'm-1',
            autocompleteLogText: false,
            autocompleteContextLevel: 'basic',
            noteAutocompleteMode: 'auto',
            noteAutocompleteContextLevel: 'rich',
          }) as PlannerSettingsDto,
      },
      'h2',
    );
    expect(getCachedNoteAutocompleteMode('h2')).toBe('auto');
    expect(getCachedNoteAutocompleteContextLevel('h2')).toBe('rich');
    expect(events).toEqual([
      ['h1', 'manual'],
      ['h2', 'auto'],
    ]);
    expect(ctxEvents).toEqual([
      ['h1', 'rich'],
      ['h2', 'rich'],
    ]);
    unsub();
    unsubCtx();
  });
});

describe('PA-311: NoteModelCompletionController & CM6 cadence', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the 700 ms debounce and resets on rapid edits', async () => {
    vi.useFakeTimers();
    const completeNote = vi.fn(async () => ({
      completion: 'without issues.',
      latencyMs: 10,
      wireMode: 'chat-completions' as const,
    }));
    const h = createEditorHarness({ doc: 'The migration ', completeNote });

    h.typeText('proceeded ');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS - 1);
    expect(completeNote).not.toHaveBeenCalled();

    // Another keystroke resets the debounce timer
    h.typeText('calmly ');
    await vi.advanceTimersByTimeAsync(400);
    expect(completeNote).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS - 400);
    expect(completeNote).toHaveBeenCalledTimes(1);
    expect(h.activeGhost()).toMatchObject({
      source: 'model',
      remainder: 'without issues.',
    });
  });

  it('enforces single-in-flight cancellation on keystroke, cursor move, blur, and destroy', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const defs: Array<ReturnType<typeof deferred<NoteCompletionResponse>>> = [];
    const completeNote = vi.fn((_vid: string, _body: NoteCompletionRequest, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      const d = deferred<NoteCompletionResponse>();
      defs.push(d);
      return d.promise;
    });
    const h = createEditorHarness({ doc: 'Testing cancellation ', completeNote });

    // 1. Keystroke cancels in-flight request
    h.typeText('one ');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    expect(completeNote).toHaveBeenCalledTimes(1);
    expect(h.controller.inFlightCount).toBe(1);
    expect(signals[0]!.aborted).toBe(false);

    h.typeText('x');
    expect(signals[0]!.aborted).toBe(true);
    expect(h.controller.inFlightCount).toBe(0);

    // 2. Cursor move cancels in-flight request and does NOT schedule a new one
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    expect(completeNote).toHaveBeenCalledTimes(2);
    h.moveCursor(5);
    expect(signals[1]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS * 2);
    expect(completeNote).toHaveBeenCalledTimes(2);

    // 3. Blur cancels in-flight request
    h.moveCursor(h.getState().doc.length);
    h.typeText(' more');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    expect(completeNote).toHaveBeenCalledTimes(3);
    h.setFocus(false);
    expect(signals[2]!.aborted).toBe(true);
    expect(h.controller.inFlightCount).toBe(0);

    // 4. Destroy cancels in-flight request
    h.setFocus(true);
    // Warmup may have fired on focus; cancel happens when next completion runs
    h.typeText(' end');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    const lastSig = signals[signals.length - 1]!;
    expect(lastSig.aborted).toBe(false);
    h.handler.destroy();
    expect(lastSig.aborted).toBe(true);
    expect(h.controller.inFlightCount).toBe(0);
  });

  it('supports manual-trigger-only mode (zero automatic requests or warmups; Alt+\\ fires immediately)', async () => {
    vi.useFakeTimers();
    const completeNote = vi.fn(async () => ({
      completion: 'on demand.',
      latencyMs: 8,
      wireMode: 'chat-completions' as const,
    }));
    const h = createEditorHarness({
      doc: 'Writing manually ',
      config: { globalMode: 'manual' },
      completeNote,
    });

    h.setFocus(false);
    h.setFocus(true);
    h.typeText('now ');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS * 3);
    expect(completeNote).not.toHaveBeenCalled();

    // Even after dismissing, explicit Alt+\ triggers immediately and shows the ghost
    h.view.dispatch({ effects: dismissNoteInlineCompletionEffect.of(undefined) });
    const handled = h.handler.triggerManual(h.view);
    expect(handled).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(completeNote).toHaveBeenCalledTimes(1);
    expect(h.activeGhost()).toMatchObject({ source: 'model', remainder: 'on demand.' });
  });

  it('suppresses model calls when Phase 1 local sources produce a ghost', async () => {
    vi.useFakeTimers();
    const completeNote = vi.fn(async () => ({
      completion: 'from model',
      latencyMs: 5,
      wireMode: 'chat-completions' as const,
    }));
    const vocab = buildCompletionVocabulary({ symbols: ['KubernetesCluster'] });
    const h = createEditorHarness({
      doc: 'Deploy to ',
      sources: { vocabulary: vocab },
      completeNote,
    });

    // Local vocabulary ghost is active -> zero model calls on auto OR manual
    h.typeText('Kuber');
    expect(h.activeGhost()?.source).toBe('vocabulary');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS * 2);
    expect(completeNote).not.toHaveBeenCalled();
    expect(h.handler.triggerManual(h.view)).toBe(false);
    expect(completeNote).not.toHaveBeenCalled();

    // If a local ghost appears mid-debounce (e.g. after 250 ms local index rebuild), cancel model timer!
    const h2 = createEditorHarness({ doc: 'Deploy to ', sources: {}, completeNote });
    h2.typeText('Kuber');
    expect(h2.controller.hasPendingTimer).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    h2.view.dispatch({ effects: setNoteInlineCompletionSourcesEffect.of({ vocabulary: vocab }) });
    expect(h2.activeGhost()?.source).toBe('vocabulary');
    expect(h2.controller.hasPendingTimer).toBe(false);
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    expect(completeNote).not.toHaveBeenCalled();
  });

  it('makes zero requests when disabled globally, per vault, per browser, or when model is unset', async () => {
    vi.useFakeTimers();
    const cases: Array<Partial<NoteModelCompletionConfig>> = [
      { enabled: false, globalMode: 'auto', autocompleteModelId: 'm-1' },
      { enabled: true, globalMode: 'auto', autocompleteModelId: null },
      { enabled: true, globalMode: 'off', vaultOverride: 'inherit', autocompleteModelId: 'm-1' },
      { enabled: true, globalMode: 'off', vaultOverride: 'on', autocompleteModelId: 'm-1' },
      { enabled: true, globalMode: 'auto', vaultOverride: 'off', autocompleteModelId: 'm-1' },
      { enabled: true, globalMode: 'manual', vaultOverride: 'off', autocompleteModelId: 'm-1' },
    ];
    for (const cfg of cases) {
      const completeNote = vi.fn(async () => ({
        completion: 'nope',
        latencyMs: 1,
        wireMode: 'chat-completions' as const,
      }));
      const h = createEditorHarness({ doc: 'Some text ', config: cfg, completeNote });
      h.setFocus(false);
      h.setFocus(true);
      h.typeText('more ');
      await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS * 2);
      expect(h.handler.triggerManual(h.view)).toBe(false);
      expect(completeNote).not.toHaveBeenCalled();
    }
  });

  it('discards stale responses across line/note changes while keeping a valid continuation alive when typing into it', async () => {
    vi.useFakeTimers();
    const ctrl = new NoteModelCompletionController();
    const baseCursor: NoteCursorSnapshot = {
      vaultId: 'v1',
      relPath: 'a.md',
      lineNumber: 2,
      pos: 20,
      linePrefix: 'We should ',
    };

    // 1. User types into the predicted suffix before an uncancelled response resolves -> kept!
    ctrl.setLatestCursor(baseCursor);
    const d1 = deferred<NoteCompletionResponse>();
    const onResult1 = vi.fn();
    ctrl.scheduleCompletion({
      cursor: baseCursor,
      debounceMs: 0,
      buildContext: () => ({ prefix: baseCursor.linePrefix, suffix: '', title: 'a', headings: [] }),
      completeNote: () => d1.promise,
      onResult: onResult1,
    });
    ctrl.setLatestCursor({ ...baseCursor, pos: 23, linePrefix: 'We should mig' });
    d1.resolve({ completion: 'migrate soon.', latencyMs: 5, wireMode: 'chat-completions' });
    await Promise.resolve();
    await Promise.resolve();
    expect(onResult1).toHaveBeenCalledWith(
      expect.objectContaining({ baseText: 'We should ', remainder: 'migrate soon.', basePos: 20 }),
    );

    // 2. User switches to a different line -> discarded!
    ctrl.setLatestCursor(baseCursor);
    const d2 = deferred<NoteCompletionResponse>();
    const onResult2 = vi.fn();
    ctrl.scheduleCompletion({
      cursor: baseCursor,
      debounceMs: 0,
      buildContext: () => ({ prefix: baseCursor.linePrefix, suffix: '', title: 'a', headings: [] }),
      completeNote: () => d2.promise,
      onResult: onResult2,
    });
    ctrl.setLatestCursor({ ...baseCursor, lineNumber: 3 });
    d2.resolve({ completion: 'migrate soon.', latencyMs: 5, wireMode: 'chat-completions' });
    await Promise.resolve();
    await Promise.resolve();
    expect(onResult2).not.toHaveBeenCalled();

    // 3. User switches to a different note -> discarded!
    ctrl.setLatestCursor(baseCursor);
    const d3 = deferred<NoteCompletionResponse>();
    const onResult3 = vi.fn();
    ctrl.scheduleCompletion({
      cursor: baseCursor,
      debounceMs: 0,
      buildContext: () => ({ prefix: baseCursor.linePrefix, suffix: '', title: 'a', headings: [] }),
      completeNote: () => d3.promise,
      onResult: onResult3,
    });
    ctrl.setLatestCursor({ ...baseCursor, relPath: 'b.md' });
    d3.resolve({ completion: 'migrate soon.', latencyMs: 5, wireMode: 'chat-completions' });
    await Promise.resolve();
    await Promise.resolve();
    expect(onResult3).not.toHaveBeenCalled();

    // 4. Inside CM6 harness: typing into an active model ghost keeps it alive with zero extra calls
    const completeNote = vi.fn(async () => ({
      completion: 'migrate soon.',
      latencyMs: 5,
      wireMode: 'chat-completions' as const,
    }));
    const h = createEditorHarness({ doc: 'We ', completeNote });
    h.typeText('should ');
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS);
    expect(h.activeGhost()).toMatchObject({ source: 'model', remainder: 'migrate soon.' });
    h.typeText('mig');
    expect(h.activeGhost()).toMatchObject({ source: 'model', remainder: 'rate soon.' });
    await vi.advanceTimersByTimeAsync(NOTE_MODEL_COMPLETION_DEBOUNCE_MS * 2);
    expect(completeNote).toHaveBeenCalledTimes(1);
  });
});
