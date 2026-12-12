import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { noteFindExtension, noteFindStateField, setNoteFindEffect } from './cm-find.js';

describe('cm-find CodeMirror extension', () => {
  it('tracks matches and active index across query updates and document edits', () => {
    let state = EditorState.create({
      doc: 'Alpha beta\nALPHA gamma\nalpha',
      extensions: [noteFindExtension()],
    });

    expect(state.field(noteFindStateField)).toEqual({
      query: '',
      activeIndex: -1,
      matches: [],
    });

    state = state.update({
      effects: setNoteFindEffect.of({ query: 'alpha', activeIndex: 0 }),
    }).state;
    const found = state.field(noteFindStateField);
    expect(found.matches).toEqual([
      { from: 0, to: 5 },
      { from: 11, to: 16 },
      { from: 23, to: 28 },
    ]);
    expect(found.activeIndex).toBe(0);

    // Move to match 2
    state = state.update({
      effects: setNoteFindEffect.of({ query: 'alpha', activeIndex: 2 }),
    }).state;
    expect(state.field(noteFindStateField).activeIndex).toBe(2);

    // Delete the third match while search is active -> matches shrink and activeIndex clamps
    state = state.update({
      changes: { from: 22, to: 28, insert: '' },
    }).state;
    const afterEdit = state.field(noteFindStateField);
    expect(afterEdit.matches).toHaveLength(2);
    expect(afterEdit.activeIndex).toBe(1);

    // Clear search
    state = state.update({
      effects: setNoteFindEffect.of({ query: '', activeIndex: -1 }),
    }).state;
    expect(state.field(noteFindStateField)).toEqual({
      query: '',
      activeIndex: -1,
      matches: [],
    });
  });
});
