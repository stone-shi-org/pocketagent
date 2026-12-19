import {
  Annotation,
  EditorSelection,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { mergeDictatedText } from './capture-pref.js';

/**
 * PA-318 (Epic PA-315 Phase 2): CodeMirror 6 hands-free dictation extension.
 *
 * Responsibilities:
 * - Tracks a pinned insertion `anchor` via `ChangeDesc.mapPos` so edits the
 *   user makes elsewhere in the document never displace where incoming speech
 *   lands, and `Cmd/Ctrl+Z` undo cleanly moves the anchor without breaking it.
 * - Inserts `live_stt_grpc` `delta` fragments with zero separator (preserving
 *   leading spaces verbatim) and whole `commit` utterances (`openai_realtime`
 *   / batch VAD) with smart boundary spacing via `mergeDictatedText`.
 * - Renders a subtle pulsing anchor caret/badge at `anchor` and an inline
 *   muted `Decoration.widget` for `partial` preview text (cleared as soon as
 *   a `commit`, `delta`, or `stop` supersedes it).
 * - Tracks every character range inserted during the dictation session as
 *   `DictatedSpan`s mapped through `tr.changes`, marking any manually edited
 *   sub-range `userEdited: true` so Phase 3 LLM cleanup (PA-319) has exact,
 *   edit-safe boundaries. Spans survive `stopNoteDictation` until cleared or a
 *   new session starts.
 *
 * Epic PA-315 invariant: dictated text lives solely in the CM6 document /
 * in-memory state — never logged or persisted to localStorage.
 */

export interface DictatedSpan {
  /** Monotonic identifier within the current dictation session. */
  id: number;
  /** Inclusive start document offset. */
  from: number;
  /** Exclusive end document offset (`to > from`). */
  to: number;
  /** True when manual (non-dictation) user edits modified this sub-range. */
  userEdited: boolean;
}

export interface NoteDictationEditorState {
  active: boolean;
  /** Tracked insertion offset mapped across all document edits (`null` while inactive). */
  anchor: number | null;
  /** Unstable inline preview text rendered at `anchor` (empty when none). */
  partial: string;
  /**
   * Sorted, non-overlapping spans inserted during the current (or most recently
   * finished) dictation session. Retained after `stopNoteDictationEffect` so
   * PA-319 post-dictation cleanup can inspect edit-safe boundaries.
   */
  spans: readonly DictatedSpan[];
  nextSpanId: number;
}

/** Marks transactions originated by incoming dictation text (`delta` vs `commit`). */
export const noteDictationTransactionAnnotation = Annotation.define<'delta' | 'commit'>();

export const startNoteDictationEffect = StateEffect.define<{
  anchor?: number;
  preserveSpans?: boolean;
}>();
export const stopNoteDictationEffect = StateEffect.define<void>();
export const setNoteDictationPartialEffect = StateEffect.define<string>();
export const clearNoteDictationSpansEffect = StateEffect.define<void>();
export const moveNoteDictationAnchorEffect = StateEffect.define<number>();

// ---- Pure insertion & span-mapping helpers ----------------------------------

function clampPos(pos: number, docLength: number): number {
  return Math.max(0, Math.min(pos, docLength));
}

/**
 * Computes the exact string to insert at `anchor` for a finalized `commit`
 * utterance (`openai_realtime` / batch VAD), applying `mergeDictatedText`
 * against the character immediately preceding `anchor` so boundary whitespace
 * is clean without altering surrounding prose.
 */
export function computeCommitInsertion(doc: Text, anchor: number, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return '';
  const clamped = clampPos(anchor, doc.length);
  const prevChar = clamped > 0 ? doc.sliceString(clamped - 1, clamped) : '';
  const merged = mergeDictatedText(prevChar, clean);
  return merged.slice(prevChar.length);
}

interface AtomicChange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

function collectAtomicChanges(changes: ChangeDesc): AtomicChange[] {
  const list: AtomicChange[] = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    list.push({ fromA, toA, fromB, toB });
  });
  return list;
}

function coalesceSpans(raw: DictatedSpan[], docLength: number): DictatedSpan[] {
  const valid = raw
    .map((s) => ({
      ...s,
      from: clampPos(s.from, docLength),
      to: clampPos(s.to, docLength),
    }))
    .filter((s) => s.to > s.from)
    .sort((a, b) => a.from - b.from || a.to - b.to);

  const out: DictatedSpan[] = [];
  for (let i = 0; i < valid.length; i++) {
    const cur = valid[i]!;
    const prev = out[out.length - 1];
    if (!prev) {
      out.push(cur);
      continue;
    }
    if (cur.from <= prev.to && cur.userEdited === prev.userEdited) {
      if (cur.to > prev.to) prev.to = cur.to;
      continue;
    }
    if (cur.from < prev.to && cur.userEdited !== prev.userEdited) {
      // Overlap between edited and non-edited pieces: edited wins on the overlap.
      if (cur.userEdited) {
        prev.to = cur.from;
        if (prev.to <= prev.from) out.pop();
        out.push(cur);
      } else {
        const trimmedFrom = prev.to;
        if (cur.to > trimmedFrom) {
          out.push({ ...cur, from: trimmedFrom });
        }
      }
      continue;
    }
    out.push(cur);
  }
  return out;
}

/**
 * Maps `DictatedSpan`s across a CodeMirror `ChangeDesc`.
 *
 * - For dictation transactions (`isDictation === true`), existing spans are
 *   mapped cleanly (splitting if an insertion lands inside one) and the newly
 *   inserted range(s) are recorded as `userEdited: false`, coalescing adjacent
 *   non-edited dictation spans.
 * - For manual transactions (`isDictation === false`), untouched portions of
 *   each span stay `userEdited: false` while any inserted/replaced sub-range
 *   overlapping a span is isolated and marked `userEdited: true` (and a partial
 *   pure deletion strictly inside a span marks the affected span `userEdited: true`).
 *   Full deletion / undo of a span drops it cleanly.
 */
export function mapDictatedSpans(
  spans: readonly DictatedSpan[],
  changes: ChangeDesc,
  isDictation: boolean,
  startNextId: number,
): { spans: DictatedSpan[]; nextSpanId: number } {
  const atomic = collectAtomicChanges(changes);
  if (atomic.length === 0) {
    return { spans: [...spans], nextSpanId: startNextId };
  }

  let nextId = startNextId;
  const docLength = changes.newLength;

  if (isDictation) {
    const mapped: DictatedSpan[] = [];

    for (let i = 0; i < spans.length; i++) {
      const span = spans[i]!;
      let cursorA = span.from;
      let touched = false;

      for (let j = 0; j < atomic.length; j++) {
        const c = atomic[j]!;
        const intersects =
          (c.fromA < span.to && c.toA > span.from) ||
          (c.fromA === c.toA && c.fromA > span.from && c.fromA < span.to);
        if (!intersects) continue;

        if (!touched) {
          touched = true;
        }
        if (c.fromA > cursorA) {
          const leftFrom = changes.mapPos(cursorA, 1);
          if (c.fromB > leftFrom) {
            mapped.push({
              id: nextId++,
              from: leftFrom,
              to: c.fromB,
              userEdited: span.userEdited,
            });
          }
        }
        cursorA = Math.max(cursorA, c.toA);
      }

      if (!touched) {
        const newFrom = changes.mapPos(span.from, 1);
        const newTo = changes.mapPos(span.to, -1);
        if (newTo > newFrom) {
          mapped.push({
            id: span.id,
            from: newFrom,
            to: newTo,
            userEdited: span.userEdited,
          });
        }
      } else if (cursorA < span.to) {
        const rightFrom = changes.mapPos(cursorA, 1);
        const rightTo = changes.mapPos(span.to, -1);
        if (rightTo > rightFrom) {
          mapped.push({
            id: nextId++,
            from: rightFrom,
            to: rightTo,
            userEdited: span.userEdited,
          });
        }
      }
    }

    for (let j = 0; j < atomic.length; j++) {
      const c = atomic[j]!;
      if (c.toB > c.fromB) {
        mapped.push({
          id: nextId++,
          from: c.fromB,
          to: c.toB,
          userEdited: false,
        });
      }
    }

    return { spans: coalesceSpans(mapped, docLength), nextSpanId: nextId };
  }

  // Manual (non-dictation) edit
  const mapped: DictatedSpan[] = [];
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const overlapping: AtomicChange[] = [];

    for (let j = 0; j < atomic.length; j++) {
      const c = atomic[j]!;
      const isPureInsert = c.fromA === c.toA;
      if (isPureInsert) {
        const strictlyInside = c.fromA > span.from && c.fromA < span.to;
        // Extend an already-edited sub-range when the user keeps typing right at its edge.
        const edgeOfEdited =
          span.userEdited && (c.fromA === span.to || c.fromA === span.from);
        if (strictlyInside || edgeOfEdited) {
          overlapping.push(c);
        }
      } else if (c.fromA < span.to && c.toA > span.from) {
        overlapping.push(c);
      }
    }

    if (overlapping.length === 0) {
      const newFrom = changes.mapPos(span.from, 1);
      const newTo = changes.mapPos(span.to, -1);
      if (newTo > newFrom) {
        mapped.push({
          id: span.id,
          from: newFrom,
          to: newTo,
          userEdited: span.userEdited,
        });
      }
      continue;
    }

    const spanPieces: DictatedSpan[] = [];
    let cursorA = span.from;
    let lastChange: AtomicChange | null = null;
    let hadPartialPureDelete = false;

    for (let j = 0; j < overlapping.length; j++) {
      const c = overlapping[j]!;
      if (c.fromA > cursorA) {
        const leftFrom = lastChange ? lastChange.toB : changes.mapPos(cursorA, 1);
        const leftTo = c.fromB;
        if (leftTo > leftFrom) {
          spanPieces.push({
            id: nextId++,
            from: leftFrom,
            to: leftTo,
            userEdited: span.userEdited,
          });
        }
      }

      if (c.toB > c.fromB) {
        spanPieces.push({
          id: nextId++,
          from: c.fromB,
          to: c.toB,
          userEdited: true,
        });
      } else if (c.fromA < span.to && c.toA > span.from) {
        hadPartialPureDelete = true;
      }

      cursorA = Math.max(cursorA, c.toA);
      lastChange = c;
    }

    if (cursorA < span.to) {
      const rightFrom = lastChange ? lastChange.toB : changes.mapPos(cursorA, 1);
      const rightTo = changes.mapPos(span.to, -1);
      if (rightTo > rightFrom) {
        spanPieces.push({
          id: nextId++,
          from: rightFrom,
          to: rightTo,
          userEdited: span.userEdited,
        });
      }
    }

    if (hadPartialPureDelete && spanPieces.length > 0) {
      for (const piece of spanPieces) {
        piece.userEdited = true;
      }
    }

    for (const piece of spanPieces) {
      mapped.push(piece);
    }
  }

  return { spans: coalesceSpans(mapped, docLength), nextSpanId: nextId };
}

// ---- Visual widgets & decorations -------------------------------------------

class DictationAnchorWidget extends WidgetType {
  override eq(other: WidgetType): boolean {
    return other instanceof DictationAnchorWidget;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-note-dictation-anchor';
    span.setAttribute('aria-hidden', 'true');
    span.setAttribute('data-testid', 'note-dictation-anchor');
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class DictationPartialWidget extends WidgetType {
  constructor(private readonly text: string) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return other instanceof DictationPartialWidget && other.text === this.text;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-note-dictation-partial';
    span.setAttribute('aria-hidden', 'true');
    span.setAttribute('data-testid', 'note-dictation-partial');
    span.textContent = this.text;
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDictationDecorations(
  fieldState: NoteDictationEditorState,
  doc: Text,
): DecorationSet {
  if (!fieldState.active || fieldState.anchor === null) {
    return Decoration.none;
  }
  const anchor = clampPos(fieldState.anchor, doc.length);
  const widgets = [];
  if (fieldState.partial.length > 0) {
    const displayPartial = computeCommitInsertion(doc, anchor, fieldState.partial);
    if (displayPartial.length > 0) {
      widgets.push(
        Decoration.widget({
          widget: new DictationPartialWidget(displayPartial),
          side: 1,
        }).range(anchor),
      );
    }
  }
  widgets.push(
    Decoration.widget({
      widget: new DictationAnchorWidget(),
      side: 2,
    }).range(anchor),
  );
  return Decoration.set(widgets, true);
}

// ---- StateField -------------------------------------------------------------

const INITIAL_STATE: NoteDictationEditorState = {
  active: false,
  anchor: null,
  partial: '',
  spans: [],
  nextSpanId: 1,
};

function updateDictationState(
  value: NoteDictationEditorState,
  tr: Transaction,
): NoteDictationEditorState {
  let active = value.active;
  let anchor = value.anchor;
  let partial = value.partial;
  let spans = value.spans;
  let nextSpanId = value.nextSpanId;
  let changed = false;

  const dictationKind = tr.annotation(noteDictationTransactionAnnotation);
  const isDictationTx = dictationKind !== undefined;

  if (tr.docChanged) {
    if (anchor !== null) {
      // Bias +1 so incoming dictation advances the anchor to the end of inserted
      // text, edits before the anchor shift it forward, and edits elsewhere keep
      // the anchor pinned at the exact logical spot (including across Cmd/Ctrl+Z).
      anchor = clampPos(tr.changes.mapPos(anchor, 1), tr.state.doc.length);
    }
    if (spans.length > 0 || isDictationTx) {
      const mapped = mapDictatedSpans(spans, tr.changes, isDictationTx, nextSpanId);
      spans = mapped.spans;
      nextSpanId = mapped.nextSpanId;
    }
    if (isDictationTx && partial.length > 0) {
      partial = '';
    }
    changed = true;
  }

  for (const effect of tr.effects) {
    if (effect.is(startNoteDictationEffect)) {
      const requested = effect.value.anchor ?? tr.state.selection.main.head;
      active = true;
      anchor = clampPos(requested, tr.state.doc.length);
      partial = '';
      if (!effect.value.preserveSpans) {
        spans = [];
        nextSpanId = 1;
      }
      changed = true;
    } else if (effect.is(stopNoteDictationEffect)) {
      active = false;
      anchor = null;
      partial = '';
      changed = true;
    } else if (effect.is(setNoteDictationPartialEffect)) {
      if (active) {
        partial = effect.value;
        changed = true;
      }
    } else if (effect.is(clearNoteDictationSpansEffect)) {
      if (spans.length > 0) {
        spans = [];
        nextSpanId = 1;
        changed = true;
      }
    } else if (effect.is(moveNoteDictationAnchorEffect)) {
      if (active) {
        anchor = clampPos(effect.value, tr.state.doc.length);
        changed = true;
      }
    }
  }

  if (!changed) return value;
  return { active, anchor, partial, spans, nextSpanId };
}

export const noteDictationStateField = StateField.define<NoteDictationEditorState>({
  create() {
    return INITIAL_STATE;
  },
  update: updateDictationState,
  provide: (field) =>
    EditorView.decorations.compute([field], (state) =>
      buildDictationDecorations(state.field(field), state.doc),
    ),
});

export function noteDictationExtension(): Extension {
  return noteDictationStateField;
}

// ---- Public read API (consumed by cm-inline-completion & PA-319) ------------

export function getNoteDictationState(state: EditorState): NoteDictationEditorState | null {
  return state.field(noteDictationStateField, false) ?? null;
}

export function isNoteDictationActive(state: EditorState): boolean {
  return state.field(noteDictationStateField, false)?.active === true;
}

/** Returns all tracked dictated spans (including manually edited sub-ranges) for PA-319. */
export function getDictatedSpans(state: EditorState): readonly DictatedSpan[] {
  return state.field(noteDictationStateField, false)?.spans ?? [];
}

/** Returns only untouched (`userEdited === false`) dictated spans ready for PA-319 cleanup. */
export function getCleanDictatedSpans(state: EditorState): readonly DictatedSpan[] {
  const spans = state.field(noteDictationStateField, false)?.spans;
  if (!spans || spans.length === 0) return [];
  return spans.filter((s) => !s.userEdited);
}

// ---- Imperative view helpers ------------------------------------------------

/**
 * Starts dictation, pinning the tracked insertion anchor at `opts.anchor` or
 * the current selection head. Returns the clamped anchor offset.
 */
export function startNoteDictation(
  view: EditorView,
  opts: { anchor?: number; preserveSpans?: boolean } = {},
): number {
  const targetAnchor = clampPos(
    opts.anchor ?? view.state.selection.main.head,
    view.state.doc.length,
  );
  view.dispatch({
    effects: startNoteDictationEffect.of({
      anchor: targetAnchor,
      ...(opts.preserveSpans !== undefined ? { preserveSpans: opts.preserveSpans } : {}),
    }),
  });
  return view.state.field(noteDictationStateField, false)?.anchor ?? targetAnchor;
}

/** Stops dictation, clearing the anchor and any partial preview while retaining `spans` for PA-319. */
export function stopNoteDictation(view: EditorView): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || !cur.active) return;
  view.dispatch({
    effects: stopNoteDictationEffect.of(undefined),
  });
}

/** Updates the inline muted `partial` preview widget at the dictation anchor. */
export function setNoteDictationPartial(view: EditorView, text: string): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || !cur.active) return;
  if (cur.partial === text) return;
  view.dispatch({
    effects: setNoteDictationPartialEffect.of(text),
  });
}

/** Clears tracked dictated spans (e.g. after PA-319 cleanup completes). */
export function clearNoteDictationSpans(view: EditorView): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || cur.spans.length === 0) return;
  view.dispatch({
    effects: clearNoteDictationSpansEffect.of(undefined),
  });
}

function dispatchDictationInsert(
  view: EditorView,
  kind: 'delta' | 'commit',
  rawText: string,
): boolean {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || !cur.active || cur.anchor === null) return false;

  const anchor = clampPos(cur.anchor, view.state.doc.length);
  const inserted =
    kind === 'delta' ? rawText : computeCommitInsertion(view.state.doc, anchor, rawText);

  if (inserted.length === 0) {
    if (cur.partial.length > 0) {
      view.dispatch({ effects: setNoteDictationPartialEffect.of('') });
    }
    return false;
  }

  const insertDoc =
    inserted.includes('\n') || inserted.includes('\r')
      ? Text.of(inserted.split(/\r\n?|\n/))
      : inserted;
  const insertLen = typeof insertDoc === 'string' ? insertDoc.length : insertDoc.length;

  // Keep the user's cursor following the dictation anchor ONLY when it was
  // already resting at the anchor — never steal their caret if they moved to
  // edit another paragraph mid-dictation.
  const sel = view.state.selection;
  const cursorWasAtAnchor =
    sel.ranges.length === 1 && sel.main.empty && sel.main.head === anchor;

  view.dispatch({
    changes: { from: anchor, to: anchor, insert: insertDoc },
    ...(cursorWasAtAnchor ? { selection: EditorSelection.cursor(anchor + insertLen) } : {}),
    effects: cur.partial.length > 0 ? [setNoteDictationPartialEffect.of('')] : [],
    annotations: [noteDictationTransactionAnnotation.of(kind)],
    userEvent: 'input.dictation',
  });
  return true;
}

/**
 * Appends a `live_stt_grpc` `delta` fragment verbatim at the dictation anchor
 * with zero extra separator (preserving leading spaces verbatim).
 */
export function insertNoteDictationDelta(view: EditorView, text: string): boolean {
  return dispatchDictationInsert(view, 'delta', text);
}

/**
 * Inserts a finalized `commit` utterance (`openai_realtime` / batch VAD) at
 * the dictation anchor using `mergeDictatedText` boundary spacing and clears
 * any active inline `partial` preview.
 */
export function insertNoteDictationCommit(view: EditorView, text: string): boolean {
  return dispatchDictationInsert(view, 'commit', text);
}
