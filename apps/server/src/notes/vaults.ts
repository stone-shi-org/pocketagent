import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { openNoFollow } from '../fs-safe.js';
import {
  deleteAllPinnedNotesInVault,
  deleteAllStarredNotesInVault,
  deletePinnedItem,
  isItemPinned,
  readPinnedNotesInVault,
  readStarredNotesInVault,
} from '../chats/pins.js';
import {
  appendTimestampedCapture,
  buildInboxCaptureContent,
  buildInboxCaptureRelPath,
  DEFAULT_QUICK_TASK_DAILY_HEADING,
  deriveVaultFolderName,
  expandObsidianTemplate,
  formatMomentDate,
  formatQuickTaskCardBody,
  formatQuickTaskChecklistLine,
  hasKanbanFrontmatter,
  inferVaultFolderNameFromRemote,
  LIMITS,
  parseKanbanBoard,
  resolveLocalDateParts,
  spliceKanbanAddCard,
  spliceTaskUnderHeading,
  validateCaptureFolderPath,
  validateDailyNoteDestination,
  validateInboxCaptureFolder,
  type CloneVaultRequest,
  type CreateNewVaultRequest,
  type DocWorkspace,
  type NoteAttachmentUploadResponse,
  type NoteCaptureLandedAttachment,
  type NoteCaptureRequest,
  type NoteCaptureResponse,
  type NoteDocumentResponse,
  type NotesSearchRequest,
  type NotesSearchResponse,
  type NoteVaultChatsResponse,
  type NoteVaultEvent,
  type NoteVaultInfo,
  type NoteVaultTreeResponse,
  type PlannerChat,
  type ResolvedDailyNotePath,
  type SaveNoteResponse,
  type TimestampedCaptureBlock,
  type UpdateNoteMasteryRequest,
  type UpdateNoteMasteryResponse,
  type UpdateVaultRequest,
  type VaultKanbanBoardsResponse,
  type VaultKanbanBoardSummary,
  type VaultSyncStatus,
  type VaultWatcherStatus,
} from '@pocketagent/protocol';
import {
  AttachmentError,
  landAttachment,
  openExclusiveAttachment,
  sanitizeAttachmentName,
  tooLargeMessage,
  uniqueAttachmentName,
  type AttachmentStaging,
  type StagedAttachment,
} from '../attachments/index.js';
import {
  expandHomeDir,
  notesVaultsDirProblem,
  realpathUncreated,
  resolveNotesVaultsDir,
} from '../config/index.js';
import { insertNoteCapture, readNoteCapture, type Db } from '../db/index.js';
import { canonicalizePath } from '../path-identity.js';
import {
  DocVersionConflictError,
  DocWorkspaceAlreadyExistsError,
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  isHiddenWorkspacePath,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import {
  buildBatchModeGitSshCommand,
  execSafeGit,
  resolveCoreSshCommand,
} from '../git/safe-git.js';
import { GitStatusTracker } from '../git/status.js';
import type { PlannerChatService } from '../planner/chats.js';
import { readGitBranch, type ProjectService } from '../projects/index.js';
import { buildChildEnv } from '../sessions/env.js';
import type { SessionManager } from '../sessions/manager.js';
import { isContained, WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import {
  isObsidianPath,
  readObsidianExcalidrawConfig,
  readObsidianLinkFormat,
  readObsidianVaultConfig,
  readRawObsidianDailyNotesFolder,
  type ObsidianNewLinkFormat,
} from './obsidian-config.js';
import {
  isMarkdownPath,
  parseNoteContent,
  spliceFrontmatterMastery,
} from './link-parser.js';
import { NotesSyncError, type NotesSyncService } from './sync.js';
import type { NotesWorktreeService } from './worktrees.js';
import type { NotesIconService } from './icons.js';
import type { NotesVaultConfigService } from './vault-config.js';

const GIT_CLONE_TIMEOUT_MS = 120_000;
const GIT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_CAPTURE_SYNC_WAIT_MS = 2_000;
const DEFAULT_CAPTURE_PRE_PULL_WAIT_MS = 2_000;
const DEFAULT_CAPTURE_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_CAPTURE_ROLLBACK_LOCK_TIMEOUT_MS = 5_000;
const MAX_CAPTURE_APPEND_RETRIES = 8;
const MAX_INBOX_NAME_ATTEMPTS = 16;
const MAX_DAILY_TEMPLATE_BYTES = 1024 * 1024;
const MAX_MASTERY_NOTE_BYTES = 5 * 1024 * 1024;

export class NotesVaultError extends Error {
  override readonly name = 'NotesVaultError';
  constructor(
    message: string,
    readonly code:
      | 'invalid'
      | 'forbidden'
      | 'not_found'
      | 'already_exists'
      | 'capture_id_conflict'
      | 'git_failed',
  ) {
    super(message);
  }
}

export interface NotesVaultServiceOptions {
  db?: Db;
  workspaces: WorkspaceRegistry;
  docWorkspaces: DocWorkspaceService;
  dataDir: string;
  /** Live getter for the configured default Notes vaults root directory (e.g. `~/Notes`). */
  defaultVaultsDir?: () => string;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  gitStatusTtlMs?: number;
  /** Bounded wait for post-capture sync before returning the HTTP response (default 2000ms). */
  captureSyncWaitMs?: number;
  /** Bounded wait for pre-capture daily-note fast-forward pull (default 2000ms). */
  capturePrePullWaitMs?: number;
  /** Bounded wait to acquire the vault write lock before returning 503 retryable (default 15000ms). */
  captureLockTimeoutMs?: number;
  /** Bounded wait to roll back landed attachments under the vault lock before scheduling background rollback (default 5000ms). */
  captureRollbackLockTimeoutMs?: number;
  /** Clock provider (test seam for deterministic daily-note timestamps). */
  now?: () => Date;
}

export interface CaptureNoteOptions {
  attachmentStaging?: AttachmentStaging | undefined;
  principal?: string | undefined;
  now?: Date | undefined;
  /** Override pre-capture pull wait in ms (e.g. `0` in tests to simulate offline capture). */
  prePullWaitMs?: number | undefined;
  /** Override vault write lock timeout in ms (test seam for lock-wait timeout handling). */
  lockTimeoutMs?: number | undefined;
  /** Override bounded rollback lock timeout in ms before deferring rollback to the background. */
  rollbackLockTimeoutMs?: number | undefined;
  /** Test seam invoked right before each daily-note create/save write attempt. */
  onBeforeSave?:
    | ((attempt: number, info: { relPath: string; baseVersion: string | null }) => void | Promise<void>)
    | undefined;
  /** Test seam invoked immediately after the note write commits (inside the lock). */
  onAfterWrite?:
    | ((info: { relPath: string; version: string }) => void | Promise<void>)
    | undefined;
}

function sanitizeFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new NotesVaultError('Vault folder name cannot be empty.', 'invalid');
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new NotesVaultError(`Invalid vault folder name: "${trimmed}".`, 'invalid');
  }
  const lower = trimmed.toLowerCase();
  if (lower === '.git' || lower === '.obsidian' || lower === '.worktrees') {
    throw new NotesVaultError(`Refusing reserved folder name: "${trimmed}".`, 'invalid');
  }
  return trimmed.slice(0, 120);
}

function deriveFolderNameFromLabel(label: string): string {
  return sanitizeFolderName(deriveVaultFolderName(label));
}

function validateRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new NotesVaultError('Git remote URL is required.', 'invalid');
  }
  if (trimmed.startsWith('-')) {
    throw new NotesVaultError('Git remote URL must not start with "-".', 'invalid');
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new NotesVaultError('Git remote URL must not contain whitespace or control characters.', 'invalid');
  }
  return trimmed;
}

function inferFolderNameFromRemote(remoteUrl: string): string {
  return sanitizeFolderName(inferVaultFolderNameFromRemote(remoteUrl));
}

function gitErrorMessage(err: unknown): string {
  const e = err as { stderr?: string; message?: string; killed?: boolean };
  if (e.killed) return 'git command timed out.';
  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : '';
  if (stderr) return stderr.slice(0, 600);
  return e.message ?? 'git command failed.';
}

async function isGitRepoDir(dir: string): Promise<boolean> {
  try {
    await fsp.stat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * PA-188 (Notes 1): Coordinates `WorkspaceRegistry` + `DocWorkspaceService`
 * (`kind = 'notes'`) + read-only `.obsidian/` config for Obsidian-style vaults.
 */
export class NotesVaultService {
  private readonly db?: Db;
  private readonly workspaces: WorkspaceRegistry;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly dataDirReal: string;
  private readonly defaultVaultsDir?: () => string;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly gitStatus: GitStatusTracker;
  private readonly captureSyncWaitMs: number;
  private readonly capturePrePullWaitMs: number;
  private readonly captureLockTimeoutMs: number;
  private readonly captureRollbackLockTimeoutMs: number;
  private readonly now: () => Date;
  private sync: NotesSyncService | null = null;
  private vaultWorktrees: NotesWorktreeService | null = null;
  private chatServices: {
    projects: ProjectService;
    sessions: SessionManager;
    plannerChats: PlannerChatService;
  } | null = null;
  /** In-flight keyed captures deduplicated while waiting on locks, writes, or sync. */
  private readonly inFlightCaptures = new Map<
    string,
    { fingerprint: string; promise: Promise<NoteCaptureResponse> }
  >();
  /** In-memory fallback ledger used only when `NotesVaultService` is constructed without `db`. */
  private readonly captureMemoryLedger = new Map<
    string,
    { fingerprint: string; response: NoteCaptureResponse }
  >();
  /** Deferred locked rollbacks scheduled when synchronous rollback timed out behind a stuck lock holder. */
  private readonly pendingBackgroundRollbacks = new Set<Promise<void>>();
  private notesIcons: NotesIconService | null = null;
  private vaultConfig: NotesVaultConfigService | null = null;
  private onHandwritingRecognitionChanged:
    | ((vaultId: string, enabled: boolean, prevEnabled: boolean) => void)
    | null = null;

  constructor(opts: NotesVaultServiceOptions) {
    this.db = opts.db;
    this.workspaces = opts.workspaces;
    this.docWorkspaces = opts.docWorkspaces;
    this.defaultVaultsDir = opts.defaultVaultsDir;
    const resolvedData = path.resolve(opts.dataDir);
    let dataDirReal = resolvedData;
    try {
      dataDirReal = fs.realpathSync(resolvedData);
    } catch {
      dataDirReal = resolvedData;
    }
    this.dataDirReal = dataDirReal;
    this.logger = opts.logger;
    this.gitStatus = new GitStatusTracker(opts.gitStatusTtlMs);
    this.captureSyncWaitMs = opts.captureSyncWaitMs ?? DEFAULT_CAPTURE_SYNC_WAIT_MS;
    this.capturePrePullWaitMs = opts.capturePrePullWaitMs ?? DEFAULT_CAPTURE_PRE_PULL_WAIT_MS;
    this.captureLockTimeoutMs = opts.captureLockTimeoutMs ?? DEFAULT_CAPTURE_LOCK_TIMEOUT_MS;
    this.captureRollbackLockTimeoutMs =
      opts.captureRollbackLockTimeoutMs ?? DEFAULT_CAPTURE_ROLLBACK_LOCK_TIMEOUT_MS;
    this.now = opts.now ?? (() => new Date());
  }

  /** Test / shutdown helper: awaits any deferred background capture attachment rollbacks. */
  async waitForPendingRollbacks(): Promise<void> {
    if (this.pendingBackgroundRollbacks.size === 0) return;
    await Promise.allSettled([...this.pendingBackgroundRollbacks]);
  }

  private scheduleBackgroundRollback(vaultId: string, rollbackFn: () => Promise<void>): void {
    const task = this.runUnderSyncLock(vaultId, rollbackFn)
      .catch((bgErr) => {
        this.logger?.warn(
          { err: bgErr, vaultId },
          'background rollback of landed capture attachments failed',
        );
      })
      .finally(() => {
        this.pendingBackgroundRollbacks.delete(task);
      });
    this.pendingBackgroundRollbacks.add(task);
  }

  /** PA-190: Attach git sync and worktree services once `RunQueue` and `PlannerChatService` exist. */
  attachSyncServices(sync: NotesSyncService, vaultWorktrees: NotesWorktreeService): void {
    this.sync = sync;
    this.vaultWorktrees = vaultWorktrees;
  }

  /** PA-205: Attach icon service so note search hits carry resolved icons. */
  attachIconService(notesIcons: NotesIconService): void {
    this.notesIcons = notesIcons;
  }

  /** PA-206: Attach vault config service so Quick Task capture can read `quickTask.dailyHeading`. */
  attachVaultConfigService(vaultConfig: NotesVaultConfigService): void {
    this.vaultConfig = vaultConfig;
  }

  /** PA-298: Attach listener invoked when a vault's per-vault handwriting recognition toggle changes. */
  attachHandwritingRecognitionListener(
    fn: (vaultId: string, enabled: boolean, prevEnabled: boolean) => void,
  ): void {
    this.onHandwritingRecognitionChanged = fn;
  }

  /**
   * PA-206 (Notes v2 4): Discovers all Obsidian Kanban boards (`kanban-plugin`
   * frontmatter) in a vault and returns their lane summaries for Quick Task.
   */
  async listKanbanBoards(id: string): Promise<VaultKanbanBoardsResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    let vaultReal: string;
    try {
      vaultReal = fs.realpathSync(ws.path);
    } catch {
      throw new NotesVaultError('Vault directory no longer exists on disk.', 'not_found');
    }

    const { entries } = this.docWorkspaces.listFiles(ws.id);
    const boards: VaultKanbanBoardSummary[] = [];
    const headerBuf = Buffer.alloc(2048);

    for (const entry of entries) {
      if (entry.isDir) continue;
      if (!/\.(md|markdown)$/i.test(entry.path)) continue;
      if (isObsidianPath(entry.path) || isProtectedWorkspacePath(entry.path) || isHiddenWorkspacePath(entry.path)) {
        continue;
      }

      // Fast prefix peek before loading the full file so large vaults stay snappy.
      const absCandidate = path.resolve(vaultReal, entry.path);
      if (!isContained(vaultReal, absCandidate)) continue;
      let mightBeKanban = false;
      let fd: number | null = null;
      try {
        fd = openNoFollow(absCandidate, fs.constants.O_RDONLY);
        const bytesRead = fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
        if (bytesRead > 0) {
          const prefix = headerBuf.subarray(0, bytesRead).toString('utf8');
          if (hasKanbanFrontmatter(prefix)) {
            mightBeKanban = true;
          }
        }
      } catch {
        continue;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
      if (!mightBeKanban) continue;

      try {
        const doc = await this.docWorkspaces.readTextFile(ws.id, entry.path);
        const parsed = parseKanbanBoard(doc.content);
        if (!parsed.isKanban) continue;
        const base = path.posix.basename(entry.path).replace(/\.(md|markdown)$/i, '');
        boards.push({
          path: entry.path,
          title: base || entry.path,
          lanes: parsed.lanes.map((lane) => ({
            index: lane.index,
            title: lane.title,
            maxItems: lane.maxItems,
            shouldMarkItemsComplete: lane.shouldMarkItemsComplete,
            cardCount: lane.cards.length,
          })),
        });
      } catch {
        // Skip unreadable/disappearing files without breaking discovery.
      }
    }

    boards.sort((a, b) => a.path.localeCompare(b.path));
    return { vaultId: ws.id, boards };
  }

  /** PA-191: Attach project, session, and planner chat services for vault chat listing. */
  attachChatServices(deps: {
    projects: ProjectService;
    sessions: SessionManager;
    plannerChats: PlannerChatService;
  }): void {
    this.chatServices = deps;
  }

  invalidateGitStatus(realPath: string): void {
    this.gitStatus.invalidate(realPath);
  }

  /** Canonical paths of every registered notes vault (for ProjectService exclusion). */
  getVaultPaths(): Set<string> {
    const out = new Set<string>();
    for (const ws of this.docWorkspaces.list('notes')) {
      out.add(ws.path);
      out.add(canonicalizePath(ws.path));
    }
    return out;
  }

  private async toVaultInfo(ws: DocWorkspace): Promise<NoteVaultInfo> {
    let realPath = ws.path;
    try {
      realPath = fs.realpathSync(ws.path);
    } catch {
      realPath = ws.path;
    }
    const isRepo = await isGitRepoDir(realPath);
    const gitBranch = isRepo ? await readGitBranch(realPath) : null;
    const gitStatus = isRepo ? await this.gitStatus.get(realPath) : null;
    const obsidianConfig = readObsidianVaultConfig(realPath);
    const excalidrawConfig = readObsidianExcalidrawConfig(realPath);
    if (obsidianConfig.dailyNotes) {
      const rawDailyFolder = readRawObsidianDailyNotesFolder(realPath);
      if (rawDailyFolder && !validateCaptureFolderPath(rawDailyFolder, { allowEmpty: true }).ok) {
        obsidianConfig.dailyNotes = {
          ...obsidianConfig.dailyNotes,
          invalidFolder: rawDailyFolder,
        };
      }
    }
    const syncStatus = this.sync ? this.sync.getSyncStatusSnapshot(ws.id) : undefined;
    const worktreeCount =
      isRepo && this.vaultWorktrees
        ? await this.vaultWorktrees.countWorktrees(realPath)
        : undefined;

    return {
      id: ws.id,
      name: ws.name,
      path: ws.path,
      workspaceLabel: this.workspaces.labelFor(ws.path),
      createdAt: ws.createdAt,
      kind: 'notes',
      indexEnabled: ws.indexEnabled,
      indexMode: ws.indexMode ?? (ws.indexEnabled ? 'keyword' : 'off'),
      ...(ws.indexStatus ? { indexStatus: ws.indexStatus } : {}),
      watcherStatus: ws.watcherStatus ?? this.docWorkspaces.getWatcherStatus(ws.id),
      ...(syncStatus ? { syncStatus } : {}),
      ...(worktreeCount !== undefined ? { worktreeCount } : {}),
      autoApproveEdits: ws.autoApproveEdits,
      handwritingRecognitionEnabled: Boolean(ws.handwritingRecognitionEnabled),
      noteAutocompleteMode: ws.noteAutocompleteMode ?? 'inherit',
      noteDictationCleanupMode: ws.noteDictationCleanupMode ?? 'inherit',
      inboxDir: ws.inboxDir,
      versionStoreAvailable: ws.versionStoreAvailable ?? true,
      defaultWorktreeMode: 'none',
      isGitRepo: isRepo,
      gitBranch,
      gitStatus,
      obsidianConfig,
      excalidrawConfig,
      ...(this.db && isItemPinned(this.db, 'vault', ws.id) ? { pinned: true } : {}),
      ...(() => {
        if (!this.db) return {};
        const pinnedNotes = readPinnedNotesInVault(this.db, ws.id);
        if (pinnedNotes.size === 0) return {};
        let existingCount = 0;
        for (const rel of pinnedNotes) {
          if (fs.existsSync(path.join(ws.path, rel))) existingCount++;
        }
        return existingCount > 0 ? { pinnedNoteCount: existingCount } : {};
      })(),
    };
  }

  async listVaults(): Promise<NoteVaultInfo[]> {
    const rows = this.docWorkspaces.list('notes');
    return Promise.all(rows.map((ws) => this.toVaultInfo(ws)));
  }

  async getVault(id: string): Promise<NoteVaultInfo | null> {
    const ws = this.docWorkspaces.get(id);
    if (!ws || ws.kind !== 'notes') return null;
    return this.toVaultInfo(ws);
  }

  private requireVaultDocWorkspace(id: string): DocWorkspace {
    const ws = this.docWorkspaces.get(id);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(id);
    }
    return ws;
  }

  /**
   * PA-311: Validates that `id` is a Notes vault and `relPath` resolves to an
   * existing, safe (non-hidden, non-`.obsidian`, non-ignored, non-escaping) file
   * inside that vault without spawning git status or reading file contents.
   */
  resolveExistingNotePath(id: string, relPath: string): { workspace: DocWorkspace; relPath: string } {
    const ws = this.docWorkspaces.getLight(id);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(id);
    }
    const resolved = this.docWorkspaces.resolveExistingPathLight(ws.id, relPath);
    if (!resolved.relPath) {
      throw new DocWorkspaceValidationError('Relative note path is required.');
    }
    assertSafeNotePath(resolved.relPath);
    if (fs.lstatSync(resolved.absPath).isDirectory()) {
      throw new DocWorkspaceValidationError('Note path must refer to a file, not a directory.');
    }
    return { workspace: ws, relPath: resolved.relPath };
  }

  private async resolveValidatedParentDir(parentDirInput?: string): Promise<string> {
    const trimmedInput = parentDirInput?.trim();
    const configuredDefault = this.defaultVaultsDir?.()?.trim();
    const parentDirRaw = trimmedInput || configuredDefault;
    if (!parentDirRaw) {
      throw new NotesVaultError('Parent directory is required.', 'invalid');
    }

    let parentReal: string;
    try {
      parentReal = await this.workspaces.canonicalDirectory(parentDirRaw);
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === 'not_found') {
        // Auto-create the configured default vaults root (e.g. ~/Notes on a fresh
        // host) or a subfolder beneath it; arbitrary non-existent paths outside it
        // still return `not_found` so typos do not silently create stray directories.
        const defaultRoot = configuredDefault ? resolveNotesVaultsDir(configuredDefault) : null;
        const expandedRaw = expandHomeDir(parentDirRaw);
        const canAutoCreate =
          !trimmedInput ||
          (defaultRoot !== null &&
            path.isAbsolute(expandedRaw) &&
            isContained(realpathUncreated(defaultRoot), realpathUncreated(path.resolve(expandedRaw))));
        if (!canAutoCreate) {
          throw new NotesVaultError(err.message, 'not_found');
        }
        const problem = notesVaultsDirProblem(parentDirRaw, this.dataDirReal);
        if (problem !== null) {
          throw new NotesVaultError(problem, 'forbidden');
        }
        const targetToCreate = resolveNotesVaultsDir(parentDirRaw);
        try {
          await fsp.mkdir(targetToCreate, { recursive: true });
        } catch (mkdirErr) {
          throw new NotesVaultError(
            `Could not create vaults folder: ${mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr)}`,
            'forbidden',
          );
        }
        try {
          parentReal = await this.workspaces.canonicalDirectory(parentDirRaw);
        } catch (retryErr) {
          if (retryErr instanceof WorkspaceError) {
            const code =
              retryErr.code === 'not_found' ? 'not_found' : retryErr.code === 'forbidden' ? 'forbidden' : 'invalid';
            throw new NotesVaultError(retryErr.message, code);
          }
          throw retryErr;
        }
      } else if (err instanceof WorkspaceError) {
        const code = err.code === 'forbidden' ? 'forbidden' : 'invalid';
        throw new NotesVaultError(err.message, code);
      } else {
        throw err;
      }
    }
    if (parentReal === path.parse(parentReal).root) {
      throw new NotesVaultError('Refusing to create a vault directly under filesystem root "/".', 'forbidden');
    }
    if (isContained(this.dataDirReal, parentReal) || isContained(parentReal, this.dataDirReal)) {
      throw new NotesVaultError('Vault parent directory cannot be inside or contain the PocketAgent data directory.', 'forbidden');
    }
    return parentReal;
  }

  private assertTargetPathSafe(parentReal: string, folderName: string): string {
    const targetPath = path.join(parentReal, folderName);
    if (!isContained(parentReal, targetPath) || targetPath === parentReal) {
      throw new NotesVaultError('Target vault path escapes parent directory.', 'invalid');
    }
    if (isContained(this.dataDirReal, targetPath) || isContained(targetPath, this.dataDirReal)) {
      throw new NotesVaultError('Vault path cannot be inside or contain the PocketAgent data directory.', 'forbidden');
    }
    if (fs.existsSync(targetPath)) {
      throw new NotesVaultError(`Target directory already exists: ${targetPath}`, 'already_exists');
    }
    return targetPath;
  }

  private async registerVaultDirectory(
    targetPath: string,
    name: string,
    log?: { warn: (obj: object, msg?: string) => void },
  ): Promise<NoteVaultInfo> {
    const alreadyRoot = this.workspaces.hasRoot(targetPath);
    let registeredPath: string;
    try {
      registeredPath = await this.workspaces.add(targetPath);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        throw new NotesVaultError(err.message, err.code === 'forbidden' ? 'forbidden' : 'invalid');
      }
      throw err;
    }

    try {
      const ws = this.docWorkspaces.create(
        {
          name,
          path: registeredPath,
          kind: 'notes',
          autoApproveEdits: false,
          indexMode: 'keyword',
        },
        log,
      );
      if (this.sync) {
        await this.sync.getSyncStatus(ws.id, true).catch(() => undefined);
      }
      return this.toVaultInfo(ws);
    } catch (err) {
      if (!alreadyRoot) {
        this.workspaces.remove(registeredPath);
      }
      throw err;
    }
  }

  async createNewVault(
    input: CreateNewVaultRequest,
    log?: { warn: (obj: object, msg?: string) => void },
  ): Promise<NoteVaultInfo> {
    const parentReal = await this.resolveValidatedParentDir(input.parentDir);
    const folderName = input.folderName ? sanitizeFolderName(input.folderName) : deriveFolderNameFromLabel(input.name);
    const targetPath = this.assertTargetPathSafe(parentReal, folderName);

    try {
      await fsp.mkdir(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new NotesVaultError(`Target directory already exists: ${targetPath}`, 'already_exists');
      }
      throw new NotesVaultError(
        `Could not create vault directory: ${err instanceof Error ? err.message : String(err)}`,
        'forbidden',
      );
    }

    const targetReal = await fsp.realpath(targetPath);
    try {
      await execSafeGit(['init'], {
        cwd: targetReal,
        env: buildChildEnv({ cwd: targetReal, overrides: { GIT_TERMINAL_PROMPT: '0' } }),
        timeout: GIT_INIT_TIMEOUT_MS,
      });
    } catch (err) {
      await fsp.rm(targetReal, { recursive: true, force: true }).catch(() => undefined);
      throw new NotesVaultError(`git init failed: ${gitErrorMessage(err)}`, 'git_failed');
    }

    const vault = await this.registerVaultDirectory(targetReal, input.name.trim(), log);
    (log ?? this.logger)?.warn({ vaultId: vault.id, name: vault.name, path: vault.path, mode: 'new' }, 'notes vault created');
    return vault;
  }

  async cloneVault(
    input: CloneVaultRequest,
    log?: { warn: (obj: object, msg?: string) => void },
  ): Promise<NoteVaultInfo> {
    const remoteUrl = validateRemoteUrl(input.remoteUrl);
    const parentReal = await this.resolveValidatedParentDir(input.parentDir);
    const folderName = input.folderName ? sanitizeFolderName(input.folderName) : inferFolderNameFromRemote(remoteUrl);
    const targetPath = this.assertTargetPathSafe(parentReal, folderName);

    // Atomically claim the directory with an exclusive mkdir before cloning so a
    // failed clone can never `rm -rf` a directory a concurrent clone just created.
    try {
      await fsp.mkdir(targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new NotesVaultError(`Target directory already exists: ${targetPath}`, 'already_exists');
      }
      throw new NotesVaultError(
        `Could not create vault directory: ${err instanceof Error ? err.message : String(err)}`,
        'forbidden',
      );
    }

    try {
      const baseEnv = buildChildEnv({
        cwd: parentReal,
        overrides: { GIT_TERMINAL_PROMPT: '0' },
      });
      const coreSsh = baseEnv.GIT_SSH_COMMAND ? null : await resolveCoreSshCommand(parentReal, baseEnv);
      await execSafeGit(['clone', '--', remoteUrl, targetPath], {
        cwd: parentReal,
        env: {
          ...baseEnv,
          GIT_SSH_COMMAND: buildBatchModeGitSshCommand(baseEnv, coreSsh),
        },
        timeout: GIT_CLONE_TIMEOUT_MS,
      });
    } catch (err) {
      await fsp.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
      throw new NotesVaultError(`git clone failed: ${gitErrorMessage(err)}`, 'git_failed');
    }

    const targetReal = await fsp.realpath(targetPath);
    const label = input.name?.trim() || folderName;
    let vault: NoteVaultInfo;
    try {
      vault = await this.registerVaultDirectory(targetReal, label, log);
    } catch (err) {
      await fsp.rm(targetReal, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    (log ?? this.logger)?.warn(
      { vaultId: vault.id, name: vault.name, path: vault.path, mode: 'clone' },
      'notes vault cloned',
    );
    return vault;
  }

  /**
   * Renames a vault's label (or updates vault settings). The directory on disk
   * never moves because Claude transcripts are keyed on cwd and session rows
   * store absolute paths.
   */
  async updateVault(
    id: string,
    patch: UpdateVaultRequest,
    log?: { warn: (obj: object, msg?: string) => void },
  ): Promise<NoteVaultInfo> {
    const prev = this.requireVaultDocWorkspace(id);
    if (patch.inboxDir !== undefined) {
      const inboxCheck = validateInboxCaptureFolder(patch.inboxDir);
      if (!inboxCheck.ok) {
        throw new DocWorkspaceValidationError(inboxCheck.error);
      }
    }
    const updated = this.docWorkspaces.update(
      id,
      {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.indexMode !== undefined ? { indexMode: patch.indexMode } : {}),
        ...(patch.autoApproveEdits !== undefined ? { autoApproveEdits: patch.autoApproveEdits } : {}),
        ...(patch.handwritingRecognitionEnabled !== undefined
          ? { handwritingRecognitionEnabled: patch.handwritingRecognitionEnabled }
          : {}),
        ...(patch.noteAutocompleteMode !== undefined
          ? { noteAutocompleteMode: patch.noteAutocompleteMode }
          : {}),
        ...(patch.noteDictationCleanupMode !== undefined
          ? { noteDictationCleanupMode: patch.noteDictationCleanupMode }
          : {}),
        ...(patch.inboxDir !== undefined ? { inboxDir: patch.inboxDir } : {}),
      },
      log,
    );
    if (
      patch.handwritingRecognitionEnabled !== undefined &&
      this.onHandwritingRecognitionChanged
    ) {
      this.onHandwritingRecognitionChanged(
        updated.id,
        Boolean(updated.handwritingRecognitionEnabled),
        Boolean(prev.handwritingRecognitionEnabled),
      );
    }
    if (
      this.sync &&
      (patch.syncPaused !== undefined || patch.syncIntervalSeconds !== undefined)
    ) {
      await this.sync.updateSettings(id, {
        ...(patch.syncPaused !== undefined ? { paused: patch.syncPaused } : {}),
        ...(patch.syncIntervalSeconds !== undefined
          ? { intervalSeconds: patch.syncIntervalSeconds }
          : {}),
      });
    }
    return this.toVaultInfo(updated);
  }

  /**
   * Unregisters the vault from both `doc_workspaces` and `WorkspaceRegistry`.
   * Files on disk are left untouched.
   */
  removeVault(id: string): { path: string; name: string } {
    const ws = this.requireVaultDocWorkspace(id);
    this.docWorkspaces.delete(id);
    this.workspaces.remove(ws.path);
    if (this.db) {
      deletePinnedItem(this.db, 'vault', id);
      deleteAllPinnedNotesInVault(this.db, id);
      deleteAllStarredNotesInVault(this.db, id);
    }
    return { path: ws.path, name: ws.name };
  }

  async getVaultTree(id: string): Promise<NoteVaultTreeResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    const files = this.docWorkspaces.listFiles(ws.id);
    const vault = await this.toVaultInfo(files.workspace);
    const pinnedNotes = this.db ? readPinnedNotesInVault(this.db, ws.id) : null;
    const starredNotes = this.db ? readStarredNotesInVault(this.db, ws.id) : null;
    const entries =
      (pinnedNotes && pinnedNotes.size > 0) || (starredNotes && starredNotes.size > 0)
        ? files.entries.map((entry) => {
            if (entry.isDir) return entry;
            const isPinned = pinnedNotes?.has(entry.path) ?? false;
            const isStarred = starredNotes?.has(entry.path) ?? false;
            if (!isPinned && !isStarred) return entry;
            return {
              ...entry,
              ...(isPinned ? { pinned: true } : {}),
              ...(isStarred ? { starred: true } : {}),
            };
          })
        : files.entries;
    return {
      vault,
      entries,
      hasBrief: files.hasBrief,
      progress: files.progress,
      ...(files.truncated
        ? {
            truncated: true,
            ...(files.truncationReason ? { truncationReason: files.truncationReason } : {}),
            maxEntries: files.maxEntries,
          }
        : {}),
    };
  }

  private runUnderSyncLock<T>(
    vaultId: string,
    fn: () => Promise<T>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (this.sync) {
      return this.sync.withVaultWriteLock(vaultId, fn, undefined, opts);
    }
    return fn();
  }

  async readNote(id: string, relPath: string): Promise<NoteDocumentResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    if (isObsidianPath(relPath)) {
      throw new DocWorkspaceValidationError('Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.');
    }
    if (isProtectedWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to protected vault metadata path is not allowed: ${relPath}`);
    }
    if (isHiddenWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to hidden vault path is not allowed: ${relPath}`);
    }
    return this.docWorkspaces.readTextFile(ws.id, relPath);
  }

  async createNote(id: string, relPath: string, content: string): Promise<NoteDocumentResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    if (isObsidianPath(relPath)) {
      throw new DocWorkspaceValidationError('Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.');
    }
    if (isProtectedWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to protected vault metadata path is not allowed: ${relPath}`);
    }
    if (isHiddenWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to hidden vault path is not allowed: ${relPath}`);
    }
    return this.runUnderSyncLock(ws.id, () =>
      this.docWorkspaces.createTextFile(ws.id, relPath, content, 'user'),
    );
  }

  async saveNote(id: string, relPath: string, content: string, baseVersion: string): Promise<SaveNoteResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    if (isObsidianPath(relPath)) {
      throw new DocWorkspaceValidationError('Access to .obsidian/ is not allowed; Obsidian metadata is hidden and read-only.');
    }
    if (isProtectedWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to protected vault metadata path is not allowed: ${relPath}`);
    }
    if (isHiddenWorkspacePath(relPath)) {
      throw new DocWorkspaceValidationError(`Access to hidden vault path is not allowed: ${relPath}`);
    }
    return this.runUnderSyncLock(ws.id, () =>
      this.docWorkspaces.saveTextFile(ws.id, relPath, content, baseVersion, 'user'),
    );
  }

  /**
   * PA-329: Surgically updates ONLY `mastery`, `last_reviewed` (when supplied),
   * and `next_review` (when supplied) inside a Markdown note's YAML frontmatter
   * while preserving LF/CRLF line endings, BOM, untouched frontmatter keys,
   * and the entire Markdown body byte-for-byte.
   *
   * Serialized under `NotesSyncService.withVaultWriteLock` +
   * `DocWorkspaceService.withFileMutationLock` with `baseVersion` optimistic
   * concurrency (`409 version_conflict`), `doc_file_versions` recording,
   * immediate link/knowledge index refresh (via `file_changed`), and bounded
   * post-write git sync.
   */
  async updateNoteMastery(
    id: string,
    request: UpdateNoteMasteryRequest,
  ): Promise<UpdateNoteMasteryResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    assertSafeNotePath(request.path);

    let vaultReal: string;
    try {
      vaultReal = fs.realpathSync(ws.path);
    } catch {
      throw new NotesVaultError('Vault directory no longer exists on disk.', 'not_found');
    }

    const assertNoSymlinkSegments = (relPath: string): void => {
      const segments = relPath.split('/').filter(Boolean);
      let cursor = vaultReal;
      for (let i = 0; i < segments.length; i++) {
        cursor = path.join(cursor, segments[i]!);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(cursor);
        } catch {
          return;
        }
        if (st.isSymbolicLink()) {
          throw new NotesVaultError(
            `Refusing to update mastery through symbolic link "${segments.slice(0, i + 1).join('/')}".`,
            'forbidden',
          );
        }
      }
    };

    const rawCleanRel = request.path.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!rawCleanRel || !isMarkdownPath(rawCleanRel)) {
      throw new DocWorkspaceValidationError('Mastery updates are only supported on Markdown (.md/.markdown) notes.');
    }
    assertNoSymlinkSegments(rawCleanRel);

    const writeResult = await this.runUnderSyncLock(ws.id, async () => {
      const preResolved = this.docWorkspaces.resolveExistingPath(ws.id, rawCleanRel);
      if (!preResolved.relPath || !isMarkdownPath(preResolved.relPath)) {
        throw new DocWorkspaceValidationError('Mastery updates are only supported on Markdown (.md/.markdown) notes.');
      }
      assertSafeNotePath(preResolved.relPath);
      assertNoSymlinkSegments(preResolved.relPath);

      return this.docWorkspaces.withFileMutationLock(preResolved.absPath, ws.id, async () => {
        const locked = this.docWorkspaces.resolveExistingPath(ws.id, preResolved.relPath);
        assertNoSymlinkSegments(locked.relPath);

        let statBefore: fs.Stats;
        try {
          statBefore = fs.lstatSync(locked.absPath);
        } catch {
          throw new NotesVaultError(`Note not found: ${locked.relPath}`, 'not_found');
        }
        if (statBefore.isSymbolicLink()) {
          throw new NotesVaultError(`Refusing to modify symbolic link: ${locked.relPath}`, 'forbidden');
        }
        if (!statBefore.isFile()) {
          throw new DocWorkspaceValidationError('Target path is not a regular file.');
        }
        if (statBefore.size > MAX_MASTERY_NOTE_BYTES) {
          throw new DocWorkspaceValidationError(
            `Note exceeds maximum editable size (${MAX_MASTERY_NOTE_BYTES} bytes).`,
          );
        }
        if (!isContained(vaultReal, fs.realpathSync(locked.absPath))) {
          throw new NotesVaultError('Target note resolves outside the vault root.', 'forbidden');
        }

        const snapshot = await this.docWorkspaces.checkBaseVersionAndSnapshot(locked.absPath, {
          baseVersion: request.baseVersion,
          restrictedWorkspaceId: ws.id,
          requireBaseVersion: request.baseVersion !== undefined,
        });
        if (!snapshot || !snapshot.existed || !snapshot.prevSha256) {
          throw new NotesVaultError(`Note not found: ${locked.relPath}`, 'not_found');
        }

        // Read raw bytes via O_NOFOLLOW inside the lock and re-verify sha256 to close any TOCTOU window.
        let currentBuf: Buffer;
        let readFd: number | null = null;
        try {
          readFd = openNoFollow(locked.absPath, fs.constants.O_RDONLY);
          currentBuf = fs.readFileSync(readFd);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
            throw new NotesVaultError(`Refusing to read symbolic link: ${locked.relPath}`, 'forbidden');
          }
          throw err;
        } finally {
          if (readFd !== null) {
            try {
              fs.closeSync(readFd);
            } catch {
              // ignore
            }
          }
        }

        const liveSha256 = crypto.createHash('sha256').update(currentBuf).digest('hex');
        if (liveSha256 !== snapshot.prevSha256) {
          throw new DocVersionConflictError(
            `Note "${locked.relPath}" changed on disk before mastery could be updated.`,
            {
              currentVersion: liveSha256,
              actor: 'external',
              actorLabel: 'external',
              changedAt: Math.floor(fs.lstatSync(locked.absPath).mtimeMs),
            },
          );
        }

        const currentContent = currentBuf.toString('utf8');
        const nextContent = spliceFrontmatterMastery(currentContent, {
          mastery: request.mastery,
          lastReviewed: request.lastReviewed,
          nextReview: request.nextReview,
        });

        const parsedNext = parseNoteContent(nextContent).knowledgeMeta;
        const effectiveLastReviewed = parsedNext?.lastReviewed ?? null;
        const effectiveNextReview = parsedNext?.nextReview ?? null;

        if (nextContent === currentContent) {
          return {
            ok: true as const,
            vaultId: ws.id,
            path: locked.relPath,
            version: liveSha256,
            mastery: request.mastery,
            lastReviewed: effectiveLastReviewed,
            nextReview: effectiveNextReview,
            unchanged: true,
          };
        }

        const nextBytes = Buffer.from(nextContent, 'utf8');
        let writeFd: number | null = null;
        try {
          writeFd = openNoFollow(locked.absPath, fs.constants.O_WRONLY | fs.constants.O_TRUNC);
          let offset = 0;
          while (offset < nextBytes.length) {
            const written = fs.writeSync(writeFd, nextBytes, offset, nextBytes.length - offset);
            if (written <= 0) break;
            offset += written;
          }
          fs.fsyncSync(writeFd);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
            throw new NotesVaultError(`Refusing to write symbolic link: ${locked.relPath}`, 'forbidden');
          }
          throw err;
        } finally {
          if (writeFd !== null) {
            try {
              fs.closeSync(writeFd);
            } catch {
              // ignore
            }
          }
        }

        const recorded = await this.docWorkspaces.recordMutationAfterWrite(
          snapshot,
          locked.absPath,
          'user',
        );

        return {
          ok: true as const,
          vaultId: ws.id,
          path: locked.relPath,
          version: recorded.sha256,
          mastery: request.mastery,
          lastReviewed: effectiveLastReviewed,
          nextReview: effectiveNextReview,
          versionId: recorded.id,
        };
      });
    });

    if (writeResult.unchanged) {
      return writeResult;
    }

    this.invalidateGitStatus(vaultReal);
    const syncStatus = await this.triggerCaptureSyncBounded(ws.id);
    return {
      ...writeResult,
      ...(syncStatus ? { syncStatus } : {}),
    };
  }

  /** PA-189: Returns live watcher status for a notes vault (throws 404 if not found). */
  getWatcherStatus(id: string): VaultWatcherStatus {
    const ws = this.requireVaultDocWorkspace(id);
    return this.docWorkspaces.getWatcherStatus(ws.id);
  }

  /** PA-189: Subscribes to vault-scoped file/tree/watcher events (throws 404 if not found). */
  subscribeVaultEvents(id: string, listener: (event: NoteVaultEvent) => void): () => void {
    const ws = this.requireVaultDocWorkspace(id);
    return this.docWorkspaces.subscribeWorkspaceEvents(ws.id, listener);
  }

  /** PA-189: Triggers an immediate rescan and retries live watching if degraded. */
  async rescanVault(id: string): Promise<VaultWatcherStatus> {
    const ws = this.requireVaultDocWorkspace(id);
    return this.docWorkspaces.rescanAndRetryWatcher(ws.id);
  }

  /** Clears a degraded embedding error and resumes background indexing for a vault. */
  async retryVaultIndexing(id: string): Promise<NoteVaultInfo> {
    const ws = this.requireVaultDocWorkspace(id);
    this.docWorkspaces.retryEmbeddingPass(ws.id);
    return this.toVaultInfo(this.docWorkspaces.require(ws.id));
  }

  /**
   * PA-191 (Notes 4): Lists structured coding-agent chats whose cwd is this
   * vault (or one of its linked worktrees) alongside Pocket Agent chats
   * attached to this vault's doc workspace.
   */
  async listVaultChats(id: string): Promise<NoteVaultChatsResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    if (!this.chatServices) {
      return { vaultId: ws.id, codingChats: [], plannerChats: [] };
    }
    const { projects, sessions, plannerChats } = this.chatServices;
    let realPath = ws.path;
    try {
      realPath = fs.realpathSync(ws.path);
    } catch {
      realPath = ws.path;
    }

    const codingChats = await projects.listChatsForCwd(sessions.list(), realPath, {
      includeWorktrees: true,
      structuredOnly: true,
    });

    const vaultPlannerChats = plannerChats
      .list()
      .filter((chat) => chat.docWorkspaceId === ws.id);
    vaultPlannerChats.sort(comparePlannerChatsForVault);

    return {
      vaultId: ws.id,
      codingChats,
      plannerChats: vaultPlannerChats,
    };
  }

  /**
   * PA-192 (Notes 5): Resolves a single Notes vault by exact ID, exact name, or
   * case-insensitive name. Throws `DocWorkspaceValidationError` if unknown,
   * wildcard (`*`), or ambiguous.
   */
  resolveVault(idOrName: string): DocWorkspace {
    const trimmed = idOrName.trim();
    if (!trimmed) {
      throw new DocWorkspaceValidationError('Vault name or id is required.');
    }
    if (trimmed === '*') {
      throw new DocWorkspaceValidationError(
        'A specific vault name or id is required ("*" wildcard is not allowed).',
      );
    }
    const matches = this.docWorkspaces.resolveNotesVaults([trimmed]);
    if (matches.length === 0) {
      throw new DocWorkspaceNotFoundError(trimmed);
    }
    if (matches.length > 1) {
      throw new DocWorkspaceValidationError(
        `Ambiguous Notes vault name "${trimmed}" (matches ids: ${matches.map((v) => v.id).join(', ')}). Specify the vault id instead.`,
      );
    }
    return matches[0]!;
  }

  /**
   * PA-192 (Notes 5): Returns the Notes vault containing `cwd` (including the
   * vault root, any subfolder, or an opt-in `.worktrees/<branch>` checkout),
   * resolved via `fs.realpathSync` + `isContained` — never string prefix checks.
   */
  findVaultForCwd(cwd: string): DocWorkspace | null {
    let cwdReal: string;
    try {
      cwdReal = fs.realpathSync(cwd);
    } catch {
      cwdReal = path.resolve(cwd);
    }

    let best: { ws: DocWorkspace; depth: number } | null = null;
    for (const ws of this.docWorkspaces.list('notes')) {
      let vaultReal: string;
      try {
        vaultReal = fs.realpathSync(ws.path);
      } catch {
        vaultReal = path.resolve(ws.path);
      }
      if (!isContained(vaultReal, cwdReal)) continue;
      if (!best || vaultReal.length > best.depth) {
        best = { ws, depth: vaultReal.length };
      }
    }
    return best?.ws ?? null;
  }

  /**
   * PA-192 (Notes 5): Cross-vault search across all Notes vaults (default) or
   * a named subset (`vaults?: string[]`), with optional `path` and `tag` filters.
   */
  async searchNotes(input: NotesSearchRequest): Promise<NotesSearchResponse> {
    const res = await this.docWorkspaces.searchNotes({
      query: input.query,
      vaults: input.vaults,
      path: input.path,
      tag: input.tag,
      limit: input.limit,
    });
    if (!this.notesIcons || res.results.length === 0) {
      return res;
    }
    const pathsByVault = new Map<string, Set<string>>();
    for (const hit of res.results) {
      let set = pathsByVault.get(hit.vaultId);
      if (!set) {
        set = new Set();
        pathsByVault.set(hit.vaultId, set);
      }
      set.add(hit.path);
    }
    const iconByVaultAndPath = new Map<string, Map<string, NonNullable<(typeof res.results)[number]['icon']>>>();
    for (const [vId, paths] of pathsByVault) {
      iconByVaultAndPath.set(vId, this.notesIcons.resolveIconsForPaths(vId, [...paths]));
    }
    return {
      ...res,
      results: res.results.map((hit) => {
        const icon = iconByVaultAndPath.get(hit.vaultId)?.get(hit.path);
        return icon ? { ...hit, icon } : hit;
      }),
    };
  }

  /**
   * PA-194 (Notes 7): Lands a pasted or dropped image into the vault's
   * `.obsidian/app.json` `attachmentFolderPath` using PA-136's attachment
   * landing rules (`lstat`-walked segments, realpath containment, sanitized
   * unique basename, `O_EXCL | O_NOFOLLOW` no-overwrite, byte-cap streaming).
   * Never writes into `.obsidian/` or `.git/` and never writes a `.gitignore`
   * (vault attachments belong in the vault's git history).
   */
  async landNoteAttachment(
    id: string,
    opts: {
      rawName: string;
      contentType?: string | undefined;
      notePath?: string | undefined;
      source: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array>;
      maxBytes?: number | undefined;
    },
  ): Promise<NoteAttachmentUploadResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    return this.runUnderSyncLock(ws.id, async () => {
    let vaultReal: string;
    try {
      vaultReal = fs.realpathSync(ws.path);
    } catch {
      throw new NotesVaultError('Vault directory no longer exists on disk.', 'not_found');
    }

    const obsidianConfig = readObsidianVaultConfig(vaultReal);
    const linkFormat = readObsidianLinkFormat(vaultReal);
    const noteDir = validateOptionalNoteDir(opts.notePath);
    const landingDir = resolveNoteAttachmentLandingDir(obsidianConfig.attachmentFolderPath, noteDir);
    const safeName = ensureImageExtension(
      sanitizeNoteAttachmentName(opts.rawName.trim() || 'pasted-image'),
      opts.contentType,
    );
    if (landingDir) {
      this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, landingDir, { isDir: true });
    }
    const candidateRel = landingDir ? `${landingDir}/${safeName}` : safeName;
    this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, candidateRel, { isDir: false });
    const maxBytes = opts.maxBytes ?? LIMITS.maxAttachmentBytes;

    const { fd, absPath, relPath } = openExclusiveAttachment(
      { root: vaultReal, dir: landingDir },
      () => uniqueAttachmentName(safeName),
    );

    let totalBytes = 0;
    let closed = false;
    try {
      this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, relPath, { isDir: false });
      for await (const chunk of opts.source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new AttachmentError(tooLargeMessage(maxBytes), 'too_large');
        }
        if (buf.length > 0) {
          fs.writeSync(fd, buf);
        }
      }
      if (totalBytes === 0) {
        throw new AttachmentError('The uploaded attachment is empty.', 'invalid');
      }
      fs.closeSync(fd);
      closed = true;
    } catch (err) {
      if (!closed) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error during cleanup.
        }
      }
      try {
        fs.rmSync(absPath, { force: true });
      } catch {
        // Ignore cleanup error.
      }
      throw err;
    }

    const entry = await this.docWorkspaces.registerLandedFile(ws.id, relPath, absPath);
    this.invalidateGitStatus(vaultReal);

    const fileName = path.posix.basename(relPath);
    const allFiles = this.docWorkspaces.listFiles(ws.id).entries.filter((e) => !e.isDir);
    const basenameMatches = allFiles.filter(
      (e) => path.posix.basename(e.path).toLowerCase() === fileName.toLowerCase(),
    ).length;
    const isBasenameUnique = basenameMatches <= 1;

    const embedText = formatNoteAttachmentEmbed({
      relPath,
      noteDir,
      linkStyle: obsidianConfig.linkStyle,
      linkFormat,
      isBasenameUnique,
    });

    return {
      path: relPath,
      name: fileName,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      embedText,
    };
    });
  }

  /**
   * PA-195 (Notes 8): Phone quick capture into today's Obsidian daily note
   * (format/folder/template from read-only `.obsidian/daily-notes.json`,
   * appended under `## HH:mm` using versioned `baseVersion` + retry on stale
   * version) or a new note inside `doc_workspaces.inbox_dir`.
   *
   * - Idempotent when `input.captureId` is supplied (both in-flight and
   *   SQLite-persisted across restarts), checked before staging or pre-pull so
   *   retries after a timeout never duplicate appends or fail on consumed
   *   staged attachment IDs.
   * - Pulls fast-forward remote commits (`pullBeforeCapture`) before creating
   *   or appending today's daily note when a remote exists.
   * - Optional `attachmentIds` are claimed from PA-136's staging store and landed
   *   into `.obsidian/app.json`'s `attachmentFolderPath` under the bounded vault
   *   write lock (no `.gitignore` written). Pre-write failures roll back inside
   *   the vault lock; once the note write commits, attachments are never rolled
   *   back so embeds can never dangle.
   */
  async captureNote(
    id: string,
    input: NoteCaptureRequest,
    opts: CaptureNoteOptions = {},
  ): Promise<NoteCaptureResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    let vaultReal: string;
    try {
      vaultReal = fs.realpathSync(ws.path);
    } catch {
      throw new NotesVaultError('Vault directory no longer exists on disk.', 'not_found');
    }

    const clientKey = input.captureId?.trim() || undefined;
    const dbCaptureKey = clientKey ? `client:${clientKey}` : undefined;
    const inFlightKey = clientKey ? `${ws.id}:${clientKey}` : undefined;
    const requestFingerprint = computeCaptureRequestFingerprint(input);

    if (dbCaptureKey && inFlightKey) {
      const completed = this.readCompletedCapture(
        ws.id,
        dbCaptureKey,
        inFlightKey,
        requestFingerprint,
        input.target,
      );
      if (completed) return completed;

      const existingInFlight = this.inFlightCaptures.get(inFlightKey);
      if (existingInFlight) {
        if (existingInFlight.fingerprint !== requestFingerprint) {
          throw new NotesVaultError(
            'captureId is already in use for a different capture request.',
            'capture_id_conflict',
          );
        }
        const res = await existingInFlight.promise;
        const liveSyncStatus = this.sync?.getSyncStatusSnapshot(ws.id);
        return {
          ...res,
          deduplicated: true,
          ...(liveSyncStatus ? { syncStatus: liveSyncStatus } : {}),
        };
      }
    }

    const runPromise = this.executeCaptureNote(
      ws,
      vaultReal,
      input,
      opts,
      dbCaptureKey,
      inFlightKey,
      requestFingerprint,
    );
    if (!inFlightKey) {
      return runPromise;
    }

    const entry = { fingerprint: requestFingerprint, promise: runPromise };
    this.inFlightCaptures.set(inFlightKey, entry);
    try {
      return await runPromise;
    } finally {
      if (this.inFlightCaptures.get(inFlightKey) === entry) {
        this.inFlightCaptures.delete(inFlightKey);
      }
    }
  }

  private readCompletedCapture(
    vaultId: string,
    dbCaptureKey: string,
    inFlightKey: string,
    requestFingerprint: string,
    target: NoteCaptureRequest['target'],
  ): NoteCaptureResponse | null {
    let base: NoteCaptureResponse | null = null;
    if (this.db) {
      const row = readNoteCapture(this.db, vaultId, dbCaptureKey);
      if (row) {
        if (
          (row.request_fingerprint !== null && row.request_fingerprint !== requestFingerprint) ||
          (row.request_fingerprint === null && row.target !== target)
        ) {
          throw new NotesVaultError(
            'captureId was already used for a different capture request.',
            'capture_id_conflict',
          );
        }
        try {
          base = JSON.parse(row.response_json) as NoteCaptureResponse;
        } catch {
          base = null;
        }
      }
    } else {
      const entry = this.captureMemoryLedger.get(inFlightKey);
      if (entry) {
        if (entry.fingerprint !== requestFingerprint) {
          throw new NotesVaultError(
            'captureId was already used for a different capture request.',
            'capture_id_conflict',
          );
        }
        base = entry.response;
      }
    }
    if (!base) return null;
    const liveSyncStatus = this.sync?.getSyncStatusSnapshot(vaultId);
    return {
      ...base,
      deduplicated: true,
      ...(liveSyncStatus ? { syncStatus: liveSyncStatus } : {}),
    };
  }

  private async executeCaptureNote(
    ws: DocWorkspace,
    vaultReal: string,
    input: NoteCaptureRequest,
    opts: CaptureNoteOptions,
    dbCaptureKey: string | undefined,
    inFlightKey: string | undefined,
    requestFingerprint: string,
  ): Promise<NoteCaptureResponse> {
    const obsidianConfig = readObsidianVaultConfig(vaultReal);
    const linkFormat = readObsidianLinkFormat(vaultReal);
    const now = opts.now ?? this.now();
    const parts = resolveLocalDateParts(now, {
      timeZone: input.timeZone,
      timezoneOffsetMinutes: input.timezoneOffsetMinutes,
    });
    const timestampLabel = formatMomentDate('HH:mm', parts);

    let dailyResolved: ResolvedDailyNotePath | null = null;
    let taskDestination: 'board' | 'daily' | null = null;
    let taskBoardRelPath: string | null = null;
    let taskDailyHeading: string | null = null;
    let targetDir = '';
    if (input.target === 'daily') {
      const rawDailyFolder = readRawObsidianDailyNotesFolder(vaultReal);
      const dailyCheck = validateDailyNoteDestination(
        obsidianConfig.dailyNotes,
        parts,
        rawDailyFolder,
      );
      if (!dailyCheck.ok) {
        throw new DocWorkspaceValidationError(dailyCheck.error);
      }
      dailyResolved = dailyCheck.resolved;
      targetDir = dailyResolved.folder;
      assertSafeNotePath(dailyResolved.relPath);
    } else if (input.target === 'task') {
      taskDestination = input.taskDestination ?? (input.boardPath ? 'board' : 'daily');
      if (taskDestination === 'board') {
        const rawBoard = (input.boardPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rawBoard) {
          throw new DocWorkspaceValidationError('Board task capture requires a boardPath.');
        }
        assertSafeNotePath(rawBoard);
        taskBoardRelPath = rawBoard;
        const dir = path.posix.dirname(rawBoard);
        targetDir = dir === '.' ? '' : dir;
      } else {
        const rawDailyFolder = readRawObsidianDailyNotesFolder(vaultReal);
        const dailyCheck = validateDailyNoteDestination(
          obsidianConfig.dailyNotes,
          parts,
          rawDailyFolder,
        );
        if (!dailyCheck.ok) {
          throw new DocWorkspaceValidationError(dailyCheck.error);
        }
        dailyResolved = dailyCheck.resolved;
        targetDir = dailyResolved.folder;
        assertSafeNotePath(dailyResolved.relPath);

        let configuredHeading = '';
        if (this.vaultConfig) {
          try {
            const cfg = this.vaultConfig.getConfig(ws.id);
            configuredHeading = cfg.config.quickTask?.dailyHeading?.trim() ?? '';
          } catch {
            configuredHeading = '';
          }
        }
        taskDailyHeading =
          input.dailyHeading?.trim() || configuredHeading || DEFAULT_QUICK_TASK_DAILY_HEADING;
      }
    } else {
      const inboxCheck = validateInboxCaptureFolder(ws.inboxDir);
      if (!inboxCheck.ok) {
        throw new DocWorkspaceValidationError(inboxCheck.error);
      }
      // Use the exact same validated folder resolver for both the note path and
      // relative attachment landing (`./assets`, `.`) so unusual `inboxDir`
      // values (e.g. `Inbox: phone`) never diverge between the note and embeds.
      targetDir = inboxCheck.folder;
    }

    const attachmentIds = input.attachmentIds ?? [];
    if (attachmentIds.length > 0 && !opts.attachmentStaging) {
      throw new AttachmentError('Attachment staging is not configured on this server.', 'invalid');
    }

    const prePullWaitMs = opts.prePullWaitMs ?? this.capturePrePullWaitMs;
    const lockTimeoutMs = opts.lockTimeoutMs ?? this.captureLockTimeoutMs;
    const rollbackLockTimeoutMs =
      opts.rollbackLockTimeoutMs ??
      (opts.lockTimeoutMs !== undefined
        ? Math.min(this.captureRollbackLockTimeoutMs, Math.max(opts.lockTimeoutMs, 50))
        : this.captureRollbackLockTimeoutMs);

    // Layer 1 (Prevention): before creating or appending today's daily note or
    // splicing into a Kanban board, pull fast-forward remote commits (unlocked
    // fetch + locked `--ff-only`) so desktop edits are present before we write.
    if ((input.target === 'daily' || input.target === 'task') && this.sync && prePullWaitMs > 0) {
      await this.sync.pullBeforeCapture(ws.id, { timeoutMs: prePullWaitMs });
    }

    let staged: StagedAttachment[] = [];
    let stagedTaken = false;
    let noteCommitted = false;
    let attachmentsRolledBack = false;

    const landedFiles: Array<{
      staged: StagedAttachment;
      absPath: string;
      relPath: string;
      name: string;
      size: number;
      embedText: string;
    }> = [];

    const rollbackAttachmentsLocked = async (): Promise<void> => {
      if (noteCommitted || attachmentsRolledBack) return;
      attachmentsRolledBack = true;
      for (const item of landedFiles) {
        try {
          fs.renameSync(item.absPath, item.staged.stagedPath);
        } catch {
          try {
            fs.copyFileSync(item.absPath, item.staged.stagedPath);
            fs.rmSync(item.absPath, { force: true });
          } catch {
            fs.rmSync(item.absPath, { force: true });
          }
        }
      }
      if (staged.length > 0 && opts.attachmentStaging) {
        opts.attachmentStaging.release(staged);
      }
      for (const item of landedFiles) {
        await this.docWorkspaces
          .ensureFileFresh(ws.id, item.relPath, { suppressExternalVersion: true })
          .catch(() => undefined);
      }
    };

    const landStagedIntoVaultLocked = async (): Promise<void> => {
      if (stagedTaken) return;
      stagedTaken = true;
      if (attachmentIds.length === 0 || !opts.attachmentStaging) return;
      staged = opts.attachmentStaging.take(attachmentIds, opts.principal ?? 'session');
      if (staged.length === 0) return;

      const landingDir = resolveNoteAttachmentLandingDir(obsidianConfig.attachmentFolderPath, targetDir);
      const rawLanded: Array<{ staged: StagedAttachment; absPath: string; relPath: string }> = [];
      try {
        if (landingDir) {
          this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, landingDir, { isDir: true });
        }
        for (const entry of staged) {
          const safeName = ensureFileExtension(
            sanitizeNoteAttachmentName(entry.name || 'attachment'),
            entry.mediaType,
          );
          const candidateRel = landingDir ? `${landingDir}/${safeName}` : safeName;
          this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, candidateRel, { isDir: false });
          const { absPath, relPath } = landAttachment(
            { root: vaultReal, dir: landingDir },
            { kind: 'file', path: entry.stagedPath },
            () => uniqueAttachmentName(safeName),
          );
          rawLanded.push({ staged: entry, absPath, relPath });
          this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(ws.id, relPath, { isDir: false });
        }
      } catch (err) {
        attachmentsRolledBack = true;
        for (const done of rawLanded) {
          try {
            fs.renameSync(done.absPath, done.staged.stagedPath);
          } catch {
            fs.rmSync(done.absPath, { force: true });
          }
        }
        opts.attachmentStaging.release(staged);
        throw err;
      }

      for (const item of rawLanded) {
        const reg = await this.docWorkspaces.registerLandedFile(ws.id, item.relPath, item.absPath);
        landedFiles.push({
          staged: item.staged,
          absPath: item.absPath,
          relPath: item.relPath,
          name: path.posix.basename(item.relPath),
          size: reg.size,
          embedText: '',
        });
      }

      const allFiles = this.docWorkspaces.listFiles(ws.id).entries.filter((e) => !e.isDir);
      const basenameCounts = new Map<string, number>();
      for (const f of allFiles) {
        const key = path.posix.basename(f.path).toLowerCase();
        basenameCounts.set(key, (basenameCounts.get(key) ?? 0) + 1);
      }
      for (const item of landedFiles) {
        const key = item.name.toLowerCase();
        const isBasenameUnique = (basenameCounts.get(key) ?? 1) <= 1;
        item.embedText = formatNoteAttachmentEmbed({
          relPath: item.relPath,
          noteDir: targetDir,
          linkStyle: obsidianConfig.linkStyle,
          linkFormat,
          isBasenameUnique,
        });
      }
    };

    const buildLandedAttachments = (): NoteCaptureLandedAttachment[] =>
      landedFiles.map((f) => ({
        path: f.relPath,
        name: f.name,
        size: f.size,
        embedText: f.embedText,
      }));

    const recordCaptureCommittedLocked = (params: {
      path: string;
      created: boolean;
      createdFromTemplate: boolean;
      prevContentSha256: string | null;
      version: string;
      retries: number;
      captureBlock: (TimestampedCaptureBlock & { templatePrefix?: string }) | null;
      boardLane?: string;
      dailyHeading?: string;
    }): NoteCaptureResponse => {
      const baseResponse: NoteCaptureResponse = {
        ok: true,
        vaultId: ws.id,
        target: input.target,
        path: params.path,
        created: params.created,
        createdFromTemplate: params.createdFromTemplate,
        version: params.version,
        retries: params.retries,
        attachments: buildLandedAttachments(),
        ...(params.boardLane ? { boardLane: params.boardLane } : {}),
        ...(params.dailyHeading ? { dailyHeading: params.dailyHeading } : {}),
      };
      try {
        if (this.db) {
          insertNoteCapture(this.db, {
            vault_id: ws.id,
            capture_id: dbCaptureKey ?? `auto:${crypto.randomUUID()}`,
            request_fingerprint: requestFingerprint,
            target: input.target,
            rel_path: params.path,
            created_locally: params.created ? 1 : 0,
            prev_content_sha256: params.prevContentSha256,
            next_content_sha256: params.version,
            capture_block_json: params.captureBlock ? JSON.stringify(params.captureBlock) : null,
            response_json: JSON.stringify(baseResponse),
            created_at: Date.now(),
          });
        } else if (inFlightKey) {
          this.captureMemoryLedger.set(inFlightKey, {
            fingerprint: requestFingerprint,
            response: baseResponse,
          });
        }
      } catch (err) {
        this.logger?.warn({ err, vaultId: ws.id, path: params.path }, 'failed to persist capture ledger row');
      }
      return baseResponse;
    };

    let baseResponse: NoteCaptureResponse;

    if (input.target === 'inbox') {
      baseResponse = await this.runUnderSyncLock(
        ws.id,
        async () => {
          try {
            await landStagedIntoVaultLocked();
            const embedLines = landedFiles.map((f) => f.embedText);
            const body = buildInboxCaptureContent({ text: input.text, embedLines });
            for (let attempt = 0; attempt < MAX_INBOX_NAME_ATTEMPTS; attempt++) {
              const disambiguator =
                attempt === 0
                  ? undefined
                  : attempt < 8
                    ? String(attempt + 1)
                    : crypto.randomBytes(2).toString('hex');
              const relPath = buildInboxCaptureRelPath(ws.inboxDir, {
                title: input.title,
                parts,
                disambiguator,
              });
              assertSafeNotePath(relPath);
              try {
                const doc = await this.docWorkspaces.createTextFile(ws.id, relPath, body, 'user');
                noteCommitted = true;
                const recorded = recordCaptureCommittedLocked({
                  path: doc.path,
                  created: true,
                  createdFromTemplate: false,
                  prevContentSha256: null,
                  version: doc.version,
                  retries: attempt,
                  captureBlock: null,
                });
                if (opts.onAfterWrite) {
                  await opts.onAfterWrite({ relPath: doc.path, version: doc.version });
                }
                return recorded;
              } catch (err) {
                if (err instanceof DocWorkspaceAlreadyExistsError) {
                  continue;
                }
                throw err;
              }
            }
            throw new NotesVaultError('Could not find a free filename in the inbox folder.', 'already_exists');
          } catch (err) {
            if (!noteCommitted) {
              await rollbackAttachmentsLocked();
            }
            throw err;
          }
        },
        { timeoutMs: lockTimeoutMs },
      );
    } else if (input.target === 'task' && taskDestination === 'board') {
      const boardRelPath = taskBoardRelPath!;
      let completedResponse: NoteCaptureResponse | null = null;
      try {
        for (let attempt = 0; attempt < MAX_CAPTURE_APPEND_RETRIES; attempt++) {
          const stepResult = await this.runUnderSyncLock(
            ws.id,
            async () => {
              try {
                await landStagedIntoVaultLocked();
                const embedLines = landedFiles.map((f) => f.embedText);
                const existingDoc = await this.docWorkspaces.readTextFile(ws.id, boardRelPath);
                const board = parseKanbanBoard(existingDoc.content);
                if (!board.isKanban) {
                  throw new DocWorkspaceValidationError(
                    `${boardRelPath} is not a Kanban board (missing kanban-plugin frontmatter).`,
                  );
                }
                if (board.lanes.length === 0) {
                  throw new DocWorkspaceValidationError(
                    `${boardRelPath} has no lanes to add a task to.`,
                  );
                }

                let targetLane = board.lanes[0]!;
                if (input.boardLane?.trim()) {
                  const wanted = input.boardLane.trim().toLowerCase();
                  const matched = board.lanes.find(
                    (l) =>
                      l.title.trim().toLowerCase() === wanted ||
                      l.rawHeading.trim().toLowerCase() === wanted,
                  );
                  if (!matched) {
                    throw new DocWorkspaceValidationError(
                      `Lane "${input.boardLane.trim()}" was not found on board ${boardRelPath}.`,
                    );
                  }
                  targetLane = matched;
                } else {
                  const firstOpen = board.lanes.find((l) => !l.shouldMarkItemsComplete);
                  if (firstOpen) targetLane = firstOpen;
                }

                const cardBody = formatQuickTaskCardBody({
                  text: input.text,
                  due: input.due,
                  priority: input.priority,
                  embedLines,
                });
                const spliced = spliceKanbanAddCard(
                  existingDoc.content,
                  targetLane.index,
                  cardBody,
                );
                if (!spliced.changed) {
                  throw new DocWorkspaceValidationError('Could not add task to target Kanban lane.');
                }

                if (opts.onBeforeSave) {
                  await opts.onBeforeSave(attempt, {
                    relPath: existingDoc.path,
                    baseVersion: existingDoc.version,
                  });
                }
                try {
                  const saved = await this.docWorkspaces.saveTextFile(
                    ws.id,
                    existingDoc.path,
                    spliced.content,
                    existingDoc.version,
                    'user',
                  );
                  noteCommitted = true;
                  const recorded = recordCaptureCommittedLocked({
                    path: saved.path,
                    created: false,
                    createdFromTemplate: false,
                    prevContentSha256: existingDoc.version,
                    version: saved.version,
                    retries: attempt,
                    captureBlock: null,
                    boardLane: targetLane.title,
                  });
                  if (opts.onAfterWrite) {
                    await opts.onAfterWrite({ relPath: saved.path, version: saved.version });
                  }
                  return { done: true as const, response: recorded };
                } catch (err) {
                  if (err instanceof DocVersionConflictError) {
                    return { done: false as const };
                  }
                  throw err;
                }
              } catch (err) {
                if (!noteCommitted) {
                  await rollbackAttachmentsLocked();
                }
                throw err;
              }
            },
            { timeoutMs: lockTimeoutMs },
          );

          if (stepResult.done) {
            completedResponse = stepResult.response;
            break;
          }

          if (attempt + 1 < MAX_CAPTURE_APPEND_RETRIES) {
            await delayMs(10 + Math.floor(Math.random() * 25));
          }
        }

        if (!completedResponse) {
          throw new DocVersionConflictError(
            `${boardRelPath} changed repeatedly while adding task; please try again.`,
          );
        }
      } catch (err) {
        if (!noteCommitted && stagedTaken && !attachmentsRolledBack) {
          try {
            await this.runUnderSyncLock(ws.id, () => rollbackAttachmentsLocked(), {
              timeoutMs: rollbackLockTimeoutMs,
            });
          } catch (rollbackErr) {
            if (rollbackErr instanceof NotesSyncError && rollbackErr.code === 'lock_timeout') {
              this.scheduleBackgroundRollback(ws.id, rollbackAttachmentsLocked);
            }
          }
        }
        throw err;
      }

      baseResponse = completedResponse;
    } else if (input.target === 'task' && taskDestination === 'daily') {
      const daily = dailyResolved!;
      const heading = taskDailyHeading ?? DEFAULT_QUICK_TASK_DAILY_HEADING;
      const templateRel = obsidianConfig.dailyNotes?.template ?? '';
      let completedResponse: NoteCaptureResponse | null = null;
      try {
        for (let attempt = 0; attempt < MAX_CAPTURE_APPEND_RETRIES; attempt++) {
          const stepResult = await this.runUnderSyncLock(
            ws.id,
            async () => {
              try {
                await landStagedIntoVaultLocked();
                const embedLines = landedFiles.map((f) => f.embedText);
                const taskLines = formatQuickTaskChecklistLine({
                  text: input.text,
                  due: input.due,
                  priority: input.priority,
                  embedLines,
                });
                const creatable = this.docWorkspaces.resolveCreatablePath(ws.id, daily.relPath);
                const existsNow = fs.existsSync(creatable.absPath);

                if (!existsNow) {
                  const templateRaw = readVaultTemplateSafely(vaultReal, templateRel);
                  const baseContent =
                    templateRaw !== null
                      ? expandObsidianTemplate(templateRaw, {
                          title: daily.title,
                          format: daily.format,
                          parts,
                        })
                      : '';
                  const nextContent = spliceTaskUnderHeading(baseContent, heading, taskLines).content;
                  if (opts.onBeforeSave) {
                    await opts.onBeforeSave(attempt, { relPath: daily.relPath, baseVersion: null });
                  }
                  try {
                    const doc = await this.docWorkspaces.createTextFile(ws.id, daily.relPath, nextContent, 'user');
                    noteCommitted = true;
                    const recorded = recordCaptureCommittedLocked({
                      path: doc.path,
                      created: true,
                      createdFromTemplate: templateRaw !== null,
                      prevContentSha256: null,
                      version: doc.version,
                      retries: attempt,
                      captureBlock: null,
                      dailyHeading: heading,
                    });
                    if (opts.onAfterWrite) {
                      await opts.onAfterWrite({ relPath: doc.path, version: doc.version });
                    }
                    return { done: true as const, response: recorded };
                  } catch (err) {
                    if (err instanceof DocWorkspaceAlreadyExistsError) {
                      return { done: false as const };
                    }
                    throw err;
                  }
                }

                let existingDoc: NoteDocumentResponse;
                try {
                  existingDoc = await this.docWorkspaces.readTextFile(ws.id, daily.relPath);
                } catch (err) {
                  if (isMissingNoteError(err)) {
                    return { done: false as const };
                  }
                  throw err;
                }

                const nextContent = spliceTaskUnderHeading(existingDoc.content, heading, taskLines).content;
                if (opts.onBeforeSave) {
                  await opts.onBeforeSave(attempt, {
                    relPath: existingDoc.path,
                    baseVersion: existingDoc.version,
                  });
                }
                try {
                  const saved = await this.docWorkspaces.saveTextFile(
                    ws.id,
                    existingDoc.path,
                    nextContent,
                    existingDoc.version,
                    'user',
                  );
                  noteCommitted = true;
                  const recorded = recordCaptureCommittedLocked({
                    path: saved.path,
                    created: false,
                    createdFromTemplate: false,
                    prevContentSha256: existingDoc.version,
                    version: saved.version,
                    retries: attempt,
                    captureBlock: null,
                    dailyHeading: heading,
                  });
                  if (opts.onAfterWrite) {
                    await opts.onAfterWrite({ relPath: saved.path, version: saved.version });
                  }
                  return { done: true as const, response: recorded };
                } catch (err) {
                  if (err instanceof DocVersionConflictError || isMissingNoteError(err)) {
                    return { done: false as const };
                  }
                  throw err;
                }
              } catch (err) {
                if (!noteCommitted) {
                  await rollbackAttachmentsLocked();
                }
                throw err;
              }
            },
            { timeoutMs: lockTimeoutMs },
          );

          if (stepResult.done) {
            completedResponse = stepResult.response;
            break;
          }

          if (attempt + 1 < MAX_CAPTURE_APPEND_RETRIES) {
            await delayMs(10 + Math.floor(Math.random() * 25));
          }
        }

        if (!completedResponse) {
          throw new DocVersionConflictError(
            `${daily.relPath} changed repeatedly while adding task; please try again.`,
          );
        }
      } catch (err) {
        if (!noteCommitted && stagedTaken && !attachmentsRolledBack) {
          try {
            await this.runUnderSyncLock(ws.id, () => rollbackAttachmentsLocked(), {
              timeoutMs: rollbackLockTimeoutMs,
            });
          } catch (rollbackErr) {
            if (rollbackErr instanceof NotesSyncError && rollbackErr.code === 'lock_timeout') {
              this.scheduleBackgroundRollback(ws.id, rollbackAttachmentsLocked);
            }
          }
        }
        throw err;
      }

      baseResponse = completedResponse;
    } else {
      const daily = dailyResolved!;
      const templateRel = obsidianConfig.dailyNotes?.template ?? '';

      // Retry loop for optimistic-concurrency appends: each attempt acquires
      // `withVaultWriteLock` (bounded by `lockTimeoutMs`, preventing overlap with
      // git sync/rebase) and `withFileLock` inside `DocWorkspaceService`
      // (preventing overlap with concurrent Pocket Agent edits).
      let completedResponse: NoteCaptureResponse | null = null;
      try {
        for (let attempt = 0; attempt < MAX_CAPTURE_APPEND_RETRIES; attempt++) {
          const stepResult = await this.runUnderSyncLock(
            ws.id,
            async () => {
              try {
                await landStagedIntoVaultLocked();
                const embedLines = landedFiles.map((f) => f.embedText);
                const captureBlock: TimestampedCaptureBlock = {
                  timestampLabel,
                  text: input.text,
                  ...(embedLines.length > 0 ? { embedLines } : {}),
                };
                const creatable = this.docWorkspaces.resolveCreatablePath(ws.id, daily.relPath);
                const existsNow = fs.existsSync(creatable.absPath);

                if (!existsNow) {
                  const templateRaw = readVaultTemplateSafely(vaultReal, templateRel);
                  const baseContent =
                    templateRaw !== null
                      ? expandObsidianTemplate(templateRaw, {
                          title: daily.title,
                          format: daily.format,
                          parts,
                        })
                      : '';
                  const nextContent = appendTimestampedCapture(baseContent, captureBlock);
                  if (opts.onBeforeSave) {
                    await opts.onBeforeSave(attempt, { relPath: daily.relPath, baseVersion: null });
                  }
                  try {
                    const doc = await this.docWorkspaces.createTextFile(ws.id, daily.relPath, nextContent, 'user');
                    noteCommitted = true;
                    const recorded = recordCaptureCommittedLocked({
                      path: doc.path,
                      created: true,
                      createdFromTemplate: templateRaw !== null,
                      prevContentSha256: null,
                      version: doc.version,
                      retries: attempt,
                      captureBlock: {
                        ...captureBlock,
                        ...(baseContent.length > 0 ? { templatePrefix: baseContent } : {}),
                      },
                    });
                    if (opts.onAfterWrite) {
                      await opts.onAfterWrite({ relPath: doc.path, version: doc.version });
                    }
                    return { done: true as const, response: recorded };
                  } catch (err) {
                    if (err instanceof DocWorkspaceAlreadyExistsError) {
                      return { done: false as const };
                    }
                    throw err;
                  }
                }

                let existingDoc: NoteDocumentResponse;
                try {
                  existingDoc = await this.docWorkspaces.readTextFile(ws.id, daily.relPath);
                } catch (err) {
                  if (isMissingNoteError(err)) {
                    return { done: false as const };
                  }
                  throw err;
                }

                const nextContent = appendTimestampedCapture(existingDoc.content, captureBlock);
                if (opts.onBeforeSave) {
                  await opts.onBeforeSave(attempt, {
                    relPath: existingDoc.path,
                    baseVersion: existingDoc.version,
                  });
                }
                try {
                  const saved = await this.docWorkspaces.saveTextFile(
                    ws.id,
                    existingDoc.path,
                    nextContent,
                    existingDoc.version,
                    'user',
                  );
                  noteCommitted = true;
                  const recorded = recordCaptureCommittedLocked({
                    path: saved.path,
                    created: false,
                    createdFromTemplate: false,
                    prevContentSha256: existingDoc.version,
                    version: saved.version,
                    retries: attempt,
                    captureBlock,
                  });
                  if (opts.onAfterWrite) {
                    await opts.onAfterWrite({ relPath: saved.path, version: saved.version });
                  }
                  return { done: true as const, response: recorded };
                } catch (err) {
                  if (err instanceof DocVersionConflictError || isMissingNoteError(err)) {
                    return { done: false as const };
                  }
                  throw err;
                }
              } catch (err) {
                if (!noteCommitted) {
                  await rollbackAttachmentsLocked();
                }
                throw err;
              }
            },
            { timeoutMs: lockTimeoutMs },
          );

          if (stepResult.done) {
            completedResponse = stepResult.response;
            break;
          }

          // Brief jittered yield before retrying so rapid concurrent writers settle cleanly.
          if (attempt + 1 < MAX_CAPTURE_APPEND_RETRIES) {
            await delayMs(10 + Math.floor(Math.random() * 25));
          }
        }

        if (!completedResponse) {
          throw new DocVersionConflictError(
            `${daily.relPath} changed repeatedly while appending capture; please try again.`,
          );
        }
      } catch (err) {
        // If attachments were landed on an earlier attempt before retries
        // exhausted or a later lock wait timed out, try to roll back under the
        // vault lock with a bounded wait. If the holder is wedged beyond that
        // budget, schedule the locked rollback in the background so the caller
        // receives its retryable 503 promptly without mutating unlocked.
        if (!noteCommitted && stagedTaken && !attachmentsRolledBack) {
          try {
            await this.runUnderSyncLock(ws.id, () => rollbackAttachmentsLocked(), {
              timeoutMs: rollbackLockTimeoutMs,
            });
          } catch (rollbackErr) {
            if (rollbackErr instanceof NotesSyncError && rollbackErr.code === 'lock_timeout') {
              this.logger?.warn(
                { err: rollbackErr, vaultId: ws.id, waitMs: rollbackLockTimeoutMs },
                'timed out waiting for vault lock to roll back landed attachments; scheduling background rollback',
              );
              this.scheduleBackgroundRollback(ws.id, rollbackAttachmentsLocked);
            } else {
              this.logger?.warn(
                { err: rollbackErr, vaultId: ws.id },
                'failed to roll back landed attachments under vault lock',
              );
            }
          }
        }
        throw err;
      }

      baseResponse = completedResponse;
    }

    this.invalidateGitStatus(vaultReal);
    const syncStatus = await this.triggerCaptureSyncBounded(ws.id);

    return {
      ...baseResponse,
      ...(syncStatus ? { syncStatus } : {}),
    };
  }

  private async triggerCaptureSyncBounded(vaultId: string): Promise<VaultSyncStatus | undefined> {
    if (!this.sync) return undefined;
    const syncOp = this.sync.syncVault(vaultId, 'capture').catch((err) => {
      this.logger?.warn({ err, vaultId }, 'post-capture vault sync failed');
      return this.sync?.getSyncStatusSnapshot(vaultId);
    });
    if (this.captureSyncWaitMs <= 0) {
      return this.sync.getSyncStatusSnapshot(vaultId);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const bounded = new Promise<VaultSyncStatus | undefined>((resolve) => {
        timer = setTimeout(() => {
          resolve(this.sync?.getSyncStatusSnapshot(vaultId));
        }, this.captureSyncWaitMs);
      });
      return await Promise.race([syncOp, bounded]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
};

function ensureFileExtension(safeName: string, contentType?: string): string {
  if (path.extname(safeName)) return safeName;
  const normalizedType = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const inferred = MIME_TO_EXT[normalizedType] ?? (normalizedType.startsWith('image/') ? '.png' : '');
  return inferred ? `${safeName}${inferred}` : safeName;
}

function ensureImageExtension(safeName: string, contentType?: string): string {
  return ensureFileExtension(safeName, contentType);
}

function assertSafeNotePath(relPath: string): void {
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
}

function isMissingNoteError(err: unknown): boolean {
  if (err instanceof DocWorkspaceNotFoundError) return true;
  if (err instanceof DocWorkspaceValidationError && err.message.startsWith('Path does not exist:')) {
    return true;
  }
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function computeCaptureRequestFingerprint(input: NoteCaptureRequest): string {
  const canonical = JSON.stringify({
    target: input.target,
    text: input.text,
    title: input.target === 'inbox' ? (input.title?.trim() ?? '') : '',
    ...(input.target === 'task'
      ? {
          taskDestination: input.taskDestination ?? (input.boardPath ? 'board' : 'daily'),
          boardPath: input.boardPath?.trim() ?? '',
          boardLane: input.boardLane?.trim() ?? '',
          dailyHeading: input.dailyHeading?.trim() ?? '',
          due: input.due ?? '',
          priority: input.priority ?? '',
        }
      : {}),
    attachmentIds: input.attachmentIds ?? [],
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reads an Obsidian Daily Notes template strictly inside `vaultReal` using
 * segment-by-segment `lstat` checks + `O_RDONLY | O_NOFOLLOW` (refusing
 * symlinks, `.obsidian/`, `.git/`, hidden paths, or oversized/binary files).
 * Returns `null` when no template is configured or the template file is absent.
 */
function readVaultTemplateSafely(vaultReal: string, templateRelRaw: string): string | null {
  const cleaned = templateRelRaw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return null;
  const candidates = cleaned.toLowerCase().endsWith('.md') ? [cleaned] : [`${cleaned}.md`, cleaned];

  for (const rel of candidates) {
    if (
      rel.includes('\0') ||
      isObsidianPath(rel) ||
      isProtectedWorkspacePath(rel) ||
      isHiddenWorkspacePath(rel)
    ) {
      continue;
    }
    const segments = rel.split('/');
    if (segments.some((s) => !s || s === '.' || s === '..')) continue;

    let current = vaultReal;
    let symlinkOrInvalid = false;
    for (let i = 0; i < segments.length; i++) {
      current = path.join(current, segments[i]!);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch {
        symlinkOrInvalid = true;
        break;
      }
      // Node/libuv `lstatSync` reports both Windows symlinks and NTFS junctions
      // (`IO_REPARSE_TAG_MOUNT_POINT`) as `isSymbolicLink() === true`.
      if (stat.isSymbolicLink()) {
        symlinkOrInvalid = true;
        break;
      }
      if (i < segments.length - 1 && !stat.isDirectory()) {
        symlinkOrInvalid = true;
        break;
      }
    }
    if (symlinkOrInvalid) continue;

    let realFile: string;
    try {
      realFile = fs.realpathSync(current);
    } catch {
      continue;
    }
    if (!isContained(vaultReal, realFile)) continue;

    let fd: number;
    try {
      fd = openNoFollow(realFile, fs.constants.O_RDONLY);
    } catch {
      continue;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_DAILY_TEMPLATE_BYTES) continue;
      if (stat.size === 0) return '';
      const buf = Buffer.allocUnsafe(stat.size);
      const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
      const slice = buf.subarray(0, bytesRead);
      if (slice.includes(0)) continue;
      return slice.toString('utf8');
    } catch {
      continue;
    } finally {
      fs.closeSync(fd);
    }
  }
  return null;
}

function validateOptionalNoteDir(notePathRaw?: string): string {
  if (!notePathRaw || !notePathRaw.trim()) return '';
  const cleaned = notePathRaw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  if (cleaned.includes('\0') || isObsidianPath(cleaned)) {
    throw new DocWorkspaceValidationError('Invalid notePath for attachment placement.');
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new DocWorkspaceValidationError('Invalid notePath for attachment placement.');
    }
  }
  return segments.length > 1 ? segments.slice(0, -1).join('/') : '';
}

function resolveNoteAttachmentLandingDir(attachmentFolderPath: string, noteDir: string): string {
  const setting = attachmentFolderPath.trim().replace(/\\/g, '/');
  let targetDir = '';
  if (!setting || setting === '/') {
    targetDir = '';
  } else if (setting === '.' || setting === './') {
    targetDir = noteDir;
  } else if (setting.startsWith('./')) {
    const sub = setting.slice(2).replace(/^\/+|\/+$/g, '');
    targetDir = noteDir ? (sub ? `${noteDir}/${sub}` : noteDir) : sub;
  } else {
    targetDir = setting.replace(/^\/+|\/+$/g, '');
  }

  if (!targetDir) return '';
  if (targetDir.includes('\0') || isObsidianPath(targetDir)) {
    throw new AttachmentError('Refusing to save an attachment into .obsidian/.', 'forbidden');
  }
  if (isProtectedWorkspacePath(targetDir) || isHiddenWorkspacePath(targetDir)) {
    throw new AttachmentError('Refusing to save an attachment into a protected or hidden folder.', 'forbidden');
  }
  for (const seg of targetDir.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new AttachmentError('Refusing invalid attachment folder path.', 'forbidden');
    }
  }
  return targetDir;
}

/**
 * PA-194: Sanitizes a vault attachment filename so it is safe both on disk
 * (via PA-136's `sanitizeAttachmentName`) and inside Obsidian wikilinks
 * (`![[...]]`) and Markdown image embeds (`![alt](url)`).
 *
 * Strips Obsidian link metacharacters (`[`, `]`, `|`, `#`, `^`) so uploaded
 * filenames can never terminate `![[...]]` early or be misparsed as heading
 * or block references.
 */
export function sanitizeNoteAttachmentName(raw: string): string {
  const base = sanitizeAttachmentName(raw);
  const rawExt = path.posix.extname(base);
  const ext = /^\.[A-Za-z0-9]{1,16}$/.test(rawExt) ? rawExt : '';
  let stem = ext ? base.slice(0, -rawExt.length) : base;
  stem = stem
    .replace(/[[\]|#^]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!stem || /^_+$/.test(stem)) {
    stem = 'file';
  }
  return sanitizeAttachmentName(`${stem}${ext}`);
}

function encodePosixPathSegments(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) =>
      seg === '.' || seg === '..'
        ? seg
        : encodeURIComponent(seg).replace(/\(/g, '%28').replace(/\)/g, '%29'),
    )
    .join('/');
}

function relativePosixPath(fromDir: string, toPath: string): string {
  if (!fromDir) return toPath;
  const rel = path.posix.relative(fromDir, toPath);
  return rel || path.posix.basename(toPath);
}

function formatNoteAttachmentEmbed(opts: {
  relPath: string;
  noteDir: string;
  linkStyle: 'wikilink' | 'markdown';
  linkFormat: ObsidianNewLinkFormat;
  isBasenameUnique: boolean;
}): string {
  const fileName = path.posix.basename(opts.relPath);
  if (opts.linkStyle === 'markdown') {
    const target =
      opts.linkFormat === 'absolute'
        ? opts.relPath
        : relativePosixPath(opts.noteDir, opts.relPath);
    return `![${fileName}](${encodePosixPathSegments(target)})`;
  }
  if (opts.linkFormat === 'absolute') {
    return `![[${opts.relPath}]]`;
  }
  if (opts.linkFormat === 'relative') {
    return `![[${relativePosixPath(opts.noteDir, opts.relPath)}]]`;
  }
  // shortest (Obsidian default)
  return opts.isBasenameUnique ? `![[${fileName}]]` : `![[${opts.relPath}]]`;
}

function plannerChatAttentionRank(chat: PlannerChat): number {
  if (chat.awaitingApproval) return 0;
  if (chat.busy) return 1;
  if (chat.unread) return 2;
  return 3;
}

function comparePlannerChatsForVault(a: PlannerChat, b: PlannerChat): number {
  const rankDiff = plannerChatAttentionRank(a) - plannerChatAttentionRank(b);
  if (rankDiff !== 0) return rankDiff;
  return b.lastActivityAt - a.lastActivityAt;
}
