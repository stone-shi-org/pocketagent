/**
 * Pure state-decision helpers for preserving unsaved note edits and conflict
 * drafts across note switches, renames, Back navigation, browser reloads, and
 * tab unmounts (PA-188 / PA-189).
 */

export interface UnsavedEditorSnapshot {
  path: string | null;
  draft: string;
  savedContent: string;
  version: string | null;
  hasConflict: boolean;
  inFlightSave: boolean;
}

/** True when the open note has unsaved local edits, a conflict draft, or an active save. */
export function hasUnsavedEditorState(snap: UnsavedEditorSnapshot): boolean {
  return (
    Boolean(snap.path) &&
    (snap.draft !== snap.savedContent || snap.hasConflict || snap.inFlightSave)
  );
}

export type LeaveNoteAction =
  | { kind: 'proceed' }
  | { kind: 'confirm_discard_conflict' }
  | { kind: 'flush_then_proceed' };

/**
 * Decides what must happen before leaving or replacing the currently open note:
 * - Active conflict draft: never silently discard; ask the user to confirm.
 * - Dirty draft (e.g. inside the 800 ms autosave debounce window) or in-flight
 *   save: flush the save first and proceed only if it succeeds.
 * - Clean state: proceed immediately.
 */
export function decideLeaveNoteAction(snap: UnsavedEditorSnapshot): LeaveNoteAction {
  if (!snap.path) return { kind: 'proceed' };
  if (snap.hasConflict) return { kind: 'confirm_discard_conflict' };
  if (snap.draft !== snap.savedContent || snap.inFlightSave) {
    return { kind: 'flush_then_proceed' };
  }
  return { kind: 'proceed' };
}

/**
 * Returns the save payload to flush when an external hash change or unmount
 * interrupts the 800 ms debounce timer. Returns `null` when clean or when a
 * conflict is already active (conflicted edits must never silently overwrite).
 */
export function pendingFlushPayload(
  snap: UnsavedEditorSnapshot,
): { path: string; content: string; baseVersion: string } | null {
  if (
    snap.path &&
    !snap.hasConflict &&
    snap.version &&
    snap.draft !== snap.savedContent
  ) {
    return {
      path: snap.path,
      content: snap.draft,
      baseVersion: snap.version,
    };
  }
  return null;
}
