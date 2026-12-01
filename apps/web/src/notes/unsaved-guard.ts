/**
 * Pure state-decision and lifecycle helpers for preserving unsaved note edits
 * and conflict drafts across note switches, renames, browser Back/Forward,
 * failed saves, reloads, pagehide, bfcache restores, and tab unmounts
 * (PA-188 / PA-189).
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

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type StashedDraftReason = 'conflict' | 'in_flight_save' | 'save_failed';

export interface StashedNoteDraft {
  path: string;
  content: string;
  baseVersion: string | null;
  reason: StashedDraftReason;
  savedAt: number;
}

const DRAFT_RECOVERY_PREFIX = 'pa:notes:draft-recovery:';

/**
 * Chromium/WebKit reject `fetch(..., { keepalive: true })` requests whose body
 * exceeds 64 KiB (65,536 bytes). Leave headroom so `pagehide` only attempts
 * `keepalive` when the serialized JSON fits reliably.
 */
export const KEEPALIVE_SAFE_PAYLOAD_BYTES = 60_000;

function defaultSessionStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function stashedDraftStorageKey(vaultId: string, notePath: string): string {
  return `${DRAFT_RECOVERY_PREFIX}${encodeURIComponent(vaultId)}:${encodeURIComponent(notePath)}`;
}

/**
 * Persists an unflushable local draft (active conflict, interrupted in-flight
 * save, or failed unmount flush) into `sessionStorage` so reopening the note
 * recovers the user's edits instead of losing them silently.
 */
export function stashUnsavedDraft(
  vaultId: string,
  draft: StashedNoteDraft,
  storage: StorageLike | null = defaultSessionStorage(),
): boolean {
  if (!storage || !vaultId || !draft.path) return false;
  try {
    storage.setItem(stashedDraftStorageKey(vaultId, draft.path), JSON.stringify(draft));
    return true;
  } catch {
    // QuotaExceededError or restricted storage — best effort only.
    return false;
  }
}

/** Reads a previously stashed recovery draft for `(vaultId, notePath)`, or `null`. */
export function readStashedDraft(
  vaultId: string,
  notePath: string,
  storage: StorageLike | null = defaultSessionStorage(),
): StashedNoteDraft | null {
  if (!storage || !vaultId || !notePath) return null;
  try {
    const raw = storage.getItem(stashedDraftStorageKey(vaultId, notePath));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StashedNoteDraft>;
    if (
      typeof parsed.path !== 'string' ||
      typeof parsed.content !== 'string' ||
      typeof parsed.savedAt !== 'number' ||
      (parsed.reason !== 'conflict' &&
        parsed.reason !== 'in_flight_save' &&
        parsed.reason !== 'save_failed')
    ) {
      return null;
    }
    return {
      path: parsed.path,
      content: parsed.content,
      baseVersion: typeof parsed.baseVersion === 'string' ? parsed.baseVersion : null,
      reason: parsed.reason,
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

/** Clears any recovery stash entry for `(vaultId, notePath)`. */
export function clearStashedDraft(
  vaultId: string,
  notePath: string | null | undefined,
  storage: StorageLike | null = defaultSessionStorage(),
): void {
  if (!storage || !vaultId || !notePath) return;
  try {
    storage.removeItem(stashedDraftStorageKey(vaultId, notePath));
  } catch {
    // Ignore storage removal errors.
  }
}

/**
 * Clears a stashed recovery draft ONLY when its stored content matches
 * `savedContent`. Prevents an earlier in-flight save (`"A"`) that settles after
 * unmount from wiping a newer stashed draft (`"AB"`) typed before unmount.
 */
export function clearStashedDraftIfMatches(
  vaultId: string,
  notePath: string | null | undefined,
  savedContent: string,
  storage: StorageLike | null = defaultSessionStorage(),
): boolean {
  if (!storage || !vaultId || !notePath) return false;
  const stashed = readStashedDraft(vaultId, notePath, storage);
  if (!stashed) return false;
  if (stashed.content !== savedContent) return false;
  clearStashedDraft(vaultId, notePath, storage);
  return true;
}

/**
 * Called after a `runSave()` HTTP request succeeds:
 * 1. While the component is still mounted (`!unmounted`), the in-memory editor
 *    is authoritative (and any subsequent unmount will re-stash the live draft),
 *    so clear any recovery stash unconditionally — e.g. if the user edited a
 *    recovered draft `OLD` to `OLD+edit` and clicked "Save mine", `OLD` must not
 *    survive to trigger a false conflict on next open.
 * 2. When the component already unmounted (`unmounted`), clear the recovery
 *    stash ONLY if it matches `savedContent` (so newer edits typed while this
 *    save was in flight are never wiped), and if `latestDraft !== savedContent`,
 *    chain one final save using `savedVersion` — leaving the stash intact if
 *    that follow-up save fails.
 */
export async function reconcileSettledSaveAfterUnmount(opts: {
  vaultId: string;
  path: string;
  savedContent: string;
  savedVersion: string;
  latestDraft: string;
  unmounted: boolean;
  storage?: StorageLike | null;
  saveFollowUp: (payload: PendingFlushPayload) => Promise<unknown>;
  onApiError: (err: unknown) => void;
}): Promise<'cleared' | 'chained_saved' | 'chained_failed' | 'kept_newer_stash'> {
  const storage = opts.storage === undefined ? defaultSessionStorage() : opts.storage;
  if (!opts.unmounted) {
    clearStashedDraft(opts.vaultId, opts.path, storage);
    return 'cleared';
  }

  clearStashedDraftIfMatches(opts.vaultId, opts.path, opts.savedContent, storage);

  if (opts.latestDraft === opts.savedContent) {
    return 'cleared';
  }

  // User typed more edits while this save was in flight and then unmounted:
  // chain one normal save with the freshly returned `savedVersion`.
  try {
    await opts.saveFollowUp({
      path: opts.path,
      content: opts.latestDraft,
      baseVersion: opts.savedVersion,
    });
    clearStashedDraftIfMatches(opts.vaultId, opts.path, opts.latestDraft, storage);
    return 'chained_saved';
  } catch (err) {
    // Keep (or refresh) the stash so reopening the note still recovers `latestDraft`.
    stashUnsavedDraft(
      opts.vaultId,
      {
        path: opts.path,
        content: opts.latestDraft,
        baseVersion: opts.savedVersion,
        reason: 'save_failed',
        savedAt: Date.now(),
      },
      storage,
    );
    opts.onApiError(err);
    return 'chained_failed';
  }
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
 *   save: flush the save first and proceed only if it succeeds (or let the user
 *   choose "Discard & leave" if the save fails).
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
 *   keepalive limit; 409/network errors surface visibly), bounce back to
 *   `prevPath`, and offer "Discard & leave" if saving fails.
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

export type DiskSyncReconcileAction =
  | { kind: 'unchanged' }
  | { kind: 'mark_saved_matches_disk' }
  | { kind: 'conflict_modified' }
  | { kind: 'reload_clean' };

/**
 * Decides how `syncActiveNoteWithDisk` (called on SSE reconnect, `vault_resync`,
 * and `pageshow` bfcache restore) reconciles disk state with the open editor.
 *
 * When `latest.content === snap.draft` (e.g. a `pagehide` keepalive save
 * succeeded before bfcache freeze), reconcile cleanly to `saved` instead of
 * raising a false conflict banner.
 */
export function decideDiskSyncReconcile(
  snap: Pick<UnsavedEditorSnapshot, 'draft' | 'savedContent' | 'version' | 'hasConflict'>,
  latest: { version: string; content: string },
): DiskSyncReconcileAction {
  if (snap.version && latest.version === snap.version) return { kind: 'unchanged' };
  const isDirty = snap.draft !== snap.savedContent || snap.hasConflict;
  if (!isDirty) return { kind: 'reload_clean' };
  if (latest.content === snap.draft) return { kind: 'mark_saved_matches_disk' };
  return { kind: 'conflict_modified' };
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
  promptDiscardFailedSave?: (nextPath: string | null) => void;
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
      params.promptDiscardFailedSave?.(params.nextPath);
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
 * save only on actual unload and only when under the 60 KiB cap. Returns the
 * in-flight promise (or `null` if skipped) so a subsequent bfcache `pageshow`
 * restore can wait for it to settle before reading disk.
 */
export function flushPendingDraftOnPageHide(
  snap: UnsavedEditorSnapshot,
  opts: {
    cancelDebounce: () => void;
    saveKeepalive: (payload: PendingFlushPayload) => Promise<unknown>;
  },
): Promise<unknown> | null {
  opts.cancelDebounce();
  const payload = pageHideFlushPayload(snap);
  if (!payload) return null;
  return opts.saveKeepalive(payload).catch(() => undefined);
}

/**
 * Component-unmount handler used by `NotesVaultPage`:
 * - Active conflict draft: preserves the draft in `sessionStorage` recovery stash.
 * - Active in-flight save with dirty draft: preserves the draft in `sessionStorage`
 *   so edits aren't lost if the in-flight save fails or more typing occurred; reopening
 *   the note silently clears the stash if the server already has identical content.
 * - Pending non-conflicted draft: sends a normal (non-`keepalive`) save so large
 *   (>64 KiB) edits persist; if the save rejects, stashes the draft for recovery and
 *   forwards the error to `onApiError`.
 * Calls `onStashFailed` whenever `sessionStorage` cannot persist the recovery stash
 * (e.g. `QuotaExceededError`) so failure is never silent.
 */
export function flushPendingDraftOnUnmount(
  snap: UnsavedEditorSnapshot,
  opts: {
    vaultId?: string;
    storage?: StorageLike | null;
    cancelDebounce: () => void;
    saveNormal: (payload: PendingFlushPayload) => Promise<unknown>;
    onApiError: (err: unknown) => void;
    onDraftPreserved?: (reason: StashedDraftReason) => void;
    onStashFailed?: (reason: StashedDraftReason) => void;
  },
): Promise<boolean> {
  opts.cancelDebounce();
  const storage = opts.storage === undefined ? defaultSessionStorage() : opts.storage;

  if (snap.path && snap.hasConflict) {
    if (opts.vaultId) {
      const ok = stashUnsavedDraft(
        opts.vaultId,
        {
          path: snap.path,
          content: snap.draft,
          baseVersion: snap.version,
          reason: 'conflict',
          savedAt: Date.now(),
        },
        storage,
      );
      if (ok) opts.onDraftPreserved?.('conflict');
      else opts.onStashFailed?.('conflict');
    } else {
      opts.onDraftPreserved?.('conflict');
    }
    return Promise.resolve(false);
  }

  if (snap.path && snap.inFlightSave && snap.draft !== snap.savedContent) {
    if (opts.vaultId) {
      const ok = stashUnsavedDraft(
        opts.vaultId,
        {
          path: snap.path,
          content: snap.draft,
          baseVersion: snap.version,
          reason: 'in_flight_save',
          savedAt: Date.now(),
        },
        storage,
      );
      if (ok) opts.onDraftPreserved?.('in_flight_save');
      else opts.onStashFailed?.('in_flight_save');
    } else {
      opts.onDraftPreserved?.('in_flight_save');
    }
    return Promise.resolve(false);
  }

  const payload = unmountFlushPayload(snap);
  if (!payload) return Promise.resolve(false);
  const unmountStartedAt = Date.now();
  return opts.saveNormal(payload).then(
    () => {
      if (opts.vaultId) {
        const stashed = readStashedDraft(opts.vaultId, payload.path, storage);
        if (stashed && (stashed.content === payload.content || stashed.savedAt <= unmountStartedAt)) {
          clearStashedDraft(opts.vaultId, payload.path, storage);
        }
      }
      return true;
    },
    (err) => {
      if (opts.vaultId) {
        const ok = stashUnsavedDraft(
          opts.vaultId,
          {
            path: payload.path,
            content: payload.content,
            baseVersion: payload.baseVersion,
            reason: 'save_failed',
            savedAt: Date.now(),
          },
          storage,
        );
        if (ok) opts.onDraftPreserved?.('save_failed');
        else opts.onStashFailed?.('save_failed');
      }
      opts.onApiError(err);
      return false;
    },
  );
}
