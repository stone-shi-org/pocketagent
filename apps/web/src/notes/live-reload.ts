import type {
  NoteVaultEvent,
  NoteVersionConflictDetail,
  VaultSyncStatus,
  VaultWatcherStatus,
} from '@pocketagent/protocol';

/**
 * PA-189 (Notes 2): Pure event-to-action classifier for `NotesVaultPage`.
 *
 * Isolates the live-reload / conflict invariants from React hooks so unit tests
 * can assert that:
 * - Clean open notes reload in place.
 * - Dirty open notes NEVER reload silently and NEVER merge silently.
 * - Self-save echoes (`event.version === currentVersion`) are ignored.
 * - External deletes/renames never discard unsaved local edits.
 */

export interface EditorLiveState {
  activePath: string | null;
  /** Currently loaded note's SHA-256 version (`null` for non-markdown attachments or no open file). */
  currentVersion: string | null;
  /** True when the user has unsaved local edits (`draft !== savedContent`) or an unresolved conflict. */
  isDirty: boolean;
  /** True while this tab has an active `PUT /api/notes/vaults/:id/note` request in flight. */
  inFlightSave: boolean;
  /** Paths of notes currently embedded via `![[note]]` in Read mode. */
  embeddedPaths: readonly string[];
}

export type LiveReloadAction =
  | { kind: 'update_watcher_status'; status: VaultWatcherStatus }
  | { kind: 'update_sync_status'; status: VaultSyncStatus }
  | { kind: 'refresh_worktrees' }
  | { kind: 'refresh_tree' }
  | { kind: 'refresh_embed'; path: string }
  | { kind: 'reload_active_in_place'; path: string; version: string }
  | { kind: 'show_modified_conflict'; path: string; detail: NoteVersionConflictDetail }
  | { kind: 'follow_active_rename'; fromPath: string; toPath: string; version: string }
  | {
      kind: 'show_renamed_conflict';
      fromPath: string;
      toPath: string;
      detail: NoteVersionConflictDetail;
    }
  | { kind: 'show_deleted_notice'; path: string; actorLabel: string; changedAt: number }
  | { kind: 'show_deleted_conflict'; path: string; actorLabel: string; changedAt: number }
  | { kind: 'resync_vault'; reason: string };

export function classifyVaultEvent(event: NoteVaultEvent, state: EditorLiveState): LiveReloadAction[] {
  switch (event.type) {
    case 'connected': {
      const actions: LiveReloadAction[] = [
        { kind: 'update_watcher_status', status: event.watcherStatus },
      ];
      if (event.syncStatus) {
        actions.push({ kind: 'update_sync_status', status: event.syncStatus });
      }
      return actions;
    }

    case 'watcher_status':
      return [{ kind: 'update_watcher_status', status: event.status }];

    case 'sync_status':
      return [{ kind: 'update_sync_status', status: event.status }];

    case 'worktrees_changed':
      return [{ kind: 'refresh_worktrees' }];

    case 'tree_changed':
      return [{ kind: 'refresh_tree' }];

    case 'vault_resync':
      return [{ kind: 'resync_vault', reason: event.reason }];

    case 'file_changed': {
      const actions: LiveReloadAction[] = [];
      // Refresh tree on newly created files or when metadata/size changed.
      actions.push({ kind: 'refresh_tree' });

      if (state.embeddedPaths.includes(event.path)) {
        actions.push({ kind: 'refresh_embed', path: event.path });
      }

      if (state.activePath && event.path === state.activePath) {
        // Ignore our own save echo when the version already matches.
        if (state.currentVersion && event.version === state.currentVersion) {
          return actions;
        }
        // While our own save is in flight, let the HTTP response settle (either
        // updating `currentVersion` or returning `409 version_conflict`).
        if (state.inFlightSave) {
          return actions;
        }
        if (state.isDirty) {
          actions.push({
            kind: 'show_modified_conflict',
            path: event.path,
            detail: {
              currentVersion: event.version,
              actor: event.actor,
              actorLabel: event.actorLabel,
              changedAt: event.changedAt,
            },
          });
        } else {
          actions.push({
            kind: 'reload_active_in_place',
            path: event.path,
            version: event.version,
          });
        }
      }
      return actions;
    }

    case 'file_deleted': {
      const actions: LiveReloadAction[] = [{ kind: 'refresh_tree' }];
      if (state.embeddedPaths.includes(event.path)) {
        actions.push({ kind: 'refresh_embed', path: event.path });
      }
      if (state.activePath && event.path === state.activePath) {
        if (state.isDirty) {
          actions.push({
            kind: 'show_deleted_conflict',
            path: event.path,
            actorLabel: event.actorLabel,
            changedAt: event.changedAt,
          });
        } else {
          actions.push({
            kind: 'show_deleted_notice',
            path: event.path,
            actorLabel: event.actorLabel,
            changedAt: event.changedAt,
          });
        }
      }
      return actions;
    }

    case 'file_renamed': {
      const actions: LiveReloadAction[] = [{ kind: 'refresh_tree' }];
      if (state.embeddedPaths.includes(event.fromPath) || state.embeddedPaths.includes(event.toPath)) {
        actions.push({ kind: 'refresh_embed', path: event.fromPath });
      }
      if (state.activePath && event.fromPath === state.activePath) {
        if (state.isDirty) {
          actions.push({
            kind: 'show_renamed_conflict',
            fromPath: event.fromPath,
            toPath: event.toPath,
            detail: {
              currentVersion: event.version,
              actor: event.actor,
              actorLabel: event.actorLabel,
              changedAt: event.changedAt,
            },
          });
        } else {
          actions.push({
            kind: 'follow_active_rename',
            fromPath: event.fromPath,
            toPath: event.toPath,
            version: event.version,
          });
        }
      }
      return actions;
    }
  }
}
