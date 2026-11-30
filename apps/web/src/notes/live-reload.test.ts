import { describe, expect, it } from 'vitest';
import type { NoteVaultEvent, VaultWatcherStatus } from '@pocketagent/protocol';
import { classifyVaultEvent, type EditorLiveState } from './live-reload.js';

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

  it('waits for an in-flight save to settle instead of racing it', () => {
    const event: NoteVaultEvent = {
      type: 'file_changed',
      vaultId: 'v1',
      path: 'Welcome.md',
      version: 'sha-v2',
      size: 20,
      mtimeMs: 1_700_000_000_000,
      actor: 'user',
      actorLabel: 'user',
      changedAt: 1_700_000_000_000,
    };
    const actions = classifyVaultEvent(event, { ...baseState, inFlightSave: true });
    expect(actions).toEqual([{ kind: 'refresh_tree' }]);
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
});
