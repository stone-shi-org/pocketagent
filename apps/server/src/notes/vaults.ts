import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  LIMITS,
  type CloneVaultRequest,
  type CreateNewVaultRequest,
  type DocWorkspace,
  type NoteAttachmentUploadResponse,
  type NoteDocumentResponse,
  type NotesSearchRequest,
  type NotesSearchResponse,
  type NoteVaultChatsResponse,
  type NoteVaultEvent,
  type NoteVaultInfo,
  type NoteVaultTreeResponse,
  type PlannerChat,
  type SaveNoteResponse,
  type UpdateVaultRequest,
  type VaultWatcherStatus,
} from '@pocketagent/protocol';
import {
  AttachmentError,
  openExclusiveAttachment,
  sanitizeAttachmentName,
  tooLargeMessage,
  uniqueAttachmentName,
} from '../attachments/index.js';
import {
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  isHiddenWorkspacePath,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { GitStatusTracker, SAFE_GIT_CONFIG_ARGS } from '../git/status.js';
import type { PlannerChatService } from '../planner/chats.js';
import { readGitBranch, type ProjectService } from '../projects/index.js';
import { buildChildEnv } from '../sessions/env.js';
import type { SessionManager } from '../sessions/manager.js';
import { isContained, WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import {
  isObsidianPath,
  readObsidianLinkFormat,
  readObsidianVaultConfig,
  type ObsidianNewLinkFormat,
} from './obsidian-config.js';
import type { NotesSyncService } from './sync.js';
import type { NotesWorktreeService } from './worktrees.js';

const execFileAsync = promisify(execFile);

const GIT_CLONE_TIMEOUT_MS = 120_000;
const GIT_INIT_TIMEOUT_MS = 15_000;

export class NotesVaultError extends Error {
  override readonly name = 'NotesVaultError';
  constructor(
    message: string,
    readonly code: 'invalid' | 'forbidden' | 'not_found' | 'already_exists' | 'git_failed',
  ) {
    super(message);
  }
}

export interface NotesVaultServiceOptions {
  workspaces: WorkspaceRegistry;
  docWorkspaces: DocWorkspaceService;
  dataDir: string;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  gitStatusTtlMs?: number;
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
  const cleaned = label
    .trim()
    .replace(/[/\\:\0*?<>|"]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitizeFolderName(cleaned || 'notes-vault');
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
  const stripped = remoteUrl.replace(/\/+$/, '').replace(/\.git$/i, '');
  const lastSlash = stripped.lastIndexOf('/');
  const lastColon = stripped.lastIndexOf(':');
  const idx = Math.max(lastSlash, lastColon);
  const candidate = idx >= 0 ? stripped.slice(idx + 1) : stripped;
  return sanitizeFolderName(candidate || 'notes-vault');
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
  private readonly workspaces: WorkspaceRegistry;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly dataDirReal: string;
  private readonly logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  private readonly gitStatus: GitStatusTracker;
  private sync: NotesSyncService | null = null;
  private vaultWorktrees: NotesWorktreeService | null = null;
  private chatServices: {
    projects: ProjectService;
    sessions: SessionManager;
    plannerChats: PlannerChatService;
  } | null = null;

  constructor(opts: NotesVaultServiceOptions) {
    this.workspaces = opts.workspaces;
    this.docWorkspaces = opts.docWorkspaces;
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
  }

  /** PA-190: Attach git sync and worktree services once `RunQueue` and `PlannerChatService` exist. */
  attachSyncServices(sync: NotesSyncService, vaultWorktrees: NotesWorktreeService): void {
    this.sync = sync;
    this.vaultWorktrees = vaultWorktrees;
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
      try {
        out.add(fs.realpathSync(ws.path));
      } catch {
        // Keep stored path if directory is temporarily absent.
      }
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
      inboxDir: ws.inboxDir,
      versionStoreAvailable: ws.versionStoreAvailable ?? true,
      defaultWorktreeMode: 'none',
      isGitRepo: isRepo,
      gitBranch,
      gitStatus,
      obsidianConfig,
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

  private async resolveValidatedParentDir(parentDirRaw: string): Promise<string> {
    let parentReal: string;
    try {
      parentReal = await this.workspaces.canonicalDirectory(parentDirRaw);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        const code = err.code === 'not_found' ? 'not_found' : err.code === 'forbidden' ? 'forbidden' : 'invalid';
        throw new NotesVaultError(err.message, code);
      }
      throw err;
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
    const alreadyRoot = this.workspaces.getRoots().includes(fs.realpathSync(targetPath));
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
      await execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, 'init'], {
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
      await execFileAsync('git', [...SAFE_GIT_CONFIG_ARGS, 'clone', '--', remoteUrl, targetPath], {
        cwd: parentReal,
        env: buildChildEnv({
          cwd: parentReal,
          overrides: {
            GIT_TERMINAL_PROMPT: '0',
            GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
          },
        }),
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
    this.requireVaultDocWorkspace(id);
    const updated = this.docWorkspaces.update(
      id,
      {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.indexMode !== undefined ? { indexMode: patch.indexMode } : {}),
        ...(patch.autoApproveEdits !== undefined ? { autoApproveEdits: patch.autoApproveEdits } : {}),
        ...(patch.inboxDir !== undefined ? { inboxDir: patch.inboxDir } : {}),
      },
      log,
    );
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
    return { path: ws.path, name: ws.name };
  }

  async getVaultTree(id: string): Promise<NoteVaultTreeResponse> {
    const ws = this.requireVaultDocWorkspace(id);
    const files = this.docWorkspaces.listFiles(ws.id);
    const vault = await this.toVaultInfo(files.workspace);
    return {
      vault,
      entries: files.entries,
      hasBrief: files.hasBrief,
      progress: files.progress,
      ...(files.truncated ? { truncated: true, maxEntries: files.maxEntries } : {}),
    };
  }

  private runUnderSyncLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
    if (this.sync) {
      return this.sync.withVaultWriteLock(vaultId, fn);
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
    if (matches.length !== 1) {
      throw new DocWorkspaceNotFoundError(trimmed);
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
    return this.docWorkspaces.searchNotes({
      query: input.query,
      vaults: input.vaults,
      path: input.path,
      tag: input.tag,
      limit: input.limit,
    });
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
      sanitizeAttachmentName(opts.rawName.trim() || 'pasted-image'),
      opts.contentType,
    );
    const maxBytes = opts.maxBytes ?? LIMITS.maxAttachmentBytes;

    const { fd, absPath, relPath } = openExclusiveAttachment(
      { root: vaultReal, dir: landingDir },
      () => uniqueAttachmentName(safeName),
    );

    let totalBytes = 0;
    let closed = false;
    try {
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
}

const MIME_TO_IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
};

function ensureImageExtension(safeName: string, contentType?: string): string {
  if (path.extname(safeName)) return safeName;
  const normalizedType = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const inferred = MIME_TO_IMAGE_EXT[normalizedType] ?? (normalizedType.startsWith('image/') ? '.png' : '');
  return inferred ? `${safeName}${inferred}` : safeName;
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
  for (const seg of targetDir.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new AttachmentError('Refusing invalid attachment folder path.', 'forbidden');
    }
  }
  return targetDir;
}

function encodePosixPathSegments(posixPath: string): string {
  return posixPath
    .split('/')
    .map((seg) => (seg === '.' || seg === '..' ? seg : encodeURIComponent(seg)))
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
