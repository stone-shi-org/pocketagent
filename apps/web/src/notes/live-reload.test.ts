import { describe, expect, it } from 'vitest';
import type { NoteVaultEvent, VaultWatcherStatus } from '@pocketagent/protocol';
import {
  classifyVaultEvent,
  reconcileDeferredEventsAfterSave,
  type DeferredActiveVaultEvent,
  type EditorLiveState,
} from './live-reload.js';

const baseState: EditorLiveState = {
  activePath: 'Welcome.md',
  currentVersion: 'sha-v1',
  isDirty: false,
  inFlightSave: false,
  embeddedPaths: ['Embedded.md'],
};

describe('classifyVaultEvent (PA-189)', () => {
  it('reloads in place when the open note changes externally and has no unsaved edits', () => {
    const event: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-v2',
      size: 42,
      mtimeMs: 1_700_000_000_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_000_000,
    };
    const actions = classifyVaultEvent(event, baseState);
    expect(actions).toContainEqual({ kind: 'refresh_tree' });
    expect(actions).toContainEqual({
      kind: 'reload_active_in_place',
      path: 'Welcome.md',
      version: 'sha-v2',
    });
  });

  it('never reloads or silently merges when the open note has unsaved edits; shows conflict banner instead', () => {
    const event: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-v2',
      size: 42,
      mtimeMs: 1_700_000_000_000,
      actor: 'agent:chat-1',
      actorLabel: 'Researcher (Notes chat)',
      changedAt: 1_700_000_000_500,
    };
    const actions = classifyVaultEvent(event, { ...baseState, isDirty: true });
    expect(actions.some((a) => a.kind === 'reload_active_in_place')).toBe(false);
    expect(actions).toContainEqual({
      kind: 'show_modified_conflict',
      path: 'Welcome.md',
      detail: {
        currentVersion: 'sha-v2',
        actor: 'agent:chat-1',
        actorLabel: 'Researcher (Notes chat)',
        changedAt: 1_700_000_000_500,
      },
    });
  });

  it('suppresses self-save echoes when incoming version matches currentVersion', () => {
    const event: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-v1',
      size: 20,
      mtimeMs: 1_700_000_000_000,
      actor: 'user',
      actorLabel: 'user',
      changedAt: 1_700_000_000_000,
    };
    const actions = classifyVaultEvent(event, baseState);
    expect(actions).toEqual([{ kind: 'refresh_tree' }]);
  });

  it('defers active-note events while a save is in flight instead of silently dropping them', () => {
    const changeEvent: DeferredActiveVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-v2',
      size: 20,
      mtimeMs: 1_700_000_000_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_000_000,
    };
    expect(classifyVaultEvent(changeEvent, { ...baseState, inFlightSave: true })).toEqual([
      { kind: 'refresh_tree' },
      { kind: 'defer_until_save_settles', event: changeEvent },
    ]);

    const delEvent: DeferredActiveVaultEvent = {
      type: 'file_deleted',
      vaultId: 'v1',
      path: 'Welcome.md',
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_001_000,
    };
    expect(classifyVaultEvent(delEvent, { ...baseState, inFlightSave: true })).toEqual([
      { kind: 'refresh_tree' },
      { kind: 'defer_until_save_settles', event: delEvent },
    ]);

    const renameEvent: DeferredActiveVaultEvent = {
      type: 'file_renamed',
      vaultId: 'v1',
      fromPath: 'Welcome.md',
      toPath: 'Home.md',
      version: 'sha-v2',
      size: 20,
      mtimeMs: 1_700_000_002_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_002_000,
    };
    expect(classifyVaultEvent(renameEvent, { ...baseState, inFlightSave: true })).toEqual([
      { kind: 'refresh_tree' },
      { kind: 'defer_until_save_settles', event: renameEvent },
    ]);

    const resyncEvent: DeferredActiveVaultEvent = {
      type: 'vault_resync',
      vaultId: 'v1',
      changedAt: 1_700_000_003_000,
      reason: '600 files changed',
    };
    expect(classifyVaultEvent(resyncEvent, { ...baseState, inFlightSave: true })).toEqual([
      { kind: 'refresh_tree' },
      { kind: 'defer_until_save_settles', event: resyncEvent },
    ]);
  });

  it('protects unsaved local edits when the open note is deleted or renamed externally', () => {
    const delEvent: NoteVaultEvent = {
      type: 'file_deleted',
      vaultId: 'v1',
      path: 'Welcome.md',
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_001_000,
    };
    expect(classifyVaultEvent(delEvent, { ...baseState, isDirty: true })).toContainEqual({
      kind: 'show_deleted_conflict',
      path: 'Welcome.md',
      actorLabel: 'external',
      changedAt: 1_700_000_001_000,
    });
    expect(classifyVaultEvent(delEvent, { ...baseState, isDirty: false })).toContainEqual({
      kind: 'show_deleted_notice',
      path: 'Welcome.md',
      actorLabel: 'external',
      changedAt: 1_700_000_001_000,
    });

    const renameEvent: NoteVaultEvent = {
      type: 'file_renamed',
      vaultId: 'v1',
      fromPath: 'Welcome.md',
      toPath: 'Home.md',
      version: 'sha-v1',
      size: 20,
      mtimeMs: 1_700_000_002_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_002_000,
    };
    expect(classifyVaultEvent(renameEvent, { ...baseState, isDirty: false })).toContainEqual({
      kind: 'follow_active_rename',
      fromPath: 'Welcome.md',
      toPath: 'Home.md',
      version: 'sha-v1',
    });
    expect(classifyVaultEvent(renameEvent, { ...baseState, isDirty: true })).toContainEqual({
      kind: 'show_renamed_conflict',
      fromPath: 'Welcome.md',
      toPath: 'Home.md',
      detail: {
        currentVersion: 'sha-v1',
        actor: 'external',
        actorLabel: 'external',
        changedAt: 1_700_000_002_000,
      },
    });
  });

  it('invalidates cached embedded notes when a target note changes and surfaces watcher status', () => {
    const embedEvt: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Embedded.md',
      version: 'sha-e2',
      size: 15,
      mtimeMs: 1_700_000_003_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_003_000,
    };
    expect(classifyVaultEvent(embedEvt, baseState)).toContainEqual({
      kind: 'refresh_embed',
      path: 'Embedded.md',
    });

    const degraded: VaultWatcherStatus = {
      state: 'degraded',
      mode: 'polling',
      watchedDirs: 0,
      rescanIntervalMs: 15_000,
      errorCode: 'ENOSPC',
      message: 'Watch limit reached',
      lastScanAt: null,
      degradedSince: 1_700_000_003_000,
    };
    expect(
      classifyVaultEvent({ type: 'watcher_status', vaultId: 'v1', status: degraded }, baseState),
    ).toEqual([{ kind: 'update_watcher_status', status: degraded }]);
  });

  it('handles PA-190 sync_status, worktrees_changed, and connected.syncStatus events', () => {
    const syncStatus = {
      state: 'conflict' as const,
      paused: true,
      intervalSeconds: 300,
      hasRemote: true,
      remoteName: 'origin',
      upstreamRef: 'origin/main',
      ahead: 1,
      behind: 1,
      dirtyCount: 0,
      lastSyncAt: 1_700_000_000_000,
      lastAttemptAt: 1_700_000_005_000,
      lastError: 'Sync conflict in 1 file',
      waitingForTurn: false,
      conflict: null,
    };
    expect(
      classifyVaultEvent({ type: 'sync_status', vaultId: 'v1', status: syncStatus }, baseState),
    ).toEqual([{ kind: 'update_sync_status', status: syncStatus }]);

    expect(
      classifyVaultEvent({ type: 'worktrees_changed', vaultId: 'v1', changedAt: 1_700_000_006_000 }, baseState),
    ).toEqual([{ kind: 'refresh_worktrees' }]);

    expect(
      classifyVaultEvent(
        { type: 'config_changed', vaultId: 'v1', version: 'sha-cfg-1', changedAt: 1_700_000_007_000 },
        baseState,
      ),
    ).toEqual([{ kind: 'refresh_config', version: 'sha-cfg-1' }]);

    const watcherStatus: VaultWatcherStatus = {
      state: 'watching',
      mode: 'per_dir',
      watchedDirs: 3,
      rescanIntervalMs: 15_000,
      errorCode: null,
      message: null,
      lastScanAt: 1_700_000_000_000,
      degradedSince: null,
    };
    expect(
      classifyVaultEvent(
        { type: 'connected', vaultId: 'v1', watcherStatus, syncStatus },
        baseState,
      ),
    ).toEqual([
      { kind: 'update_watcher_status', status: watcherStatus },
      { kind: 'update_sync_status', status: syncStatus },
    ]);
  });

  it('reloads a clean open note in place after edits from BOTH Pocket Agent and coding agents (PA-191 AC)', () => {
    const pocketEdit: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-pocket-v2',
      size: 64,
      mtimeMs: 1_700_000_010_000,
      actor: 'agent:planner-chat-42',
      actorLabel: 'Vault Editor',
      changedAt: 1_700_000_010_000,
    };
    const pocketActions = classifyVaultEvent(pocketEdit, baseState);
    expect(pocketActions).toContainEqual({ kind: 'refresh_tree' });
    expect(pocketActions).toContainEqual({
      kind: 'reload_active_in_place',
      path: 'Welcome.md',
      version: 'sha-pocket-v2',
    });

    const codingEdit: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-coding-v3',
      size: 80,
      mtimeMs: 1_700_000_020_000,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_700_000_020_000,
    };
    const codingActions = classifyVaultEvent(codingEdit, {
      ...baseState,
      currentVersion: 'sha-pocket-v2',
    });
    expect(codingActions).toContainEqual({ kind: 'refresh_tree' });
    expect(codingActions).toContainEqual({
      kind: 'reload_active_in_place',
      path: 'Welcome.md',
      version: 'sha-coding-v3',
    });

    // When the user has unsaved edits, coding-agent edits also open a conflict banner rather than overwriting.
    const dirtyCodingActions = classifyVaultEvent(codingEdit, {
      ...baseState,
      isDirty: true,
    });
    expect(dirtyCodingActions.some((a) => a.kind === 'reload_active_in_place')).toBe(false);
    expect(dirtyCodingActions).toContainEqual({
      kind: 'show_modified_conflict',
      path: 'Welcome.md',
      detail: {
        currentVersion: 'sha-coding-v3',
        actor: 'external',
        actorLabel: 'external',
        changedAt: 1_700_000_020_000,
      },
    });
  });
});

describe('reconcileDeferredEventsAfterSave (PA-189)', () => {
  const makeChange = (version: string, actor = 'external', changedAt = 1_700_000_000_000): DeferredActiveVaultEvent => ({
    type: 'file_changed',
    vaultId: 'v1',
    path: 'Welcome.md',
    version,
    size: 42,
    mtimeMs: changedAt,
    actor,
    actorLabel: actor,
    changedAt,
  });

  it('suppresses our own save echo and delayed pre-save echo', () => {
    expect(
      reconcileDeferredEventsAfterSave([makeChange('sha-va', 'user')], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      }),
    ).toEqual([]);

    expect(
      reconcileDeferredEventsAfterSave([makeChange('sha-v0', 'external'), makeChange('sha-va', 'user')], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      }),
    ).toEqual([]);
  });

  it('reloads in place when an outside edit V_B arrives after our save V_A before PUT returns (clean editor)', () => {
    const actions = reconcileDeferredEventsAfterSave(
      [makeChange('sha-va', 'user', 1_000), makeChange('sha-vb', 'external', 1_100)],
      {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      },
    );
    expect(actions).toEqual([
      { kind: 'reload_active_in_place', path: 'Welcome.md', version: 'sha-vb' },
    ]);
  });

  it('shows conflict banner (never reloads silently) when an outside edit V_B arrives while user kept typing during PUT', () => {
    const actions = reconcileDeferredEventsAfterSave(
      [makeChange('sha-vb', 'agent:chat-1', 1_200)],
      {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: true,
        embeddedPaths: [],
      },
    );
    expect(actions).toEqual([
      {
        kind: 'show_modified_conflict',
        path: 'Welcome.md',
        detail: {
          currentVersion: 'sha-vb',
          actor: 'agent:chat-1',
          actorLabel: 'agent:chat-1',
          changedAt: 1_200,
        },
      },
    ]);
  });

  it('detects an outside revert back to V_0 occurring AFTER our save echo V_A', () => {
    const actions = reconcileDeferredEventsAfterSave(
      [makeChange('sha-va', 'user', 1_000), makeChange('sha-v0', 'external', 1_100)],
      {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      },
    );
    expect(actions).toEqual([
      { kind: 'reload_active_in_place', path: 'Welcome.md', version: 'sha-v0' },
    ]);
  });

  it('suppresses exact 409 conflictVersion echo but upgrades banner if an even newer V_C arrived', () => {
    expect(
      reconcileDeferredEventsAfterSave([makeChange('sha-vb', 'external', 1_100)], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-v0',
        savedFromVersion: null,
        conflictVersion: 'sha-vb',
        isDirty: true,
        embeddedPaths: [],
      }),
    ).toEqual([]);

    const upgraded = reconcileDeferredEventsAfterSave(
      [makeChange('sha-vb', 'external', 1_100), makeChange('sha-vc', 'external', 1_200)],
      {
        activePath: 'Welcome.md',
        settledVersion: 'sha-v0',
        savedFromVersion: null,
        conflictVersion: 'sha-vb',
        isDirty: true,
        embeddedPaths: [],
      },
    );
    expect(upgraded).toEqual([
      {
        kind: 'show_modified_conflict',
        path: 'Welcome.md',
        detail: {
          currentVersion: 'sha-vc',
          actor: 'external',
          actorLabel: 'external',
          changedAt: 1_200,
        },
      },
    ]);
  });

  it('reconciles deferred file_deleted, file_renamed, and vault_resync once the save settles', () => {
    const deleted: DeferredActiveVaultEvent = {
      type: 'file_deleted',
      vaultId: 'v1',
      path: 'Welcome.md',
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_500,
    };
    expect(
      reconcileDeferredEventsAfterSave([makeChange('sha-va', 'user', 1_000), deleted], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      }),
    ).toEqual([
      { kind: 'show_deleted_notice', path: 'Welcome.md', actorLabel: 'external', changedAt: 1_500 },
    ]);
    expect(
      reconcileDeferredEventsAfterSave([deleted], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: true,
        embeddedPaths: [],
      }),
    ).toEqual([
      { kind: 'show_deleted_conflict', path: 'Welcome.md', actorLabel: 'external', changedAt: 1_500 },
    ]);

    const renamed: DeferredActiveVaultEvent = {
      type: 'file_renamed',
      vaultId: 'v1',
      fromPath: 'Welcome.md',
      toPath: 'Moved.md',
      version: 'sha-va',
      size: 42,
      mtimeMs: 1_600,
      actor: 'external',
      actorLabel: 'external',
      changedAt: 1_600,
    };
    expect(
      reconcileDeferredEventsAfterSave([makeChange('sha-va', 'user', 1_000), renamed], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      }),
    ).toEqual([
      { kind: 'follow_active_rename', fromPath: 'Welcome.md', toPath: 'Moved.md', version: 'sha-va' },
    ]);

    const resync: DeferredActiveVaultEvent = {
      type: 'vault_resync',
      vaultId: 'v1',
      changedAt: 1_700,
      reason: '600 files changed',
    };
    expect(
      reconcileDeferredEventsAfterSave([resync], {
        activePath: 'Welcome.md',
        settledVersion: 'sha-va',
        savedFromVersion: 'sha-v0',
        isDirty: false,
        embeddedPaths: [],
      }),
    ).toEqual([{ kind: 'resync_vault', reason: '600 files changed' }]);
  });
});
