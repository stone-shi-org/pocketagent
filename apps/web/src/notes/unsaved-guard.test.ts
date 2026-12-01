import { describe, expect, it, vi } from 'vitest';
import {
  canUseKeepalive,
  clearStashedDraft,
  decideDiskSyncReconcile,
  decideExternalNavigationAction,
  decideLeaveNoteAction,
  executeExternalNoteNavigation,
  flushPendingDraftOnPageHide,
  flushPendingDraftOnUnmount,
  handleBeforeUnloadGuard,
  hasUnsavedEditorState,
  KEEPALIVE_SAFE_PAYLOAD_BYTES,
  pageHideFlushPayload,
  pendingFlushPayload,
  readStashedDraft,
  shouldPromptBeforeUnload,
  stashUnsavedDraft,
  unmountFlushPayload,
  type StorageLike,
  type UnsavedEditorSnapshot,
} from './unsaved-guard.js';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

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

  it('produces a flush payload for pending non-conflicted edits and checks the 60 KiB keepalive cap', () => {
    expect(pendingFlushPayload(snap())).toBeNull();
    const small = pendingFlushPayload(snap({ draft: 'updated' }))!;
    expect(small).toEqual({
      path: 'Notes/Daily.md',
      content: 'updated',
      baseVersion: 'v1',
    });
    expect(canUseKeepalive(small)).toBe(true);

    const large = pendingFlushPayload(snap({ draft: 'x'.repeat(KEEPALIVE_SAFE_PAYLOAD_BYTES + 4096) }))!;
    expect(canUseKeepalive(large)).toBe(false);
    expect(pendingFlushPayload(snap({ draft: 'conflicted', hasConflict: true }))).toBeNull();
    expect(pendingFlushPayload(snap({ draft: 'updated', version: null }))).toBeNull();
  });

  it('flushes dirty edits (including >64 KiB notes) via normal runSave on external browser Back/Forward', async () => {
    const largeDraft = 'L'.repeat(75_000);
    expect(
      decideExternalNavigationAction(snap({ draft: largeDraft }), 'Notes/Other.md'),
    ).toEqual({ kind: 'flush_then_load_or_bounce', prevPath: 'Notes/Daily.md' });

    const cancelDebounce = vi.fn();
    const runSave = vi.fn(async () => true);
    const loadNext = vi.fn();
    const clearActive = vi.fn();
    const bounceToPrev = vi.fn();
    const promptDiscardConflict = vi.fn();

    const outcome = await executeExternalNoteNavigation({
      snapshot: snap({ draft: largeDraft }),
      nextPath: 'Notes/Other.md',
      isSuperseded: () => false,
      cancelDebounce,
      runSave,
      loadNext,
      clearActive,
      bounceToPrev,
      promptDiscardConflict,
    });

    expect(outcome).toBe('loaded');
    expect(cancelDebounce).toHaveBeenCalledTimes(1);
    expect(runSave).toHaveBeenCalledTimes(1);
    expect(loadNext).toHaveBeenCalledWith('Notes/Other.md');
    expect(bounceToPrev).not.toHaveBeenCalled();
    expect(promptDiscardConflict).not.toHaveBeenCalled();
  });

  it('bounces back and offers Discard & leave when external Back/Forward flush hits 409 conflict or network error', async () => {
    const cancelDebounce = vi.fn();
    const runSave = vi.fn(async () => false);
    const loadNext = vi.fn();
    const clearActive = vi.fn();
    const bounceToPrev = vi.fn();
    const promptDiscardConflict = vi.fn();
    const promptDiscardFailedSave = vi.fn();

    const outcome = await executeExternalNoteNavigation({
      snapshot: snap({ draft: 'unsaved change hitting 409' }),
      nextPath: 'Notes/Other.md',
      isSuperseded: () => false,
      cancelDebounce,
      runSave,
      loadNext,
      clearActive,
      bounceToPrev,
      promptDiscardConflict,
      promptDiscardFailedSave,
    });

    expect(outcome).toBe('bounced_save_failed');
    expect(runSave).toHaveBeenCalledTimes(1);
    expect(bounceToPrev).toHaveBeenCalledWith('Notes/Daily.md');
    expect(promptDiscardFailedSave).toHaveBeenCalledWith('Notes/Other.md');
    expect(loadNext).not.toHaveBeenCalled();
    expect(clearActive).not.toHaveBeenCalled();
  });

  it('never discards an active conflict draft on browser Back/Forward — bounces back and opens ConfirmDialog', async () => {
    const cancelDebounce = vi.fn();
    const runSave = vi.fn(async () => true);
    const loadNext = vi.fn();
    const clearActive = vi.fn();
    const bounceToPrev = vi.fn();
    const promptDiscardConflict = vi.fn();

    const outcomeToOther = await executeExternalNoteNavigation({
      snapshot: snap({ draft: 'local conflict draft', hasConflict: true }),
      nextPath: 'Notes/Other.md',
      isSuperseded: () => false,
      cancelDebounce,
      runSave,
      loadNext,
      clearActive,
      bounceToPrev,
      promptDiscardConflict,
    });

    expect(outcomeToOther).toBe('bounced_conflict');
    expect(bounceToPrev).toHaveBeenCalledWith('Notes/Daily.md');
    expect(promptDiscardConflict).toHaveBeenCalledWith('Notes/Other.md');
    expect(runSave).not.toHaveBeenCalled();
    expect(loadNext).not.toHaveBeenCalled();

    // Browser Back to vault root (notePath = null) while conflicted also bounces & prompts.
    bounceToPrev.mockClear();
    promptDiscardConflict.mockClear();
    const outcomeToRoot = await executeExternalNoteNavigation({
      snapshot: snap({ draft: 'local conflict draft', hasConflict: true }),
      nextPath: null,
      isSuperseded: () => false,
      cancelDebounce,
      runSave,
      loadNext,
      clearActive,
      bounceToPrev,
      promptDiscardConflict,
    });
    expect(outcomeToRoot).toBe('bounced_conflict');
    expect(bounceToPrev).toHaveBeenCalledWith('Notes/Daily.md');
    expect(promptDiscardConflict).toHaveBeenCalledWith(null);
    expect(clearActive).not.toHaveBeenCalled();
  });

  it('beforeunload only prompts without firing a raw save, so choosing Stay never causes a false 409', () => {
    const dirty = snap({ draft: 'edited before reload attempt' });
    expect(shouldPromptBeforeUnload(dirty)).toBe(true);
    expect(shouldPromptBeforeUnload(snap())).toBe(false);

    const preventDefault = vi.fn();
    const evt = { preventDefault, returnValue: 'initial' };
    expect(handleBeforeUnloadGuard(dirty, evt)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(evt.returnValue).toBe('');

    // Because beforeunload issued no network request, the pending draft & baseVersion
    // remain completely intact if the user clicks "Stay".
    expect(pendingFlushPayload(dirty)).toEqual({
      path: 'Notes/Daily.md',
      content: 'edited before reload attempt',
      baseVersion: 'v1',
    });
  });

  it('pagehide sends keepalive only on actual unload when non-conflicted, idle, and <= 60 KiB', () => {
    const saveKeepalive = vi.fn(async () => undefined);
    const cancelDebounce = vi.fn();

    // Under 60 KiB: fires keepalive
    expect(
      flushPendingDraftOnPageHide(snap({ draft: 'small edit' }), {
        cancelDebounce,
        saveKeepalive,
      }),
    ).toBe(true);
    expect(saveKeepalive).toHaveBeenCalledTimes(1);
    expect(saveKeepalive).toHaveBeenCalledWith({
      path: 'Notes/Daily.md',
      content: 'small edit',
      baseVersion: 'v1',
    });

    // Over 60 KiB: skipped rather than silently rejected by Chromium's 64 KiB cap
    saveKeepalive.mockClear();
    expect(
      pageHideFlushPayload(snap({ draft: 'x'.repeat(70_000) })),
    ).toBeNull();
    expect(
      flushPendingDraftOnPageHide(snap({ draft: 'x'.repeat(70_000) }), {
        cancelDebounce,
        saveKeepalive,
      }),
    ).toBe(false);
    expect(saveKeepalive).not.toHaveBeenCalled();

    // In-flight save or conflict: skipped
    expect(pageHideFlushPayload(snap({ draft: 'a', inFlightSave: true }))).toBeNull();
    expect(pageHideFlushPayload(snap({ draft: 'a', hasConflict: true }))).toBeNull();
  });

  it('unmount flush uses normal fetch for >64 KiB edits and routes errors to onApiError', async () => {
    const largeDraft = 'B'.repeat(75_000);
    expect(unmountFlushPayload(snap({ draft: largeDraft }))).toEqual({
      path: 'Notes/Daily.md',
      content: largeDraft,
      baseVersion: 'v1',
    });

    const cancelDebounce = vi.fn();
    const onApiError = vi.fn();
    const boom = new Error('409 version_conflict');
    const saveNormal = vi.fn(async () => {
      throw boom;
    });

    const storage = makeMemoryStorage();
    const onDraftPreserved = vi.fn();
    const ok = await flushPendingDraftOnUnmount(snap({ draft: largeDraft }), {
      vaultId: 'v-1',
      storage,
      cancelDebounce,
      saveNormal,
      onApiError,
      onDraftPreserved,
    });

    expect(ok).toBe(false);
    expect(cancelDebounce).toHaveBeenCalledTimes(1);
    expect(saveNormal).toHaveBeenCalledWith({
      path: 'Notes/Daily.md',
      content: largeDraft,
      baseVersion: 'v1',
    });
    expect(onApiError).toHaveBeenCalledWith(boom);
    expect(onDraftPreserved).toHaveBeenCalledWith('save_failed');
    expect(readStashedDraft('v-1', 'Notes/Daily.md', storage)).toMatchObject({
      path: 'Notes/Daily.md',
      content: largeDraft,
      baseVersion: 'v1',
      reason: 'save_failed',
    });

    // Clearing removes the stashed draft cleanly.
    clearStashedDraft('v-1', 'Notes/Daily.md', storage);
    expect(readStashedDraft('v-1', 'Notes/Daily.md', storage)).toBeNull();
  });

  it('preserves active conflict drafts and interrupted in-flight saves in recovery stash on unmount', async () => {
    const storage = makeMemoryStorage();
    const saveNormal = vi.fn(async () => undefined);
    const onApiError = vi.fn();
    const onDraftPreserved = vi.fn();

    // 1. Active conflict draft on unmount -> stashed with reason 'conflict'
    const conflictOk = await flushPendingDraftOnUnmount(
      snap({ draft: 'conflicted local edit', hasConflict: true }),
      {
        vaultId: 'v-1',
        storage,
        cancelDebounce: vi.fn(),
        saveNormal,
        onApiError,
        onDraftPreserved,
      },
    );
    expect(conflictOk).toBe(false);
    expect(saveNormal).not.toHaveBeenCalled();
    expect(onDraftPreserved).toHaveBeenCalledWith('conflict');
    expect(readStashedDraft('v-1', 'Notes/Daily.md', storage)).toMatchObject({
      content: 'conflicted local edit',
      reason: 'conflict',
    });

    // 2. Dirty draft with an in-flight save on unmount -> stashed with reason 'in_flight_save'
    onDraftPreserved.mockClear();
    const inFlightOk = await flushPendingDraftOnUnmount(
      snap({ draft: 'typed mid save', inFlightSave: true }),
      {
        vaultId: 'v-2',
        storage,
        cancelDebounce: vi.fn(),
        saveNormal,
        onApiError,
        onDraftPreserved,
      },
    );
    expect(inFlightOk).toBe(false);
    expect(saveNormal).not.toHaveBeenCalled();
    expect(onDraftPreserved).toHaveBeenCalledWith('in_flight_save');
    expect(readStashedDraft('v-2', 'Notes/Daily.md', storage)).toMatchObject({
      content: 'typed mid save',
      reason: 'in_flight_save',
    });

    // 3. Successful unmount save clears any previous recovery stash
    stashUnsavedDraft(
      'v-3',
      { path: 'Notes/Daily.md', content: 'old', baseVersion: 'v1', reason: 'conflict', savedAt: 1 },
      storage,
    );
    const savedOk = await flushPendingDraftOnUnmount(snap({ draft: 'fresh edit' }), {
      vaultId: 'v-3',
      storage,
      cancelDebounce: vi.fn(),
      saveNormal,
      onApiError,
    });
    expect(savedOk).toBe(true);
    expect(readStashedDraft('v-3', 'Notes/Daily.md', storage)).toBeNull();
  });

  it('reconciles bfcache / disk sync cleanly without false conflict when disk matches local draft', () => {
    // Version unchanged -> no-op
    expect(
      decideDiskSyncReconcile(
        { draft: 'edited', savedContent: 'old', version: 'v1', hasConflict: false },
        { version: 'v1', content: 'old' },
      ),
    ).toEqual({ kind: 'unchanged' });

    // Disk version advanced AND content matches local draft (e.g. pagehide keepalive succeeded before bfcache) -> mark saved!
    expect(
      decideDiskSyncReconcile(
        { draft: 'saved via pagehide', savedContent: 'old', version: 'v1', hasConflict: false },
        { version: 'v2', content: 'saved via pagehide' },
      ),
    ).toEqual({ kind: 'mark_saved_matches_disk' });

    // Disk version advanced AND content differs -> real conflict
    expect(
      decideDiskSyncReconcile(
        { draft: 'my local edit', savedContent: 'old', version: 'v1', hasConflict: false },
        { version: 'v2', content: 'someone else edit' },
      ),
    ).toEqual({ kind: 'conflict_modified' });

    // Clean editor -> reload in place
    expect(
      decideDiskSyncReconcile(
        { draft: 'old', savedContent: 'old', version: 'v1', hasConflict: false },
        { version: 'v2', content: 'newer' },
      ),
    ).toEqual({ kind: 'reload_clean' });
  });
});
