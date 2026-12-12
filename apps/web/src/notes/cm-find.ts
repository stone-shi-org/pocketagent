import { RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { findTextMatches, type FindTextMatch } from './note-find.js';

/**
 * CodeMirror 6 in-note search highlight extension for Live Preview and Source modes.
 * Kept self-contained without `@codemirror/search` so our toolbar owns the UI
 * across Read, Live, and Source modes uniformly.
 */

export interface NoteFindEditorState {
  query: string;
  activeIndex: number;
  matches: FindTextMatch[];
}

export const setNoteFindEffect = StateEffect.define<{
  query: string;
  activeIndex: number;
}>();

const findMatchMark = Decoration.mark({ class: 'cm-note-find-match' });
const findMatchActiveMark = Decoration.mark({
  class: 'cm-note-find-match cm-note-find-match--active',
});

function buildFindDecorations(state: NoteFindEditorState): DecorationSet {
  if (state.matches.length === 0) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  for (let i = 0; i < state.matches.length; i++) {
    const m = state.matches[i]!;
    if (m.to <= m.from) continue;
    builder.add(m.from, m.to, i === state.activeIndex ? findMatchActiveMark : findMatchMark);
  }
  return builder.finish();
}

export const noteFindStateField = StateField.define<NoteFindEditorState>({
  create() {
    return { query: '', activeIndex: -1, matches: [] };
  },
  update(value, tr) {
    let nextQuery = value.query;
    let nextActiveIndex = value.activeIndex;
    let effectApplied = false;

    for (const effect of tr.effects) {
      if (effect.is(setNoteFindEffect)) {
        nextQuery = effect.value.query;
        nextActiveIndex = effect.value.activeIndex;
        effectApplied = true;
      }
    }

    if (!effectApplied && !tr.docChanged) {
      return value;
    }

    if (!nextQuery || nextQuery.trim().length === 0) {
      if (value.matches.length === 0 && value.query === '' && value.activeIndex === -1) {
        return value;
      }
      return { query: '', activeIndex: -1, matches: [] };
    }

    const queryChanged = nextQuery !== value.query;
    const matches =
      tr.docChanged || queryChanged ? findTextMatches(tr.state.doc.toString(), nextQuery) : value.matches;

    const clampedActive =
      matches.length === 0
        ? -1
        : nextActiveIndex < 0
          ? -1
          : Math.min(nextActiveIndex, matches.length - 1);

    if (
      !tr.docChanged &&
      !queryChanged &&
      clampedActive === value.activeIndex &&
      matches === value.matches
    ) {
      return value;
    }

    return {
      query: nextQuery,
      activeIndex: clampedActive,
      matches,
    };
  },
  provide: (field) => EditorView.decorations.from(field, buildFindDecorations),
});

export function noteFindExtension(): Extension {
  return noteFindStateField;
}
