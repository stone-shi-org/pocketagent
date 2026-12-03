import crypto from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import {
  classifyTaskStatus,
  evaluateTaskQuery,
  formatLocalIsoDate,
  parseTaskQuery,
  parseTasksFromMarkdown,
  spliceToggleTaskInMarkdown,
  spliceUpdateTaskInMarkdown,
  type DocWorkspace,
  type NoteTaskItem,
  type NoteTasksQueryResponse,
  type NoteVaultEvent,
  type ParsedNoteTask,
  type TaskPriority,
  type ToggleNoteTaskRequest,
  type ToggleNoteTaskResponse,
  type UpdateNoteTaskRequest,
  type UpdateNoteTaskResponse,
} from '@pocketagent/protocol';
import {
  DocVersionConflictError,
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  isHiddenWorkspacePath,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { isMarkdownPath } from './link-parser.js';
import { isObsidianPath } from './obsidian-config.js';
import type { NotesSyncService } from './sync.js';

/**
 * PA-203 (Notes v2 Foundation): Derived SQLite task index per Notes vault.
 *
 * Design invariants (matching PA-193's `NotesLinkIndexService`):
 * - Strictly derived inside SQLite (`note_task_file_state`,
 *   `note_task_parsed_cache`, `note_tasks`) — never writes metadata files into
 *   a vault or `.obsidian/`.
 * - Content-addressed: indexing an unchanged file (`sha256` match) performs zero
 *   reads, zero parses, and zero DB writes (a true no-op). Identical file content
 *   reuses `note_task_parsed_cache`.
 * - Maintained live via `docWorkspaces.onWorkspaceEvents` and cleared on vault
 *   deletion (`ON DELETE CASCADE` + `onWorkspaceDeleted` cache release).
 * - Mutations (`toggleTask`, `updateTask`) splice only the affected task line
 *   with optimistic-concurrency `baseVersion` under `NotesSyncService`'s vault
 *   write lock, always writing Dataview inline fields.
 */

const MAX_INDEXABLE_NOTE_BYTES = 5 * 1024 * 1024;
const RECENT_MTIME_GUARD_MS = 5_000;

export interface TaskIndexStats {
  filesParsed: number;
  cacheHits: number;
  skippedUnchanged: number;
  dbWrites: number;
  diskWalks: number;
}

export interface NotesTaskIndexServiceOptions {
  db: Database.Database;
  docWorkspaces: DocWorkspaceService;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  /** Injectable clock for deterministic `today` dates in tests. */
  now?: () => Date;
}

interface NoteTaskFileStateRow {
  workspace_id: string;
  rel_path: string;
  sha256: string;
  updated_at: number;
}

interface NoteTaskRow {
  id: number;
  workspace_id: string;
  rel_path: string;
  line: number;
  status_char: string;
  text: string;
  raw_line: string;
  due: string | null;
  scheduled: string | null;
  start: string | null;
  created: string | null;
  completion: string | null;
  cancelled: string | null;
  priority: TaskPriority | null;
  repeat: string | null;
  tags_json: string;
  block_id: string | null;
  sha256: string;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelInput(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function rowToTaskItem(row: NoteTaskRow): NoteTaskItem {
  return {
    vaultId: row.workspace_id,
    path: row.rel_path,
    line: row.line,
    statusChar: row.status_char,
    status: classifyTaskStatus(row.status_char),
    text: row.text,
    rawLine: row.raw_line,
    due: row.due,
    scheduled: row.scheduled,
    start: row.start,
    created: row.created,
    completion: row.completion,
    cancelled: row.cancelled,
    priority: row.priority,
    repeat: row.repeat,
    tags: parseJsonStringArray(row.tags_json),
    blockId: row.block_id,
    fileVersion: row.sha256,
  };
}

function parsedTaskToItem(
  vaultId: string,
  relPath: string,
  fileVersion: string,
  task: ParsedNoteTask,
): NoteTaskItem {
  return {
    vaultId,
    path: relPath,
    line: task.line,
    statusChar: task.statusChar,
    status: task.status,
    text: task.text,
    rawLine: task.rawLine,
    due: task.due,
    scheduled: task.scheduled,
    start: task.start,
    created: task.created,
    completion: task.completion,
    cancelled: task.cancelled,
    priority: task.priority,
    repeat: task.repeat,
    tags: task.tags,
    blockId: task.blockId,
    fileVersion,
  };
}

export class NotesTaskIndexService {
  private readonly db: Database.Database;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly now: () => Date;
  private notesSync: NotesSyncService | null = null;
  private readonly unsubscribeEvents: () => void;
  private readonly unsubscribeDeleted: () => void;

  /** Tracks vaults that have completed at least one full disk walk since boot. */
  private readonly indexedVaults = new Set<string>();

  /** Observable counters so tests can verify unchanged files perform zero parses/writes. */
  readonly stats: TaskIndexStats = {
    filesParsed: 0,
    cacheHits: 0,
    skippedUnchanged: 0,
    dbWrites: 0,
    diskWalks: 0,
  };

  constructor(opts: NotesTaskIndexServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => new Date());

    this.unsubscribeEvents = this.docWorkspaces.onWorkspaceEvents((event) => {
      this.handleWorkspaceEvent(event);
    });

    this.unsubscribeDeleted = this.docWorkspaces.onWorkspaceDeleted((workspaceId) => {
      this.clearVaultCache(workspaceId);
    });
  }

  attachSyncService(notesSync: NotesSyncService): void {
    this.notesSync = notesSync;
  }

  clearVaultCache(vaultId: string): void {
    this.indexedVaults.delete(vaultId);
  }

  hasVaultCache(vaultId: string): boolean {
    return this.indexedVaults.has(vaultId);
  }

  resetStats(): void {
    this.stats.filesParsed = 0;
    this.stats.cacheHits = 0;
    this.stats.skippedUnchanged = 0;
    this.stats.dbWrites = 0;
    this.stats.diskWalks = 0;
  }

  close(): void {
    this.unsubscribeEvents();
    this.unsubscribeDeleted();
    this.indexedVaults.clear();
  }

  private requireNotesVault(vaultId: string): DocWorkspace {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return ws;
  }

  private assertEditableNotePath(relPath: string): void {
    if (isObsidianPath(relPath)) {
      throw new DocWorkspaceValidationError(
        'Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.',
      );
    }
    if (isProtectedWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to protected vault metadata path is not allowed: ${relPath}`);
    }
    if (isHiddenWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to hidden vault path is not allowed: ${relPath}`);
    }
    if (!isMarkdownPath(relPath)) {
      throw new DocWorkspaceValidationError(`Tasks can only be modified inside Markdown notes: ${relPath}`);
    }
  }

  private handleWorkspaceEvent(event: NoteVaultEvent): void {
    const ws = this.docWorkspaces.get(event.vaultId);
    if (!ws || ws.kind !== 'notes') return;

    try {
      switch (event.type) {
        case 'file_changed': {
          if (isMarkdownPath(event.path)) {
            this.indexFile(event.vaultId, event.path, { knownSha256: event.version });
          }
          break;
        }
        case 'file_deleted': {
          this.deleteIndexedFileRows(event.vaultId, event.path);
          break;
        }
        case 'file_renamed': {
          this.deleteIndexedFileRows(event.vaultId, event.fromPath);
          if (isMarkdownPath(event.toPath)) {
            this.indexFile(event.vaultId, event.toPath, { knownSha256: event.version });
          }
          break;
        }
        case 'vault_resync': {
          this.indexedVaults.delete(event.vaultId);
          this.ensureVaultIndexed(event.vaultId, { forceDiskWalk: true });
          break;
        }
        case 'watcher_status': {
          if (event.status.state !== 'watching') {
            this.indexedVaults.delete(event.vaultId);
          }
          break;
        }
        default:
          break;
      }
    } catch (err) {
      this.logger?.warn(
        { vaultId: event.vaultId, eventType: event.type, err: err instanceof Error ? err.message : String(err) },
        'notes task index live update failed',
      );
    }
  }

  private deleteIndexedFileRows(vaultId: string, relPath: string): boolean {
    const existing = this.db
      .prepare('SELECT 1 FROM note_task_file_state WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, relPath) as { 1: number } | undefined;
    if (!existing) return false;
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM note_tasks WHERE workspace_id = ? AND rel_path = ?').run(vaultId, relPath);
      this.db
        .prepare('DELETE FROM note_task_file_state WHERE workspace_id = ? AND rel_path = ?')
        .run(vaultId, relPath);
    });
    tx();
    this.stats.dbWrites++;
    return true;
  }

  /**
   * Content-addressed single-file task indexer.
   * No-op with zero parses and zero DB writes when the file's `sha256` already
   * matches `note_task_file_state`.
   */
  indexFile(
    vaultId: string,
    relPathRaw: string,
    opts?: {
      knownSha256?: string;
      forceHashCheck?: boolean;
      diskStat?: { absPath: string; size: number; mtimeMs: number };
    },
  ): { changed: boolean; reparsed: boolean } {
    this.requireNotesVault(vaultId);
    const relPath = normalizeRelInput(relPathRaw);
    if (
      !relPath ||
      isObsidianPath(relPath) ||
      isProtectedWorkspacePath(relPath) ||
      isHiddenWorkspacePath(relPath) ||
      !isMarkdownPath(relPath)
    ) {
      return { changed: false, reparsed: false };
    }

    const existingState = this.db
      .prepare('SELECT * FROM note_task_file_state WHERE workspace_id = ? AND rel_path = ?')
      .get(vaultId, relPath) as NoteTaskFileStateRow | undefined;

    // Fast path 1: verified `sha256` supplied by workspace event matches indexed state.
    if (opts?.knownSha256 && existingState && existingState.sha256 === opts.knownSha256) {
      this.stats.skippedUnchanged++;
      return { changed: false, reparsed: false };
    }

    let absPath: string;
    let size: number;
    let mtimeMs: number;
    if (opts?.diskStat) {
      absPath = opts.diskStat.absPath;
      size = opts.diskStat.size;
      mtimeMs = opts.diskStat.mtimeMs;
    } else {
      try {
        const resolved = this.docWorkspaces.resolveExistingPath(vaultId, relPath);
        absPath = resolved.absPath;
      } catch {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false };
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absPath);
      } catch {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false };
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        const deleted = this.deleteIndexedFileRows(vaultId, relPath);
        return { changed: deleted, reparsed: false };
      }
      size = stat.size;
      mtimeMs = Math.floor(stat.mtimeMs);
    }

    if (size > MAX_INDEXABLE_NOTE_BYTES) {
      return { changed: false, reparsed: false };
    }

    // Fast path 2: `doc_files` proves `(size, mtime_ms)` and `sha256` unchanged.
    if (!opts?.forceHashCheck && existingState) {
      const docFileRow = this.db
        .prepare('SELECT size, mtime_ms, sha256 FROM doc_files WHERE workspace_id = ? AND rel_path = ?')
        .get(vaultId, relPath) as { size: number; mtime_ms: number; sha256: string } | undefined;
      if (
        docFileRow &&
        docFileRow.size === size &&
        docFileRow.mtime_ms === mtimeMs &&
        docFileRow.sha256 === existingState.sha256 &&
        Math.abs(Date.now() - mtimeMs) >= RECENT_MTIME_GUARD_MS
      ) {
        this.stats.skippedUnchanged++;
        return { changed: false, reparsed: false };
      }
    }

    let buf: Buffer;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      const deleted = this.deleteIndexedFileRows(vaultId, relPath);
      return { changed: deleted, reparsed: false };
    }
    const sha256 = sha256Buffer(buf);
    if (existingState && existingState.sha256 === sha256) {
      this.stats.skippedUnchanged++;
      return { changed: false, reparsed: false };
    }

    // Content-addressed parse cache lookup by `sha256`.
    let parsedTasks: ParsedNoteTask[];
    let reparsed = false;
    const cachedRow = this.db
      .prepare('SELECT tasks_json FROM note_task_parsed_cache WHERE sha256 = ?')
      .get(sha256) as { tasks_json: string } | undefined;
    if (cachedRow) {
      try {
        const loaded: unknown = JSON.parse(cachedRow.tasks_json);
        if (Array.isArray(loaded)) {
          parsedTasks = loaded as ParsedNoteTask[];
          this.stats.cacheHits++;
        } else {
          parsedTasks = parseTasksFromMarkdown(buf.toString('utf8'));
          reparsed = true;
          this.stats.filesParsed++;
        }
      } catch {
        parsedTasks = parseTasksFromMarkdown(buf.toString('utf8'));
        reparsed = true;
        this.stats.filesParsed++;
      }
    } else {
      parsedTasks = parseTasksFromMarkdown(buf.toString('utf8'));
      reparsed = true;
      this.stats.filesParsed++;
    }

    const now = Date.now();
    const writeTx = this.db.transaction(() => {
      if (reparsed) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO note_task_parsed_cache (sha256, tasks_json, updated_at)
             VALUES (?, ?, ?)`,
          )
          .run(sha256, JSON.stringify(parsedTasks), now);
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO note_task_file_state (workspace_id, rel_path, sha256, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(vaultId, relPath, sha256, now);

      this.db.prepare('DELETE FROM note_tasks WHERE workspace_id = ? AND rel_path = ?').run(vaultId, relPath);
      if (parsedTasks.length > 0) {
        const insertTask = this.db.prepare(
          `INSERT INTO note_tasks (
             workspace_id, rel_path, line, status_char, text, raw_line,
             due, scheduled, start, created, completion, cancelled,
             priority, repeat, tags_json, block_id, sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const t of parsedTasks) {
          insertTask.run(
            vaultId,
            relPath,
            t.line,
            t.statusChar,
            t.text,
            t.rawLine,
            t.due,
            t.scheduled,
            t.start,
            t.created,
            t.completion,
            t.cancelled,
            t.priority,
            t.repeat,
            JSON.stringify(t.tags),
            t.blockId,
            sha256,
          );
        }
      }
    });
    writeTx();
    this.stats.dbWrites++;
    return { changed: true, reparsed };
  }

  /**
   * Ensures every non-ignored Markdown note in `vaultId` is reflected in
   * `note_tasks`. Skips full disk walks when the live watcher is active and the
   * vault has already been indexed once since boot (unless `forceDiskWalk` is set).
   */
  ensureVaultIndexed(vaultId: string, opts?: { forceDiskWalk?: boolean }): void {
    this.requireNotesVault(vaultId);
    const watcherActive = this.docWorkspaces.getWatcherStatus(vaultId).state === 'watching';
    if (!opts?.forceDiskWalk && watcherActive && this.indexedVaults.has(vaultId)) {
      return;
    }

    this.stats.diskWalks++;
    const { items, truncated } = this.docWorkspaces.listWorkspaceDiskFiles(vaultId);
    const seenMdPaths = new Set<string>();

    for (const item of items) {
      if (item.isDir || !isMarkdownPath(item.relPath)) continue;
      seenMdPaths.add(item.relPath);
      this.indexFile(vaultId, item.relPath, {
        diskStat: { absPath: item.absPath, size: item.size, mtimeMs: item.mtimeMs },
      });
    }

    if (!truncated) {
      const indexedRows = this.db
        .prepare('SELECT rel_path FROM note_task_file_state WHERE workspace_id = ?')
        .all(vaultId) as Array<{ rel_path: string }>;
      for (const row of indexedRows) {
        if (!seenMdPaths.has(row.rel_path)) {
          this.deleteIndexedFileRows(vaultId, row.rel_path);
        }
      }
    }

    this.indexedVaults.add(vaultId);
  }

  queryTasks(
    vaultId: string,
    rawQuery = '',
    opts?: { today?: string; defaultLimit?: number; maxLimit?: number },
  ): NoteTasksQueryResponse {
    this.requireNotesVault(vaultId);
    this.ensureVaultIndexed(vaultId);

    const todayIso = opts?.today ?? formatLocalIsoDate(this.now());
    const parsed = parseTaskQuery(rawQuery);
    const rows = this.db
      .prepare('SELECT * FROM note_tasks WHERE workspace_id = ? ORDER BY rel_path ASC, line ASC')
      .all(vaultId) as NoteTaskRow[];
    const allTasks = rows.map(rowToTaskItem);

    const evaluated = evaluateTaskQuery(allTasks, parsed, todayIso, {
      defaultLimit: opts?.defaultLimit,
      maxLimit: opts?.maxLimit,
    });

    return {
      vaultId,
      query: rawQuery,
      today: todayIso,
      total: evaluated.total,
      truncated: evaluated.truncated,
      unsupportedLines: parsed.unsupportedLines,
      groupBy: parsed.groupBy,
      tasks: evaluated.tasks,
      ...(evaluated.groups !== undefined ? { groups: evaluated.groups } : {}),
    };
  }

  /**
   * PA-207 (Notes v2 5): Returns all tasks in `vaultId` whose `due`, `scheduled`,
   * or `start` date falls within the inclusive `[fromIso, toIso]` date range.
   */
  listDatedTasksInRange(vaultId: string, fromIso: string, toIso: string): NoteTaskItem[] {
    this.requireNotesVault(vaultId);
    this.ensureVaultIndexed(vaultId);

    const rows = this.db
      .prepare(
        `SELECT * FROM note_tasks
         WHERE workspace_id = ?
           AND (
             (due IS NOT NULL AND due >= ? AND due <= ?)
             OR (scheduled IS NOT NULL AND scheduled >= ? AND scheduled <= ?)
             OR (start IS NOT NULL AND start >= ? AND start <= ?)
           )
         ORDER BY rel_path ASC, line ASC`,
      )
      .all(vaultId, fromIso, toIso, fromIso, toIso, fromIso, toIso) as NoteTaskRow[];
    return rows.map(rowToTaskItem);
  }

  private runUnderSyncLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
    if (this.notesSync) {
      return this.notesSync.withVaultWriteLock(vaultId, fn);
    }
    return fn();
  }

  async toggleTask(
    vaultId: string,
    request: ToggleNoteTaskRequest,
    opts?: { today?: string },
  ): Promise<ToggleNoteTaskResponse> {
    this.requireNotesVault(vaultId);
    this.assertEditableNotePath(request.path);
    const todayIso = opts?.today ?? formatLocalIsoDate(this.now());

    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, request.path);
      if (doc.version !== request.baseVersion) {
        throw new DocVersionConflictError(
          `Note "${doc.path}" changed since last read.`,
          {
            currentVersion: doc.version,
            actor: doc.lastActor ?? 'external',
            actorLabel: doc.lastActor ?? 'external',
            changedAt: doc.lastUpdatedAt ?? Math.floor(doc.mtimeMs),
          },
        );
      }

      let spliced;
      try {
        spliced = spliceToggleTaskInMarkdown(
          doc.content,
          request.line,
          todayIso,
          request.targetStatusChar,
        );
      } catch (err) {
        throw new DocWorkspaceValidationError(err instanceof Error ? err.message : String(err));
      }

      const saved = await this.docWorkspaces.saveTextFile(
        vaultId,
        doc.path,
        spliced.content,
        request.baseVersion,
        'user',
      );
      this.indexFile(vaultId, doc.path, { knownSha256: saved.version });

      const taskItem = parsedTaskToItem(vaultId, doc.path, saved.version, spliced.toggledTask);
      const nextTaskItem = spliced.nextTask
        ? parsedTaskToItem(vaultId, doc.path, saved.version, spliced.nextTask)
        : null;

      return {
        ok: true,
        path: doc.path,
        version: saved.version,
        line: spliced.toggledLine,
        statusChar: spliced.toggledTask.statusChar,
        status: spliced.toggledTask.status,
        task: taskItem,
        recurrenceCreated: spliced.recurrenceCreated,
        nextTask: nextTaskItem,
        warning: spliced.warning,
      };
    });
  }

  async updateTask(
    vaultId: string,
    request: UpdateNoteTaskRequest,
  ): Promise<UpdateNoteTaskResponse> {
    this.requireNotesVault(vaultId);
    this.assertEditableNotePath(request.path);

    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, request.path);
      if (doc.version !== request.baseVersion) {
        throw new DocVersionConflictError(
          `Note "${doc.path}" changed since last read.`,
          {
            currentVersion: doc.version,
            actor: doc.lastActor ?? 'external',
            actorLabel: doc.lastActor ?? 'external',
            changedAt: doc.lastUpdatedAt ?? Math.floor(doc.mtimeMs),
          },
        );
      }

      let spliced;
      try {
        spliced = spliceUpdateTaskInMarkdown(doc.content, request.line, request.patch);
      } catch (err) {
        throw new DocWorkspaceValidationError(err instanceof Error ? err.message : String(err));
      }

      const saved = await this.docWorkspaces.saveTextFile(
        vaultId,
        doc.path,
        spliced.content,
        request.baseVersion,
        'user',
      );
      this.indexFile(vaultId, doc.path, { knownSha256: saved.version });

      return {
        ok: true,
        path: doc.path,
        version: saved.version,
        line: spliced.line,
        task: parsedTaskToItem(vaultId, doc.path, saved.version, spliced.task),
      };
    });
  }
}
