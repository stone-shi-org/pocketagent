import type {
  NoteVaultEvent,
  NoteVaultFileChangedEvent,
  NoteVaultFileDeletedEvent,
  NoteVaultFileRenamedEvent,
  NoteVaultResyncEvent,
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
 * - Active-note events arriving while a save is in flight are deferred and
 *   reconciled once the `PUT` settles, so an outside edit landing after our
 *   save (before the HTTP response returns) is never dropped.
 * - External deletes/renames never discard unsaved local edits.
 */

export type DeferredActiveVaultEvent =
  | NoteVaultFileChangedEvent
  | NoteVaultFileDeletedEvent
  | NoteVaultFileRenamedEvent
  | NoteVaultResyncEvent;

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

export interface SettledSaveState {
  activePath: string | null;
  /** Note version now held by the editor after the in-flight `PUT` settled. */
  settledVersion: string | null;
  /**
   * The `baseVersion` sent on a successful save (`null` when the save failed).
   * Suppresses a delayed watcher echo of the pre-save version if it arrived
   * before our own `settledVersion` echo.
   */
  savedFromVersion?: string | null;
  /**
   * Current disk version reported by a `409 version_conflict` response, if the
   * save failed with a conflict (prevents duplicate banner churn for the same version).
   */
  conflictVersion?: string | null;
  /** True when the editor still has unsaved local edits or an active conflict after settlement. */
  isDirty: boolean;
  /** Paths of notes currently embedded via `![[note]]`. */
  embeddedPaths: readonly string[];
}

export type LiveReloadAction =
  | { kind: 'update_watcher_status'; status: VaultWatcherStatus }
  | { kind: 'update_sync_status'; status: VaultSyncStatus }
  | { kind: 'refresh_worktrees' }
  | { kind: 'refresh_config'; version: string | null }
  | { kind: 'refresh_tree' }
  | { kind: 'refresh_embed'; path: string }
  | { kind: 'defer_until_save_settles'; event: DeferredActiveVaultEvent }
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

    case 'config_changed':
      return [{ kind: 'refresh_config', version: event.version }];

    case 'annotations_changed':
      // PA-281: Annotation sidecar updates never modify note Markdown bytes or dirty drafts.
      return [];

    case 'tree_changed':
      return [{ kind: 'refresh_tree' }];

    case 'vault_resync':
      if (state.inFlightSave && state.activePath) {
        return [{ kind: 'refresh_tree' }, { kind: 'defer_until_save_settles', event }];
      }
      return [{ kind: 'resync_vault', reason: event.reason }];

    case 'file_changed': {
      const actions: LiveReloadAction[] = [];
      // Refresh tree on newly created files or when metadata/size changed.
      actions.push({ kind: 'refresh_tree' });

      if (state.embeddedPaths.includes(event.path)) {
        actions.push({ kind: 'refresh_embed', path: event.path });
      }

      if (state.activePath && event.path === state.activePath) {
        // While our own save is in flight, defer active-note events and reconcile
        // them as soon as the PUT settles so an outside edit arriving after our
        // save lands (before the HTTP response returns) is never dropped.
        if (state.inFlightSave) {
          actions.push({ kind: 'defer_until_save_settles', event });
          return actions;
        }
        // Ignore our own save echo when the version already matches.
        if (state.currentVersion && event.version === state.currentVersion) {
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
        if (state.inFlightSave) {
          actions.push({ kind: 'defer_until_save_settles', event });
          return actions;
        }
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
        if (state.inFlightSave) {
          actions.push({ kind: 'defer_until_save_settles', event });
          return actions;
        }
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

/**
 * Reconciles active-note SSE events deferred while `inFlightSave` was true once
 * the `PUT /api/notes/vaults/:id/note` request settles.
 *
 * Suppresses self-save echoes (`settledVersion`), delayed echoes of the version
 * our save just replaced (`savedFromVersion`, when seen prior to `settledVersion`),
 * and exact duplicates of a `409` conflict version (`conflictVersion`), while
 * surfacing any newer outside edit, delete, rename, or vault resync.
 */
export function reconcileDeferredEventsAfterSave(
  deferredEvents: readonly DeferredActiveVaultEvent[],
  state: SettledSaveState,
): LiveReloadAction[] {
  if (!state.activePath || deferredEvents.length === 0) return [];

  let effectiveEvent: DeferredActiveVaultEvent | null = null;
  let seenSettledVersion = false;

  for (const event of deferredEvents) {
    if (event.type === 'vault_resync') {
      effectiveEvent = event;
      continue;
    }
    if (event.type === 'file_changed') {
      if (event.path !== state.activePath) continue;
      if (state.settledVersion && event.version === state.settledVersion) {
        seenSettledVersion = true;
        effectiveEvent = null;
        continue;
      }
      if (!seenSettledVersion && state.savedFromVersion && event.version === state.savedFromVersion) {
        continue;
      }
      if (state.conflictVersion && event.version === state.conflictVersion) {
        effectiveEvent = null;
        continue;
      }
      effectiveEvent = event;
      continue;
    }
    if (event.type === 'file_deleted') {
      if (event.path !== state.activePath) continue;
      effectiveEvent = event;
      continue;
    }
    if (event.type === 'file_renamed') {
      if (event.fromPath !== state.activePath) continue;
      effectiveEvent = event;
    }
  }

  if (!effectiveEvent) return [];

  const actions = classifyVaultEvent(effectiveEvent, {
    activePath: state.activePath,
    currentVersion: state.settledVersion,
    isDirty: state.isDirty,
    inFlightSave: false,
    embeddedPaths: state.embeddedPaths,
  });

  // Tree and embed refreshes already ran when the event first arrived.
  return actions.filter((a) => a.kind !== 'refresh_tree' && a.kind !== 'refresh_embed');
}
