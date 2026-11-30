import { describe, expect, it } from 'vitest';
import {
  decideLeaveNoteAction,
  hasUnsavedEditorState,
  pendingFlushPayload,
  type UnsavedEditorSnapshot,
} from './unsaved-guard.js';

function snap(overrides: Partial<UnsavedEditorSnapshot> = {}): UnsavedEditorSnapshot {
  return {
    path: 'Notes/Daily.md',
    draft: 'hello',
    savedContent: 'hello',
    version: 'v1',
    hasConflict: false,
    inFlightSave: false,
    ...overrides,
  };
}

describe('unsaved-guard (PA-188)', () => {
  it('detects unsaved state for dirty drafts, active conflicts, and in-flight saves', () => {
    expect(hasUnsavedEditorState(snap())).toBe(false);
    expect(hasUnsavedEditorState(snap({ path: null, draft: 'x' }))).toBe(false);
    expect(hasUnsavedEditorState(snap({ draft: 'hello world' }))).toBe(true);
    expect(hasUnsavedEditorState(snap({ hasConflict: true }))).toBe(true);
    expect(hasUnsavedEditorState(snap({ inFlightSave: true }))).toBe(true);
  });

  it('requires flush before leaving a dirty draft and confirmation before discarding a conflict draft', () => {
    expect(decideLeaveNoteAction(snap())).toEqual({ kind: 'proceed' });
    expect(decideLeaveNoteAction(snap({ draft: 'edited within 800ms' }))).toEqual({
      kind: 'flush_then_proceed',
    });
    expect(decideLeaveNoteAction(snap({ inFlightSave: true }))).toEqual({
      kind: 'flush_then_proceed',
    });
    expect(decideLeaveNoteAction(snap({ draft: 'conflicted draft', hasConflict: true }))).toEqual({
      kind: 'confirm_discard_conflict',
    });
  });

  it('produces a flush payload for pending non-conflicted edits on unmount/hash-change, never for conflicted edits', () => {
    expect(pendingFlushPayload(snap())).toBeNull();
    expect(pendingFlushPayload(snap({ draft: 'updated' }))).toEqual({
      path: 'Notes/Daily.md',
      content: 'updated',
      baseVersion: 'v1',
    });
    expect(pendingFlushPayload(snap({ draft: 'conflicted', hasConflict: true }))).toBeNull();
    expect(pendingFlushPayload(snap({ draft: 'updated', version: null }))).toBeNull();
  });
});
