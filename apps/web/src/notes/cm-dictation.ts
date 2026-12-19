import { isolateHistory, undo } from '@codemirror/commands';
import {
  Annotation,
  EditorSelection,
  StateEffect,
  StateField,
  Text,
  type ChangeDesc,
  type ChangeSpec,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { mergeDictatedText } from './capture-pref.js';

/**
 * PA-318 / PA-319 (Epic PA-315 Phases 2 & 3): CodeMirror 6 hands-free dictation
 * extension with span tracking, live pending-cleanup marks, and edit-safe
 * single-transaction undoable LLM cleanup replacements.
 *
 * Responsibilities:
 * - Tracks a pinned insertion `anchor` via `ChangeDesc.mapPos` so edits the
 *   user makes elsewhere in the document never displace where incoming speech
 *   lands, and `Cmd/Ctrl+Z` undo cleanly moves the anchor without breaking it.
 * - Inserts `live_stt_grpc` `delta` fragments with zero separator (preserving
 *   leading spaces verbatim) and whole `commit` utterances (`openai_realtime`
 *   / batch VAD) with smart boundary spacing via `mergeDictatedText`.
 * - Renders a subtle pulsing anchor caret/badge at `anchor`, an inline muted
 *   `Decoration.widget` for `partial` preview text, and (PA-319 `'live'` mode)
 *   subtle faint tint + dotted underline `Decoration.mark` ranges on raw spans
 *   awaiting background LLM cleanup.
 * - Tracks every character range inserted during the dictation session as
 *   `DictatedSpan`s mapped through `tr.changes`, marking any manually edited
 *   sub-range `userEdited: true` (and clearing its pending mark immediately).
 * - Tracks in-flight cleanup ranges (`trackedCleanups`) through all concurrent
 *   document edits so manual edits inside `[from, to]` taint and discard the
 *   pending replacement, while edits elsewhere shift `[from, to]` safely.
 * - Applies accepted cleanup replacements in a single `isolateHistory` undoable
 *   CM6 transaction so `Cmd/Ctrl+Z` or clicking Undo restores the exact raw STT text.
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
  /** PA-319: True in `'live'` mode while raw STT is awaiting background LLM cleanup. */
  pendingCleanup: boolean;
  /** PA-319: True once LLM cleanup has processed this span (avoids re-sending on Stop). */
  cleaned: boolean;
}

export interface TrackedCleanupRange {
  /** Unique token identifying this in-flight cleanup claim. */
  token: string;
  /** Inclusive start offset mapped through all transactions since claim time. */
  from: number;
  /** Exclusive end offset mapped through all transactions since claim time. */
  to: number;
  /** Exact raw document slice captured when the cleanup request was issued. */
  expectedText: string;
  /** Flipped to true if any manual (non-dictation, non-cleanup) edit touched `[from, to]`. */
  taintedByUserEdit: boolean;
}

export interface NoteDictationEditorState {
  active: boolean;
  /** Tracked insertion offset mapped across all document edits (`null` while inactive). */
  anchor: number | null;
  /** Unstable inline preview text rendered at `anchor` (empty when none). */
  partial: string;
  /** PA-319: Whether newly inserted dictation spans receive the `'live'` pending-cleanup mark. */
  markPendingCleanup: boolean;
  /**
   * Sorted, non-overlapping spans inserted during the current (or most recently
   * finished) dictation session. Retained after `stopNoteDictationEffect` so
   * PA-319 post-dictation cleanup can inspect edit-safe boundaries.
   */
  spans: readonly DictatedSpan[];
  /** PA-319: Active in-flight cleanup ranges mapped across concurrent edits. */
  trackedCleanups: readonly TrackedCleanupRange[];
  nextSpanId: number;
}

export type NoteDictationTransactionKind = 'delta' | 'commit' | 'cleanup';

/** Marks transactions originated by incoming dictation text (`delta` / `commit`) or LLM `cleanup`. */
export const noteDictationTransactionAnnotation = Annotation.define<NoteDictationTransactionKind>();

export const startNoteDictationEffect = StateEffect.define<{
  anchor?: number;
  preserveSpans?: boolean;
  markPendingCleanup?: boolean;
}>();
export const stopNoteDictationEffect = StateEffect.define<void>();
export const setNoteDictationPartialEffect = StateEffect.define<string>();
export const setNoteDictationMarkPendingEffect = StateEffect.define<boolean>();
export const clearNoteDictationSpansEffect = StateEffect.define<void>();
export const moveNoteDictationAnchorEffect = StateEffect.define<number>();
export const registerNoteDictationCleanupRangesEffect = StateEffect.define<
  readonly { token: string; from: number; to: number; expectedText: string }[]
>();
export const unregisterNoteDictationCleanupRangesEffect = StateEffect.define<readonly string[]>();
export const markNoteDictationSpansSettledEffect = StateEffect.define<
  readonly { from: number; to: number; cleaned?: boolean }[]
>();
export const clearAllNoteDictationPendingMarksEffect = StateEffect.define<void>();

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

function sameSpanFlags(a: DictatedSpan, b: DictatedSpan): boolean {
  return (
    a.userEdited === b.userEdited &&
    a.pendingCleanup === b.pendingCleanup &&
    a.cleaned === b.cleaned
  );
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
    if (cur.from <= prev.to && sameSpanFlags(cur, prev)) {
      if (cur.to > prev.to) prev.to = cur.to;
      continue;
    }
    if (cur.from < prev.to && !sameSpanFlags(cur, prev)) {
      // Overlap between spans with different flags: `userEdited` always wins,
      // otherwise newer/cleaned range trims the older one.
      if (cur.userEdited && !prev.userEdited) {
        prev.to = cur.from;
        if (prev.to <= prev.from) out.pop();
        out.push(cur);
      } else if (prev.userEdited && !cur.userEdited) {
        const trimmedFrom = prev.to;
        if (cur.to > trimmedFrom) {
          out.push({ ...cur, from: trimmedFrom });
        }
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

function applySettledRangesToSpans(
  spans: readonly DictatedSpan[],
  settled: readonly { from: number; to: number; cleaned?: boolean }[],
  startNextId: number,
  docLength: number,
): { spans: DictatedSpan[]; nextSpanId: number } {
  if (spans.length === 0 || settled.length === 0) {
    return { spans: [...spans], nextSpanId: startNextId };
  }
  let current: DictatedSpan[] = spans.map((s) => ({ ...s }));
  let nextId = startNextId;

  for (const range of settled) {
    const rFrom = clampPos(range.from, docLength);
    const rTo = clampPos(range.to, docLength);
    if (rTo <= rFrom) continue;

    const next: DictatedSpan[] = [];
    for (const span of current) {
      if (span.to <= rFrom || span.from >= rTo || span.userEdited) {
        next.push(span);
        continue;
      }
      if (span.from < rFrom) {
        next.push({
          ...span,
          id: nextId++,
          to: rFrom,
        });
      }
      const midFrom = Math.max(span.from, rFrom);
      const midTo = Math.min(span.to, rTo);
      if (midTo > midFrom) {
        next.push({
          id: nextId++,
          from: midFrom,
          to: midTo,
          userEdited: false,
          pendingCleanup: false,
          cleaned: Boolean(span.cleaned || range.cleaned),
        });
      }
      if (span.to > rTo) {
        next.push({
          ...span,
          id: nextId++,
          from: rTo,
        });
      }
    }
    current = coalesceSpans(next, docLength);
  }

  return { spans: current, nextSpanId: nextId };
}

/**
 * Maps `DictatedSpan`s across a CodeMirror `ChangeDesc`.
 *
 * - For dictation transactions (`'delta' | 'commit'` or `true`), existing spans
 *   are mapped cleanly and newly inserted ranges are recorded as
 *   `userEdited: false, pendingCleanup: opts.markPendingCleanup, cleaned: false`.
 * - For LLM cleanup transactions (`'cleanup'`), untouched portions of existing
 *   spans keep their original flags while replaced ranges are recorded as
 *   `userEdited: false, pendingCleanup: false, cleaned: true`.
 * - For manual transactions (`false` / `undefined`), untouched portions of each
 *   span keep their flags while any inserted/replaced sub-range overlapping a
 *   span is isolated and marked `userEdited: true, pendingCleanup: false` (and a
 *   partial pure deletion strictly inside a span marks the affected span
 *   `userEdited: true, pendingCleanup: false`). Full deletion / undo drops it.
 */
export function mapDictatedSpans(
  spans: readonly DictatedSpan[],
  changes: ChangeDesc,
  txKind: NoteDictationTransactionKind | boolean | undefined,
  startNextId: number,
  opts: { markPendingCleanup?: boolean } = {},
): { spans: DictatedSpan[]; nextSpanId: number } {
  const atomic = collectAtomicChanges(changes);
  if (atomic.length === 0) {
    return { spans: [...spans], nextSpanId: startNextId };
  }

  let nextId = startNextId;
  const docLength = changes.newLength;
  const isCleanup = txKind === 'cleanup';
  const isDictationInsert = txKind === true || txKind === 'delta' || txKind === 'commit';

  if (isDictationInsert || isCleanup) {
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
              pendingCleanup: span.pendingCleanup,
              cleaned: span.cleaned,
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
            pendingCleanup: span.pendingCleanup,
            cleaned: span.cleaned,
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
            pendingCleanup: span.pendingCleanup,
            cleaned: span.cleaned,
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
          pendingCleanup: isCleanup ? false : Boolean(opts.markPendingCleanup),
          cleaned: isCleanup,
        });
      }
    }

    return { spans: coalesceSpans(mapped, docLength), nextSpanId: nextId };
  }

  // Manual (non-dictation, non-cleanup) edit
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
          pendingCleanup: span.pendingCleanup,
          cleaned: span.cleaned,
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
            pendingCleanup: span.pendingCleanup,
            cleaned: span.cleaned,
          });
        }
      }

      if (c.toB > c.fromB) {
        spanPieces.push({
          id: nextId++,
          from: c.fromB,
          to: c.toB,
          userEdited: true,
          pendingCleanup: false,
          cleaned: false,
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
          pendingCleanup: span.pendingCleanup,
          cleaned: span.cleaned,
        });
      }
    }

    if (hadPartialPureDelete && spanPieces.length > 0) {
      for (const piece of spanPieces) {
        piece.userEdited = true;
        piece.pendingCleanup = false;
        piece.cleaned = false;
      }
    }

    for (const piece of spanPieces) {
      mapped.push(piece);
    }
  }

  return { spans: coalesceSpans(mapped, docLength), nextSpanId: nextId };
}

function mapTrackedCleanups(
  tracked: readonly TrackedCleanupRange[],
  changes: ChangeDesc,
  txKind: NoteDictationTransactionKind | undefined,
  mappedSpans: readonly DictatedSpan[],
): TrackedCleanupRange[] {
  if (tracked.length === 0) return [];
  const atomic = collectAtomicChanges(changes);
  const isManual = txKind === undefined;
  const docLength = changes.newLength;

  return tracked.map((range) => {
    let tainted = range.taintedByUserEdit;
    if (!tainted && isManual) {
      for (let i = 0; i < atomic.length; i++) {
        const c = atomic[i]!;
        const isPureInsert = c.fromA === c.toA;
        if (isPureInsert) {
          if (c.fromA > range.from && c.fromA < range.to) {
            tainted = true;
            break;
          }
        } else if (c.fromA < range.to && c.toA > range.from) {
          tainted = true;
          break;
        }
      }
    }

    const newFrom = clampPos(changes.mapPos(range.from, 1), docLength);
    const newTo = clampPos(changes.mapPos(range.to, -1), docLength);
    if (newTo <= newFrom) {
      tainted = true;
    }
    if (!tainted) {
      for (let i = 0; i < mappedSpans.length; i++) {
        const s = mappedSpans[i]!;
        if (s.userEdited && s.from < newTo && s.to > newFrom) {
          tainted = true;
          break;
        }
      }
    }

    return {
      ...range,
      from: newFrom,
      to: newTo,
      taintedByUserEdit: tainted,
    };
  });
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

const pendingCleanupMark = Decoration.mark({
  class: 'cm-note-dictation-pending',
  attributes: { 'data-testid': 'note-dictation-pending' },
});

function buildDictationDecorations(
  fieldState: NoteDictationEditorState,
  doc: Text,
): DecorationSet {
  const ranges = [];

  // PA-319: Subtle visual mark on raw spans awaiting live rolling LLM cleanup.
  for (let i = 0; i < fieldState.spans.length; i++) {
    const span = fieldState.spans[i]!;
    if (!span.pendingCleanup || span.userEdited || span.cleaned) continue;
    const from = clampPos(span.from, doc.length);
    const to = clampPos(span.to, doc.length);
    if (to > from) {
      ranges.push(pendingCleanupMark.range(from, to));
    }
  }

  if (fieldState.active && fieldState.anchor !== null) {
    const anchor = clampPos(fieldState.anchor, doc.length);
    if (fieldState.partial.length > 0) {
      const displayPartial = computeCommitInsertion(doc, anchor, fieldState.partial);
      if (displayPartial.length > 0) {
        ranges.push(
          Decoration.widget({
            widget: new DictationPartialWidget(displayPartial),
            side: 1,
          }).range(anchor),
        );
      }
    }
    ranges.push(
      Decoration.widget({
        widget: new DictationAnchorWidget(),
        side: 2,
      }).range(anchor),
    );
  }

  if (ranges.length === 0) return Decoration.none;
  return Decoration.set(ranges, true);
}

// ---- StateField -------------------------------------------------------------

const INITIAL_STATE: NoteDictationEditorState = {
  active: false,
  anchor: null,
  partial: '',
  markPendingCleanup: false,
  spans: [],
  trackedCleanups: [],
  nextSpanId: 1,
};

function updateDictationState(
  value: NoteDictationEditorState,
  tr: Transaction,
): NoteDictationEditorState {
  let active = value.active;
  let anchor = value.anchor;
  let partial = value.partial;
  let markPendingCleanup = value.markPendingCleanup;
  let spans = value.spans;
  let trackedCleanups = value.trackedCleanups;
  let nextSpanId = value.nextSpanId;
  let changed = false;

  const dictationKind = tr.annotation(noteDictationTransactionAnnotation);
  const isDictationInsert = dictationKind === 'delta' || dictationKind === 'commit';

  if (tr.docChanged) {
    if (anchor !== null) {
      // Bias +1 so incoming dictation advances the anchor to the end of inserted
      // text, edits before the anchor shift it forward, and edits elsewhere keep
      // the anchor pinned at the exact logical spot (including across Cmd/Ctrl+Z).
      anchor = clampPos(tr.changes.mapPos(anchor, 1), tr.state.doc.length);
    }
    if (spans.length > 0 || dictationKind !== undefined) {
      const mapped = mapDictatedSpans(spans, tr.changes, dictationKind, nextSpanId, {
        markPendingCleanup,
      });
      spans = mapped.spans;
      nextSpanId = mapped.nextSpanId;
    }
    if (trackedCleanups.length > 0) {
      trackedCleanups = mapTrackedCleanups(trackedCleanups, tr.changes, dictationKind, spans);
    }
    if (isDictationInsert && partial.length > 0) {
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
      markPendingCleanup = Boolean(effect.value.markPendingCleanup);
      if (!effect.value.preserveSpans) {
        spans = [];
        trackedCleanups = [];
        nextSpanId = 1;
      }
      changed = true;
    } else if (effect.is(stopNoteDictationEffect)) {
      active = false;
      anchor = null;
      partial = '';
      markPendingCleanup = false;
      changed = true;
    } else if (effect.is(setNoteDictationPartialEffect)) {
      if (active) {
        partial = effect.value;
        changed = true;
      }
    } else if (effect.is(setNoteDictationMarkPendingEffect)) {
      if (markPendingCleanup !== effect.value) {
        markPendingCleanup = effect.value;
        changed = true;
      }
    } else if (effect.is(clearNoteDictationSpansEffect)) {
      if (spans.length > 0 || trackedCleanups.length > 0) {
        spans = [];
        trackedCleanups = [];
        nextSpanId = 1;
        changed = true;
      }
    } else if (effect.is(moveNoteDictationAnchorEffect)) {
      if (active) {
        anchor = clampPos(effect.value, tr.state.doc.length);
        changed = true;
      }
    } else if (effect.is(registerNoteDictationCleanupRangesEffect)) {
      if (effect.value.length > 0) {
        const incomingTokens = new Set(effect.value.map((r) => r.token));
        const kept = trackedCleanups.filter((r) => !incomingTokens.has(r.token));
        const added: TrackedCleanupRange[] = effect.value.map((r) => ({
          token: r.token,
          from: clampPos(r.from, tr.state.doc.length),
          to: clampPos(r.to, tr.state.doc.length),
          expectedText: r.expectedText,
          taintedByUserEdit: false,
        }));
        trackedCleanups = [...kept, ...added];
        changed = true;
      }
    } else if (effect.is(unregisterNoteDictationCleanupRangesEffect)) {
      if (effect.value.length > 0 && trackedCleanups.length > 0) {
        const removeSet = new Set(effect.value);
        const filtered = trackedCleanups.filter((r) => !removeSet.has(r.token));
        if (filtered.length !== trackedCleanups.length) {
          trackedCleanups = filtered;
          changed = true;
        }
      }
    } else if (effect.is(markNoteDictationSpansSettledEffect)) {
      if (effect.value.length > 0 && spans.length > 0) {
        const res = applySettledRangesToSpans(spans, effect.value, nextSpanId, tr.state.doc.length);
        spans = res.spans;
        nextSpanId = res.nextSpanId;
        changed = true;
      }
    } else if (effect.is(clearAllNoteDictationPendingMarksEffect)) {
      if (spans.some((s) => s.pendingCleanup)) {
        spans = coalesceSpans(
          spans.map((s) => (s.pendingCleanup ? { ...s, pendingCleanup: false } : s)),
          tr.state.doc.length,
        );
        changed = true;
      }
    }
  }

  if (!changed) return value;
  return { active, anchor, partial, markPendingCleanup, spans, trackedCleanups, nextSpanId };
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

/** PA-319: Returns clean dictated spans that have not yet been processed by LLM cleanup. */
export function getUncleanedDictatedSpans(state: EditorState): readonly DictatedSpan[] {
  const spans = state.field(noteDictationStateField, false)?.spans;
  if (!spans || spans.length === 0) return [];
  return spans.filter((s) => !s.userEdited && !s.cleaned);
}

/** PA-319: Returns clean dictated spans marked pending live background cleanup. */
export function getPendingDictatedSpans(state: EditorState): readonly DictatedSpan[] {
  const spans = state.field(noteDictationStateField, false)?.spans;
  if (!spans || spans.length === 0) return [];
  return spans.filter((s) => !s.userEdited && !s.cleaned && s.pendingCleanup);
}

/** PA-319: Looks up an active in-flight cleanup range by token. */
export function getTrackedCleanupRange(
  state: EditorState,
  token: string,
): TrackedCleanupRange | null {
  const tracked = state.field(noteDictationStateField, false)?.trackedCleanups;
  if (!tracked || tracked.length === 0) return null;
  return tracked.find((r) => r.token === token) ?? null;
}

// ---- Imperative view helpers ------------------------------------------------

/**
 * Starts dictation, pinning the tracked insertion anchor at `opts.anchor` or
 * the current selection head. Returns the clamped anchor offset.
 */
export function startNoteDictation(
  view: EditorView,
  opts: { anchor?: number; preserveSpans?: boolean; markPendingCleanup?: boolean } = {},
): number {
  const targetAnchor = clampPos(
    opts.anchor ?? view.state.selection.main.head,
    view.state.doc.length,
  );
  view.dispatch({
    effects: startNoteDictationEffect.of({
      anchor: targetAnchor,
      ...(opts.preserveSpans !== undefined ? { preserveSpans: opts.preserveSpans } : {}),
      ...(opts.markPendingCleanup !== undefined
        ? { markPendingCleanup: opts.markPendingCleanup }
        : {}),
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

/** PA-319: Toggles whether newly inserted dictation spans receive pending-cleanup marks. */
export function setNoteDictationMarkPending(view: EditorView, markPendingCleanup: boolean): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || cur.markPendingCleanup === markPendingCleanup) return;
  view.dispatch({
    effects: setNoteDictationMarkPendingEffect.of(markPendingCleanup),
  });
}

/** Clears tracked dictated spans (e.g. after PA-319 cleanup completes). */
export function clearNoteDictationSpans(view: EditorView): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || (cur.spans.length === 0 && cur.trackedCleanups.length === 0)) return;
  view.dispatch({
    effects: clearNoteDictationSpansEffect.of(undefined),
  });
}

/** PA-319: Registers in-flight cleanup target ranges so concurrent edits are tracked accurately. */
export function registerNoteDictationCleanupRanges(
  view: EditorView,
  ranges: readonly { token: string; from: number; to: number; expectedText: string }[],
): void {
  if (ranges.length === 0) return;
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur) return;
  view.dispatch({
    effects: registerNoteDictationCleanupRangesEffect.of(ranges),
  });
}

/** PA-319: Unregisters in-flight cleanup tokens (e.g. on cancellation or error). */
export function unregisterNoteDictationCleanupRanges(
  view: EditorView,
  tokens: readonly string[],
): void {
  if (tokens.length === 0) return;
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || cur.trackedCleanups.length === 0) return;
  view.dispatch({
    effects: unregisterNoteDictationCleanupRangesEffect.of(tokens),
  });
}

/** PA-319: Clears pending marks on ranges that settled without editing the document. */
export function markNoteDictationRangesSettled(
  view: EditorView,
  ranges: readonly { from: number; to: number; cleaned?: boolean }[],
): void {
  if (ranges.length === 0) return;
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || cur.spans.length === 0) return;
  view.dispatch({
    effects: markNoteDictationSpansSettledEffect.of(ranges),
  });
}

/** PA-319: Clears all pending-cleanup marks across the editor (e.g. after Stop flush or cancel). */
export function clearAllNoteDictationPendingMarks(view: EditorView): void {
  const cur = view.state.field(noteDictationStateField, false);
  if (!cur || !cur.spans.some((s) => s.pendingCleanup)) return;
  view.dispatch({
    effects: clearAllNoteDictationPendingMarksEffect.of(undefined),
  });
}

export interface DictationCleanupReplacementInput {
  token: string;
  cleanedText: string;
  /** True when the server returned a valid (possibly unchanged) result; false when skipped/failed. */
  accepted?: boolean;
}

export interface DictationCleanupApplyResult {
  appliedCount: number;
  discardedCount: number;
  unchangedCount: number;
}

/**
 * PA-319: Re-validates every tracked cleanup range against the LIVE CM6
 * StateField and applies all untouched, changed replacements as a **single
 * isolated undoable CodeMirror transaction** (`isolateHistory.of('full')`),
 * so `Cmd/Ctrl+Z` (or clicking Undo in the toast) restores the exact raw STT text.
 *
 * Any range manually edited while cleanup was in flight (`taintedByUserEdit`,
 * `userEdited` span overlap, or text drift) is discarded without modifying the doc.
 */
export function applyNoteDictationCleanupReplacements(
  view: EditorView,
  replacements: readonly DictationCleanupReplacementInput[],
): DictationCleanupApplyResult {
  if (replacements.length === 0) {
    return { appliedCount: 0, discardedCount: 0, unchangedCount: 0 };
  }
  const state = view.state;
  const field = state.field(noteDictationStateField, false);
  if (!field) {
    return { appliedCount: 0, discardedCount: replacements.length, unchangedCount: 0 };
  }

  const doc = state.doc;
  const allTokens: string[] = [];
  const candidateChanges: Array<{ from: number; to: number; insert: string }> = [];
  const settledRanges: Array<{ from: number; to: number; cleaned?: boolean }> = [];
  let discardedCount = 0;
  let unchangedCount = 0;

  for (const rep of replacements) {
    allTokens.push(rep.token);
    const tracked = field.trackedCleanups.find((r) => r.token === rep.token);
    if (!tracked) {
      discardedCount += 1;
      continue;
    }

    const inBounds = tracked.from >= 0 && tracked.to <= doc.length && tracked.to > tracked.from;
    const hasEditedOverlap =
      inBounds &&
      field.spans.some((s) => s.userEdited && s.from < tracked.to && s.to > tracked.from);
    const matchesExpected =
      inBounds && doc.sliceString(tracked.from, tracked.to) === tracked.expectedText;

    if (tracked.taintedByUserEdit || !inBounds || hasEditedOverlap || !matchesExpected) {
      discardedCount += 1;
      if (inBounds) {
        settledRanges.push({ from: tracked.from, to: tracked.to, cleaned: false });
      }
      continue;
    }

    if (rep.accepted === false || rep.cleanedText === tracked.expectedText) {
      unchangedCount += 1;
      settledRanges.push({
        from: tracked.from,
        to: tracked.to,
        cleaned: rep.accepted !== false,
      });
      continue;
    }

    candidateChanges.push({
      from: tracked.from,
      to: tracked.to,
      insert: rep.cleanedText,
    });
  }

  // Sort and defensively ensure non-overlapping ChangeSpec array.
  candidateChanges.sort((a, b) => a.from - b.from || a.to - b.to);
  const validChanges: ChangeSpec[] = [];
  let lastEnd = -1;
  for (const ch of candidateChanges) {
    if (ch.from < lastEnd) {
      discardedCount += 1;
      continue;
    }
    validChanges.push({
      from: ch.from,
      to: ch.to,
      insert:
        ch.insert.includes('\n') || ch.insert.includes('\r')
          ? Text.of(ch.insert.split(/\r\n?|\n/))
          : ch.insert,
    });
    lastEnd = ch.to;
  }

  const effects: StateEffect<unknown>[] = [
    unregisterNoteDictationCleanupRangesEffect.of(allTokens),
  ];
  if (settledRanges.length > 0) {
    effects.push(markNoteDictationSpansSettledEffect.of(settledRanges));
  }

  if (validChanges.length > 0) {
    view.dispatch({
      changes: validChanges,
      effects,
      annotations: [
        noteDictationTransactionAnnotation.of('cleanup'),
        isolateHistory.of('full'),
      ],
      userEvent: 'input.dictation.cleanup',
    });
  } else {
    view.dispatch({ effects });
  }

  return {
    appliedCount: validChanges.length,
    discardedCount,
    unchangedCount,
  };
}

/** PA-319: Undoes the most recent isolated cleanup transaction in CodeMirror history. */
export function undoNoteDictationCleanup(view: EditorView): boolean {
  return undo(view);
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
