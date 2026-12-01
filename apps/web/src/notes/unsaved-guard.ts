/**
 * Pure state-decision and lifecycle helpers for preserving unsaved note edits
 * and conflict drafts across note switches, renames, browser Back/Forward,
 * reloads, pagehide, and tab unmounts (PA-188 / PA-189).
 */

export interface UnsavedEditorSnapshot {
  path: string | null;
  draft: string;
  savedContent: string;
  version: string | null;
  hasConflict: boolean;
  inFlightSave: boolean;
}

export interface PendingFlushPayload {
  path: string;
  content: string;
  baseVersion: string;
}

/**
 * Chromium/WebKit reject `fetch(..., { keepalive: true })` requests whose body
 * exceeds 64 KiB (65,536 bytes). Leave headroom so `pagehide` only attempts
 * `keepalive` when the serialized JSON fits reliably.
 */
export const KEEPALIVE_SAFE_PAYLOAD_BYTES = 60_000;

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
 * Returns the save payload to flush when an interrupt catches a pending
 * non-conflicted edit. Returns `null` when clean or when a conflict is active
 * (conflicted edits must never silently overwrite).
 */
export function pendingFlushPayload(snap: UnsavedEditorSnapshot): PendingFlushPayload | null {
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

/** True when the UTF-8 serialized JSON body fits under the 64 KiB `keepalive` limit. */
export function canUseKeepalive(payload: PendingFlushPayload): boolean {
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength <= KEEPALIVE_SAFE_PAYLOAD_BYTES;
}

export type ExternalNavigationDecision =
  | { kind: 'load_next' }
  | { kind: 'flush_then_load_or_bounce'; prevPath: string }
  | { kind: 'bounce_and_confirm_conflict'; prevPath: string };

/**
 * Decides how `NotesVaultPage` reacts when `notePath` changes externally
 * (browser Back/Forward or manual hash edit):
 * - Same path or no active note: proceed directly to loading `nextPath`.
 * - Active conflict banner: never silently discard; bounce back to `prevPath`
 *   and prompt for confirmation.
 * - Dirty draft or in-flight save: flush via normal `runSave()` (no 64 KiB
 *   keepalive limit; 409/network errors surface visibly) and bounce back to
 *   `prevPath` if saving fails.
 */
export function decideExternalNavigationAction(
  snap: UnsavedEditorSnapshot,
  nextPath: string | null,
): ExternalNavigationDecision {
  if (!snap.path || snap.path === nextPath) return { kind: 'load_next' };
  if (snap.hasConflict) {
    return { kind: 'bounce_and_confirm_conflict', prevPath: snap.path };
  }
  if (snap.draft !== snap.savedContent || snap.inFlightSave) {
    return { kind: 'flush_then_load_or_bounce', prevPath: snap.path };
  }
  return { kind: 'load_next' };
}

/**
 * `beforeunload` must ONLY trigger the browser's confirmation prompt — never
 * fire a raw `keepalive` save — because if the user clicks "Stay", an
 * out-of-band save advances the server version behind `versionRef` and turns
 * the user's next autosave into a false 409 conflict.
 */
export function shouldPromptBeforeUnload(snap: UnsavedEditorSnapshot): boolean {
  return hasUnsavedEditorState(snap);
}

/**
 * Best-effort `keepalive` flush payload for `pagehide` (which only fires on an
 * actual unload/navigation away, never when the user chooses "Stay" in
 * `beforeunload`). Skips conflicted edits, active saves, and payloads that
 * would exceed Chromium's 64 KiB `keepalive` limit.
 */
export function pageHideFlushPayload(snap: UnsavedEditorSnapshot): PendingFlushPayload | null {
  if (snap.inFlightSave) return null;
  const payload = pendingFlushPayload(snap);
  if (!payload || !canUseKeepalive(payload)) return null;
  return payload;
}

/**
 * Flush payload when `NotesVaultPage` unmounts while the SPA page stays alive
 * (e.g. closing a desktop vault tab or navigating back to Home). Because the
 * document is not unloading, callers send a normal `fetch` (no 64 KiB limit)
 * and report errors to `onApiError`.
 */
export function unmountFlushPayload(snap: UnsavedEditorSnapshot): PendingFlushPayload | null {
  if (snap.inFlightSave) return null;
  return pendingFlushPayload(snap);
}

export interface ExternalNavigationParams {
  snapshot: UnsavedEditorSnapshot;
  nextPath: string | null;
  isSuperseded: () => boolean;
  cancelDebounce: () => void;
  runSave: () => Promise<boolean>;
  loadNext: (path: string) => void;
  clearActive: () => void;
  bounceToPrev: (prevPath: string) => void;
  promptDiscardConflict: (nextPath: string | null) => void;
}

/**
 * Coordinates external `notePath` transitions (browser Back/Forward or hash
 * edits) in `NotesVaultPage`.
 */
export async function executeExternalNoteNavigation(
  params: ExternalNavigationParams,
): Promise<'loaded' | 'cleared' | 'bounced_conflict' | 'bounced_save_failed' | 'superseded'> {
  const decision = decideExternalNavigationAction(params.snapshot, params.nextPath);
  if (decision.kind === 'bounce_and_confirm_conflict') {
    params.bounceToPrev(decision.prevPath);
    params.promptDiscardConflict(params.nextPath);
    return 'bounced_conflict';
  }
  if (decision.kind === 'flush_then_load_or_bounce') {
    params.cancelDebounce();
    const ok = await params.runSave();
    if (params.isSuperseded()) return 'superseded';
    if (!ok) {
      params.bounceToPrev(decision.prevPath);
      return 'bounced_save_failed';
    }
  }
  if (!params.nextPath) {
    params.clearActive();
    return 'cleared';
  }
  params.loadNext(params.nextPath);
  return 'loaded';
}

/**
 * `beforeunload` handler used by `NotesVaultPage`: prompts the browser's leave
 * dialog without issuing any network write.
 */
export function handleBeforeUnloadGuard(
  snap: UnsavedEditorSnapshot,
  event: { preventDefault: () => void; returnValue: string },
): boolean {
  if (!shouldPromptBeforeUnload(snap)) return false;
  event.preventDefault();
  event.returnValue = '';
  return true;
}

/**
 * `pagehide` handler used by `NotesVaultPage`: sends a best-effort `keepalive`
 * save only on actual unload and only when under the 60 KiB cap.
 */
export function flushPendingDraftOnPageHide(
  snap: UnsavedEditorSnapshot,
  opts: {
    cancelDebounce: () => void;
    saveKeepalive: (payload: PendingFlushPayload) => Promise<unknown>;
  },
): boolean {
  opts.cancelDebounce();
  const payload = pageHideFlushPayload(snap);
  if (!payload) return false;
  void opts.saveKeepalive(payload).catch(() => undefined);
  return true;
}

/**
 * Component-unmount handler used by `NotesVaultPage`: sends a normal (non-
 * `keepalive`) save so large (>64 KiB) edits persist and failures reach
 * `onApiError`.
 */
export function flushPendingDraftOnUnmount(
  snap: UnsavedEditorSnapshot,
  opts: {
    cancelDebounce: () => void;
    saveNormal: (payload: PendingFlushPayload) => Promise<unknown>;
    onApiError: (err: unknown) => void;
  },
): Promise<boolean> {
  opts.cancelDebounce();
  const payload = unmountFlushPayload(snap);
  if (!payload) return Promise.resolve(false);
  return opts.saveNormal(payload).then(
    () => true,
    (err) => {
      opts.onApiError(err);
      return false;
    },
  );
}
