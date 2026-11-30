import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DocWorkspace,
  ResolveVaultSyncConflictsRequest,
  VaultSyncConflictFileDetail,
  VaultSyncConflictFileStatus,
  VaultSyncConflictFileSummary,
  VaultSyncConflictSummary,
  VaultSyncState,
  VaultSyncStatus,
} from '@pocketagent/protocol';
import {
  readNoteVaultSync,
  updateNoteVaultSyncSettings,
  upsertNoteVaultSync,
  type Db,
  type NoteVaultSyncRow,
} from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { findWorktreeRoot, treeRootOf } from '../git/worktree-paths.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { RunQueue } from '../runs/queue.js';
import { buildChildEnv } from '../sessions/env.js';
import type { SessionManager } from '../sessions/manager.js';
import { isContained, WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import { isObsidianPath } from './obsidian-config.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_SYNC_INTERVAL_SECONDS = 300;
const DEFAULT_SWEEP_TICK_MS = 15_000;
const GIT_LOCAL_TIMEOUT_MS = 30_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_CONFLICT_FILE_BYTES = 512 * 1024;
const MAX_ERROR_LEN = 1200;

export type SyncTrigger = 'interval' | 'post_turn' | 'manual' | 'post_merge';

export type SyncAttribution =
  | {
      kind: 'coding_agent';
      agentId: string;
      agentDisplayName: string;
      sessionId: string;
    }
  | {
      kind: 'pocket_agent';
      agentName: string;
      chatId: string;
      turnId?: string;
      changedFiles?: string[];
    };

export class NotesSyncError extends Error {
  override readonly name = 'NotesSyncError';
  constructor(
    message: string,
    readonly code:
      | 'invalid'
      | 'forbidden'
      | 'not_found'
      | 'vault_busy'
      | 'no_conflict'
      | 'conflict'
      | 'git_failed',
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NotesSyncServiceOptions {
  db: Db;
  workspaces: WorkspaceRegistry;
  docWorkspaces: DocWorkspaceService;
  sessions?: SessionManager;
  plannerChats?: PlannerChatService;
  runQueue?: RunQueue;
  /** Disable background interval timer (manual/post-turn triggers still work). */
  enableInterval?: boolean;
  /** Sweep tick interval in ms (injectable in tests; default 15s). */
  sweepTickMs?: number;
  /** Optional callback to invalidate GitStatusTracker cache after sync/merge. */
  onGitChanged?: (vaultRealPath: string) => void;
  /** Extra env overrides for git subprocesses (test seam). */
  gitEnvOverrides?: Record<string, string>;
  logger?: {
    debug?: (obj: object, msg?: string) => void;
    info?: (obj: object, msg?: string) => void;
    warn: (obj: object, msg?: string) => void;
  };
}

export interface DetailedGitStatus {
  branch: string | null;
  headOid: string | null;
  hasUpstream: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirtyCount: number;
  dirtyPaths: string[];
}

/**
 * PA-190 hard invariant: no force-push, ever.
 *
 * Exported so unit tests can assert that every force flag and `+`-prefixed
 * force refspec is rejected before `git` is ever spawned.
 */
export function assertNoForcePushArgv(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (
      arg === '-f' ||
      arg === '--force' ||
      arg.startsWith('--force-with-lease') ||
      arg.startsWith('--force-if-includes') ||
      arg === '--all' ||
      arg === '--branches' ||
      arg === '--mirror'
    ) {
      throw new NotesSyncError(`Refusing forbidden git push option: "${arg}".`, 'forbidden');
    }
    // After `push` and remote name, reject any `+` force refspec (e.g. `+HEAD:main`).
    if (i >= 2 && !arg.startsWith('-') && arg.startsWith('+')) {
      throw new NotesSyncError(`Refusing force refspec in git push: "${arg}".`, 'forbidden');
    }
  }
}

/** Parse `git -c core.quotepath=false status --porcelain=2 --branch --untracked-files=normal`. */
export function parseDetailedGitStatus(output: string): DetailedGitStatus {
  let branch: string | null = null;
  let headOid: string | null = null;
  let hasUpstream = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const dirtyPaths: string[] = [];

  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      headOid = oid === '(initial)' ? null : oid;
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      branch = head === '(detached)' ? null : head;
    } else if (line.startsWith('# branch.upstream ')) {
      hasUpstream = true;
      upstream = line.slice('# branch.upstream '.length).trim() || null;
    } else if (line.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)/.exec(line);
      if (match) {
        ahead = Number(match[1] ?? 0);
        behind = Number(match[2] ?? 0);
      }
    } else if (line.startsWith('? ')) {
      dirtyPaths.push(line.slice(2));
    } else if (line.startsWith('1 ') || line.startsWith('u ')) {
      // Ordinary or unmerged entry: path is after the 8th (or 10th) space-separated field.
      const fields = line.split(' ');
      const startIdx = line.startsWith('1 ') ? 8 : 10;
      const p = fields.slice(startIdx).join(' ');
      if (p) dirtyPaths.push(p);
    } else if (line.startsWith('2 ')) {
      // Rename/copy entry: `<fields> <newPath>\t<origPath>`
      const fields = line.split(' ');
      const rest = fields.slice(9).join(' ');
      const [newPath] = rest.split('\t');
      if (newPath) dirtyPaths.push(newPath);
    }
  }

  return {
    branch,
    headOid,
    hasUpstream,
    upstream,
    ahead,
    behind,
    dirtyCount: dirtyPaths.length,
    dirtyPaths,
  };
}

function cleanGitError(err: unknown): string {
  const e = err as { stderr?: unknown; stdout?: unknown; message?: string; killed?: boolean };
  if (e?.killed) return 'git command timed out.';
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  const stdout = typeof e?.stdout === 'string' ? e.stdout.trim() : '';
  const raw = stderr || stdout || e?.message || 'git command failed.';
  // Strip ANSI escape sequences without hiding git's auth/push diagnostics.
  const stripped = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim();
  return stripped.slice(0, MAX_ERROR_LEN);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function parseConflictJson(raw: string | null): VaultSyncConflictSummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as VaultSyncConflictSummary;
  } catch {
    return null;
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures `.worktrees/` is listed in `<repo>/.git/info/exclude` so linked
 * worktrees created for vault reorganizations are never staged by `git add -A`.
 */
export async function ensureWorktreesExcluded(repoRealPath: string): Promise<void> {
  const excludePath = path.join(repoRealPath, '.git', 'info', 'exclude');
  try {
    const existing = await fsp.readFile(excludePath, 'utf8').catch(() => '');
    if (existing.split('\n').some((line) => line.trim() === '.worktrees/')) return;
    const withNewline = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
    await fsp.mkdir(path.dirname(excludePath), { recursive: true });
    await fsp.writeFile(excludePath, `${withNewline}.worktrees/\n`);
  } catch {
    // Non-fatal if `.git` is a file or read-only; git still ignores nested repos.
  }
}

/**
 * PA-190 (Notes 3): Per-vault git sync engine.
 *
 * Runs stage/commit -> fetch -> pull --rebase (or fast-forward) -> push on
 * a configurable per-vault interval, after agent turns that touched the vault,
 * and on manual "Sync now". Never runs mid-turn (derived occupancy mirroring
 * `RunQueue`), never auto-resolves conflicts, never force-pushes, and never
 * pushes opt-in `.worktrees/*` branches.
 */
export class NotesSyncService {
  private readonly db: Db;
  private readonly workspaces: WorkspaceRegistry;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly sessions?: SessionManager;
  private readonly plannerChats?: PlannerChatService;
  private readonly runQueue?: RunQueue;
  private readonly enableInterval: boolean;
  private readonly sweepTickMs: number;
  private readonly onGitChanged?: (vaultRealPath: string) => void;
  private readonly gitEnvOverrides?: Record<string, string>;
  private readonly logger?: NotesSyncServiceOptions['logger'];

  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribes: Array<() => void> = [];
  private stopped = false;

  /** Active single-flight sync/merge promise per vault id. */
  private readonly activeOps = new Map<string, Promise<VaultSyncStatus>>();
  /** Coalesced follow-up trigger arriving while an op is already running. */
  private readonly queuedFollowUp = new Map<
    string,
    { trigger: SyncTrigger; attribution?: SyncAttribution }
  >();
  /** Syncs deferred because an agent or Pocket Agent chat was mid-turn in the vault tree. */
  private readonly deferredUntilIdle = new Map<
    string,
    { trigger: SyncTrigger; attribution?: SyncAttribution }
  >();
  /** In-memory `syncing` flag so concurrent readers immediately see active sync state. */
  private readonly syncingVaults = new Set<string>();

  constructor(opts: NotesSyncServiceOptions) {
    this.db = opts.db;
    this.workspaces = opts.workspaces;
    this.docWorkspaces = opts.docWorkspaces;
    this.sessions = opts.sessions;
    this.plannerChats = opts.plannerChats;
    this.runQueue = opts.runQueue;
    this.enableInterval = opts.enableInterval ?? true;
    this.sweepTickMs = opts.sweepTickMs ?? DEFAULT_SWEEP_TICK_MS;
    this.onGitChanged = opts.onGitChanged;
    this.gitEnvOverrides = opts.gitEnvOverrides;
    this.logger = opts.logger;
  }

  /** Attach live turn-completion / idle hooks and start the interval sweep timer. */
  init(): void {
    this.stopped = false;
    if (this.sessions) {
      this.unsubscribes.push(
        this.sessions.onSessionTurnComplete((sessionId) => {
          void this.handleCodingSessionTurnComplete(sessionId);
        }),
      );
      this.unsubscribes.push(
        this.sessions.onTreeIdle((treeRoot) => {
          void this.handleTreeIdle(treeRoot);
        }),
      );
    }

    if (this.plannerChats) {
      this.unsubscribes.push(
        this.plannerChats.observeAll((chatId, event) => {
          if (event.kind !== 'turn_complete') return;
          const changedPaths: string[] = [];
          for (const entry of event.changedFiles ?? []) {
            if (entry.relPath) changedPaths.push(entry.relPath);
            if (entry.fromRelPath) changedPaths.push(entry.fromRelPath);
          }
          void this.handlePlannerTurnComplete(chatId, event.turnId, changedPaths);
        }),
      );
      this.unsubscribes.push(
        this.plannerChats.onAnyChatIdle((_chatId, docWorkspaceId) => {
          if (docWorkspaceId) {
            void this.flushDeferredForVault(docWorkspaceId);
          }
        }),
      );
    }

    if (this.enableInterval && this.sweepTickMs > 0) {
      this.timer = setInterval(() => {
        void this.sweepDueVaults();
      }, this.sweepTickMs);
      this.timer.unref?.();
    }
  }

  /** Stop the interval sweep timer and detach all turn/idle listeners. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const unsub of this.unsubscribes) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.unsubscribes = [];
    this.queuedFollowUp.clear();
    this.deferredUntilIdle.clear();
  }

  /** Run argv-only `git` inside a validated directory with `buildChildEnv`. */
  async runGit(
    cwd: string,
    argv: readonly string[],
    opts: { timeoutMs?: number; envOverrides?: Record<string, string> } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const env = buildChildEnv({
      cwd,
      overrides: {
        GIT_TERMINAL_PROMPT: '0',
        ...(this.gitEnvOverrides ?? {}),
        ...(opts.envOverrides ?? {}),
      },
    });
    const fullArgv = ['-c', 'core.quotepath=false', ...argv];
    const { stdout, stderr } = await execFileAsync('git', fullArgv, {
      cwd,
      env,
      timeout: opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: 'utf8',
    });
    return { stdout, stderr };
  }

  /** Run argv-only `git` returning raw Buffer stdout (for binary-safe `git show`). */
  async runGitBuffer(
    cwd: string,
    argv: readonly string[],
    opts: { timeoutMs?: number } = {},
  ): Promise<Buffer> {
    const env = buildChildEnv({
      cwd,
      overrides: {
        GIT_TERMINAL_PROMPT: '0',
        ...(this.gitEnvOverrides ?? {}),
      },
    });
    const fullArgv = ['-c', 'core.quotepath=false', ...argv];
    const { stdout } = await execFileAsync('git', fullArgv, {
      cwd,
      env,
      timeout: opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      encoding: 'buffer',
    });
    return stdout;
  }

  /** Run `git push` through the no-force-push guard. */
  async runSafeGitPush(cwd: string, argv: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    assertNoForcePushArgv(argv);
    return this.runGit(cwd, argv, { timeoutMs: GIT_NETWORK_TIMEOUT_MS });
  }

  private requireVault(vaultId: string): DocWorkspace {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return ws;
  }

  /**
   * Realpath and re-verify containment against `WorkspaceRegistry` before any
   * git command executes, and confirm the main vault is not inside `.worktrees/`.
   */
  async resolveValidatedVaultDir(ws: DocWorkspace): Promise<string> {
    let realPath: string;
    try {
      realPath = await this.workspaces.resolveWorkspacePath(ws.path);
    } catch (err) {
      if (err instanceof WorkspaceError) {
        throw new NotesSyncError(
          err.message,
          err.code === 'not_found' ? 'not_found' : err.code === 'forbidden' ? 'forbidden' : 'invalid',
        );
      }
      throw err;
    }
    if (findWorktreeRoot(realPath) !== null) {
      throw new NotesSyncError(
        'Refusing to run vault sync inside a linked .worktrees/ directory.',
        'forbidden',
      );
    }
    return realPath;
  }

  /**
   * Derived live occupancy check (mirrors `RunQueue`):
   * returns true when a coding session is mid-turn in the main vault tree OR
   * a Pocket Agent chat attached to this vault is mid-turn / awaiting approval.
   *
   * Because `treeRootOf` distinguishes `<vault>` from `<vault>/.worktrees/<x>`,
   * an agent working inside a worktree does NOT mark the main vault busy.
   */
  isVaultOccupied(vaultId: string, vaultRealPath: string): boolean {
    const vaultTree = treeRootOf(vaultRealPath);
    if (this.sessions) {
      for (const busy of this.sessions.busyTreeRoots()) {
        if (treeRootOf(busy) === vaultTree) return true;
      }
    }
    if (this.plannerChats) {
      if (this.plannerChats.busyDocWorkspaceIds().has(vaultId)) return true;
    }
    if (this.runQueue) {
      const holder = this.runQueue.holderOf(vaultTree);
      if (holder !== null && !holder.startsWith(`notes-sync:${vaultId}:`)) {
        return true;
      }
    }
    return false;
  }

  /** Read cached/persisted sync status (optionally refreshing local ahead/behind/dirty). */
  async getSyncStatus(vaultId: string, refreshLocal = false): Promise<VaultSyncStatus> {
    const ws = this.requireVault(vaultId);
    let row = readNoteVaultSync(this.db, vaultId);

    if (refreshLocal && !this.syncingVaults.has(vaultId)) {
      try {
        const realPath = await this.resolveValidatedVaultDir(ws);
        if (await pathExists(path.join(realPath, '.git'))) {
          const { status, remoteName, upstreamRef, hasRemote } = await this.inspectLocalGit(realPath);
          const paused = (row?.paused ?? 0) === 1;
          const existingConflict = parseConflictJson(row?.conflict_json ?? null);
          let state: VaultSyncState;
          if (existingConflict) {
            state = 'conflict';
          } else if (!hasRemote) {
            state = 'no_remote';
          } else if (paused) {
            state = 'paused';
          } else if (row?.last_error) {
            state = 'error';
          } else {
            state = 'idle';
          }
          const updated: NoteVaultSyncRow = {
            vault_id: vaultId,
            paused: paused ? 1 : 0,
            interval_seconds: row?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS,
            state,
            last_sync_at: row?.last_sync_at ?? null,
            last_attempt_at: row?.last_attempt_at ?? null,
            last_error: hasRemote ? (row?.last_error ?? null) : null,
            ahead: status.ahead,
            behind: status.behind,
            dirty_count: status.dirtyCount,
            remote_name: remoteName,
            upstream_ref: upstreamRef,
            conflict_json: row?.conflict_json ?? null,
            updated_at: Date.now(),
          };
          upsertNoteVaultSync(this.db, updated);
          row = updated;
        }
      } catch {
        // Keep last persisted row if directory is temporarily inaccessible.
      }
    }

    return this.rowToStatus(vaultId, row);
  }

  /** Synchronous snapshot for vault list responses without spawning git. */
  getSyncStatusSnapshot(vaultId: string): VaultSyncStatus {
    const row = readNoteVaultSync(this.db, vaultId);
    return this.rowToStatus(vaultId, row);
  }

  /** Update per-vault `paused` and/or `intervalSeconds` settings. */
  async updateSettings(
    vaultId: string,
    patch: { paused?: boolean; intervalSeconds?: number },
  ): Promise<VaultSyncStatus> {
    this.requireVault(vaultId);
    const row = updateNoteVaultSyncSettings(this.db, vaultId, patch);
    const status = this.rowToStatus(vaultId, row);
    this.emitSyncStatus(vaultId, status);
    return status;
  }

  /**
   * Run an exclusive git operation on the main vault (shared by sync and
   * worktree merge so they never overlap each other or a live agent turn).
   */
  async runExclusiveOnMainVault<T>(
    vaultId: string,
    fn: (vaultRealPath: string, ws: DocWorkspace) => Promise<T>,
  ): Promise<T> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.resolveValidatedVaultDir(ws);
    if (this.activeOps.has(vaultId)) {
      throw new NotesSyncError('A vault sync operation is already in progress.', 'vault_busy');
    }
    if (this.isVaultOccupied(vaultId, vaultRealPath)) {
      throw new NotesSyncError(
        'Cannot run git operation while an agent or Pocket Agent turn is in progress in this vault.',
        'vault_busy',
      );
    }
    const treeKey = treeRootOf(vaultRealPath);
    const claimId = `notes-sync:${vaultId}:${crypto.randomBytes(4).toString('hex')}`;
    if (this.runQueue) {
      const outcome = this.runQueue.tryAcquire(treeKey, claimId);
      if (!outcome.granted) {
        throw new NotesSyncError(
          'Vault working tree is currently occupied by another agent run.',
          'vault_busy',
        );
      }
    }
    try {
      return await fn(vaultRealPath, ws);
    } finally {
      this.runQueue?.release(treeKey, claimId);
    }
  }

  /** Trigger a sync for one vault (interval, post-turn, manual, or post-merge). */
  async syncVault(
    vaultId: string,
    trigger: SyncTrigger,
    attribution?: SyncAttribution,
  ): Promise<VaultSyncStatus> {
    const ws = this.requireVault(vaultId);
    const existing = this.activeOps.get(vaultId);
    if (existing) {
      // Coalesce concurrent triggers: queue at most one follow-up pass.
      const prev = this.queuedFollowUp.get(vaultId);
      this.queuedFollowUp.set(vaultId, {
        trigger: trigger === 'manual' ? 'manual' : (prev?.trigger ?? trigger),
        attribution: attribution ?? prev?.attribution,
      });
      return existing;
    }

    const op = this.executeSync(ws, trigger, attribution).finally(() => {
      this.activeOps.delete(vaultId);
      this.syncingVaults.delete(vaultId);
      const followUp = this.queuedFollowUp.get(vaultId);
      if (followUp && !this.stopped) {
        this.queuedFollowUp.delete(vaultId);
        void this.syncVault(vaultId, followUp.trigger, followUp.attribution);
      }
    });
    this.activeOps.set(vaultId, op);
    return op;
  }

  /** Sweep every registered Notes vault and sync any whose interval is due. */
  async sweepDueVaults(now = Date.now()): Promise<void> {
    if (this.stopped) return;
    const vaults = this.docWorkspaces.list('notes');
    for (const ws of vaults) {
      if (this.stopped) return;
      if (this.activeOps.has(ws.id) || this.deferredUntilIdle.has(ws.id)) continue;
      const row = readNoteVaultSync(this.db, ws.id);
      const paused = (row?.paused ?? 0) === 1;
      const intervalSeconds = row?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS;
      if (paused || intervalSeconds <= 0) continue;
      if (row?.state === 'conflict' || row?.state === 'no_remote') continue;
      const lastAttempt = row?.last_attempt_at ?? ws.createdAt;
      if (now - lastAttempt < intervalSeconds * 1000) continue;
      try {
        await this.syncVault(ws.id, 'interval');
      } catch (err) {
        this.logger?.debug?.({ err, vaultId: ws.id }, 'interval vault sync failed');
      }
    }
  }

  /** Inspect persisted conflict details with both local & remote file contents. */
  async getConflicts(vaultId: string): Promise<{
    vaultId: string;
    conflict: VaultSyncConflictSummary | null;
    files: VaultSyncConflictFileDetail[];
  }> {
    const ws = this.requireVault(vaultId);
    const row = readNoteVaultSync(this.db, vaultId);
    const conflict = parseConflictJson(row?.conflict_json ?? null);
    if (!conflict) {
      return { vaultId, conflict: null, files: [] };
    }
    const vaultRealPath = await this.resolveValidatedVaultDir(ws);
    const files: VaultSyncConflictFileDetail[] = [];

    for (const file of conflict.files) {
      const localBuf = await this.readGitBlob(vaultRealPath, conflict.localHeadSha, file.path);
      const remoteBuf = await this.readGitBlob(vaultRealPath, conflict.remoteSha, file.path);
      const baseBuf = conflict.baseSha
        ? await this.readGitBlob(vaultRealPath, conflict.baseSha, file.path)
        : null;
      const diskBuf = await this.readDiskBlob(vaultRealPath, file.path);

      const binary =
        file.isBinary ||
        (localBuf !== null && isBinaryBuffer(localBuf)) ||
        (remoteBuf !== null && isBinaryBuffer(remoteBuf)) ||
        (diskBuf !== null && isBinaryBuffer(diskBuf));

      const decode = (buf: Buffer | null): { text: string | null; truncated: boolean } => {
        if (buf === null || binary) return { text: null, truncated: false };
        if (buf.length > MAX_CONFLICT_FILE_BYTES) {
          return {
            text: buf.subarray(0, MAX_CONFLICT_FILE_BYTES).toString('utf8'),
            truncated: true,
          };
        }
        return { text: buf.toString('utf8'), truncated: false };
      };

      const localDec = decode(localBuf);
      const remoteDec = decode(remoteBuf);
      const baseDec = decode(baseBuf);
      const diskDec = decode(diskBuf);
      const truncated = localDec.truncated || remoteDec.truncated || baseDec.truncated || diskDec.truncated;

      files.push({
        ...file,
        isBinary: binary,
        localContent: localDec.text,
        remoteContent: remoteDec.text,
        baseContent: baseDec.text,
        diskContent: diskDec.text,
        ...(truncated ? { truncated: true } : {}),
      });
    }

    return { vaultId, conflict, files };
  }

  /**
   * Resolve an active sync conflict with explicit per-file choices (nothing
   * auto-resolves). Produces a clean 2-parent merge commit combining `HEAD`
   * and `remoteSha` so neither history is lost and the subsequent push is a
   * fast-forward (never force-push).
   */
  async resolveConflicts(
    vaultId: string,
    request: ResolveVaultSyncConflictsRequest,
  ): Promise<VaultSyncStatus> {
    this.requireVault(vaultId);
    const row = readNoteVaultSync(this.db, vaultId);
    const conflict = parseConflictJson(row?.conflict_json ?? null);
    if (!conflict) {
      throw new NotesSyncError('This vault does not have an active sync conflict.', 'no_conflict');
    }

    const byPath = new Map(request.resolutions.map((r) => [r.path, r]));
    for (const file of conflict.files) {
      const choice = byPath.get(file.path);
      if (!choice) {
        throw new NotesSyncError(
          `Missing explicit resolution for conflicted file "${file.path}".`,
          'invalid',
        );
      }
      if (choice.choice === 'custom' && choice.content === undefined) {
        throw new NotesSyncError(
          `Custom resolution for "${file.path}" requires content.`,
          'invalid',
        );
      }
      if (isObsidianPath(file.path) && (choice.choice === 'custom' || choice.choice === 'delete')) {
        throw new NotesSyncError(
          'Refusing direct write/delete under .obsidian/; choose keep local or keep remote instead.',
          'forbidden',
        );
      }
    }

    const resumeSync = request.resumeSync !== false;

    const resolvedStatus = await this.runExclusiveOnMainVault(vaultId, async (vaultRealPath) => {
      // 1. Snapshot resolved bytes (and current disk bytes for rollback) before touching git.
      const resolvedPayloads = new Map<string, Buffer | null>();
      const diskBackups = new Map<string, Buffer | null>();
      const conflictedSet = new Set(conflict.files.map((f) => f.path));

      for (const file of conflict.files) {
        const res = byPath.get(file.path)!;
        diskBackups.set(file.path, await this.readDiskBlob(vaultRealPath, file.path));
        if (res.choice === 'local') {
          resolvedPayloads.set(file.path, await this.readGitBlob(vaultRealPath, conflict.localHeadSha, file.path));
        } else if (res.choice === 'remote') {
          resolvedPayloads.set(file.path, await this.readGitBlob(vaultRealPath, conflict.remoteSha, file.path));
        } else if (res.choice === 'disk') {
          resolvedPayloads.set(file.path, await this.readDiskBlob(vaultRealPath, file.path));
        } else if (res.choice === 'custom') {
          resolvedPayloads.set(file.path, Buffer.from(res.content ?? '', 'utf8'));
        } else {
          resolvedPayloads.set(file.path, null);
        }
      }

      // 2. Commit any unrelated dirty files outside conflicted paths, then restore
      // conflicted paths to HEAD so `git merge --no-commit --no-ff` can start cleanly.
      await ensureWorktreesExcluded(vaultRealPath);
      const { status: preStatus } = await this.inspectLocalGit(vaultRealPath);
      const unrelatedDirty = preStatus.dirtyPaths.filter((p) => !conflictedSet.has(p));
      if (unrelatedDirty.length > 0) {
        await this.runGit(vaultRealPath, ['add', '--', ...unrelatedDirty]);
        await this.commitChanges(vaultRealPath, 'Vault sync: save edits before conflict resolution');
      }

      for (const filePath of conflictedSet) {
        const localBlob = await this.readGitBlob(vaultRealPath, conflict.localHeadSha, filePath);
        const abs = this.assertContainedRelPath(vaultRealPath, filePath);
        if (localBlob === null) {
          await fsp.rm(abs, { force: true }).catch(() => undefined);
        } else {
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, localBlob);
        }
      }

      // 3. Start 2-parent merge against `conflict.remoteSha` without auto-committing.
      let mergeStarted = false;
      try {
        try {
          await this.runGit(vaultRealPath, ['merge', '--no-commit', '--no-ff', conflict.remoteSha]);
          mergeStarted = true;
        } catch {
          // Expected when files conflict — verify MERGE_HEAD exists.
          mergeStarted = await pathExists(path.join(vaultRealPath, '.git', 'MERGE_HEAD'));
          if (!mergeStarted) {
            throw new NotesSyncError(
              'Could not start conflict resolution merge against remote commit.',
              'git_failed',
            );
          }
        }

        // 4. Write each resolved payload to disk and stage it (or git rm for deletion).
        for (const [relPath, payload] of resolvedPayloads) {
          const abs = this.assertContainedRelPath(vaultRealPath, relPath);
          if (payload === null) {
            await fsp.rm(abs, { force: true }).catch(() => undefined);
            await this.runGit(vaultRealPath, ['rm', '-f', '--ignore-unmatch', '--', relPath]);
          } else {
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            await fsp.writeFile(abs, payload);
            await this.runGit(vaultRealPath, ['add', '--', relPath]);
          }
        }

        // 5. Verify zero unmerged paths remain.
        const remaining = await this.listUnmergedPaths(vaultRealPath);
        if (remaining.length > 0) {
          throw new NotesSyncError(
            `Additional unresolved conflict files remain: ${remaining.join(', ')}.`,
            'conflict',
            { files: remaining },
          );
        }

        // 6. Complete the 2-parent merge commit using human git identity.
        await this.commitChanges(
          vaultRealPath,
          `Resolve sync conflict (${conflict.files.length} ${conflict.files.length === 1 ? 'file' : 'files'})`,
        );
      } catch (err) {
        if (mergeStarted || (await pathExists(path.join(vaultRealPath, '.git', 'MERGE_HEAD')))) {
          await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
        }
        // Restore prior disk state so nothing the human or agent edited is lost.
        for (const [relPath, backup] of diskBackups) {
          const abs = this.assertContainedRelPath(vaultRealPath, relPath);
          if (backup === null) {
            await fsp.rm(abs, { force: true }).catch(() => undefined);
          } else {
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            await fsp.writeFile(abs, backup);
          }
        }
        throw err;
      }

      // 7. Clear persisted conflict state and reindex vault.
      const { status: postStatus, remoteName, upstreamRef, hasRemote } =
        await this.inspectLocalGit(vaultRealPath);
      const nextPaused = !resumeSync;
      const nextState: VaultSyncState = !hasRemote ? 'no_remote' : nextPaused ? 'paused' : 'idle';
      const nextRow: NoteVaultSyncRow = {
        vault_id: vaultId,
        paused: nextPaused ? 1 : 0,
        interval_seconds: row?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS,
        state: nextState,
        last_sync_at: row?.last_sync_at ?? null,
        last_attempt_at: Date.now(),
        last_error: null,
        ahead: postStatus.ahead,
        behind: postStatus.behind,
        dirty_count: postStatus.dirtyCount,
        remote_name: remoteName,
        upstream_ref: upstreamRef,
        conflict_json: null,
        updated_at: Date.now(),
      };
      upsertNoteVaultSync(this.db, nextRow);
      this.onGitChanged?.(vaultRealPath);
      const status = this.rowToStatus(vaultId, nextRow);
      this.emitSyncStatus(vaultId, status);

      // Reindex resolved notes and emit SSE updates to open tabs.
      await this.docWorkspaces.rescanAndRetryWatcher(vaultId).catch(() => undefined);
      return status;
    });

    if (resumeSync && resolvedStatus.hasRemote) {
      return this.syncVault(vaultId, 'manual');
    }
    return resolvedStatus;
  }

  /**
   * PA-193 (Notes 6): Stages ONLY `relPaths` (leaving unrelated dirty files
   * untouched) and creates one local git commit with the configured git
   * identity. Returns the created commit SHA, or `null` when the vault is not
   * a git repository, has an active conflict, is busy mid-turn, or has nothing
   * staged for `relPaths`.
   */
  async commitScopedPaths(
    vaultId: string,
    relPaths: readonly string[],
    message: string,
  ): Promise<string | null> {
    const filtered = [...new Set(relPaths.map((p) => p.replace(/\\/g, '/').replace(/^\/+/, '')).filter((p) => p && !isObsidianPath(p)))];
    if (filtered.length === 0) return null;

    const existingRow = readNoteVaultSync(this.db, vaultId);
    if (parseConflictJson(existingRow?.conflict_json ?? null)) {
      return null;
    }

    try {
      return await this.runExclusiveOnMainVault(vaultId, async (vaultRealPath) => {
        if (!(await pathExists(path.join(vaultRealPath, '.git')))) {
          return null;
        }
        await ensureWorktreesExcluded(vaultRealPath);

        // Determine which paths exist in the git index so untracked-then-moved
        // source paths do not cause `git add -- <missing>` to fail.
        const trackedSet = new Set<string>();
        try {
          const { stdout } = await this.runGit(vaultRealPath, ['ls-files', '-z']);
          for (const entry of stdout.split('\0')) {
            if (entry) trackedSet.add(entry);
          }
        } catch {
          // Unborn repo or empty index: no tracked paths yet.
        }

        const stageList: string[] = [];
        for (const rel of filtered) {
          const abs = this.assertContainedRelPath(vaultRealPath, rel);
          if ((await pathExists(abs)) || trackedSet.has(rel)) {
            stageList.push(rel);
          }
        }
        if (stageList.length === 0) return null;

        await this.runGit(vaultRealPath, ['add', '-A', '--', ...stageList]);
        if (!(await this.hasStagedChanges(vaultRealPath))) {
          return null;
        }

        await this.commitChanges(vaultRealPath, message);
        const { stdout: shaOut } = await this.runGit(vaultRealPath, ['rev-parse', 'HEAD']);
        const commitSha = shaOut.trim() || null;

        this.onGitChanged?.(vaultRealPath);
        await this.getSyncStatus(vaultId, true).catch(() => undefined);
        return commitSha;
      });
    } catch (err) {
      if (err instanceof NotesSyncError && err.code === 'vault_busy') {
        this.logger?.warn({ vaultId, err: err.message }, 'skipped scoped rename git commit while vault busy');
        return null;
      }
      this.logger?.warn(
        { vaultId, err: cleanGitError(err) },
        'scoped git commit for vault change failed; changes remain versioned on disk',
      );
      return null;
    }
  }

  private async executeSync(
    ws: DocWorkspace,
    trigger: SyncTrigger,
    attribution?: SyncAttribution,
  ): Promise<VaultSyncStatus> {
    const vaultId = ws.id;
    const now = Date.now();
    const existingRow = readNoteVaultSync(this.db, vaultId);
    const paused = (existingRow?.paused ?? 0) === 1;
    const intervalSeconds = existingRow?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS;

    // Automatic syncs respect the Pause toggle.
    if (paused && (trigger === 'interval' || trigger === 'post_turn')) {
      return this.rowToStatus(vaultId, existingRow);
    }

    const vaultRealPath = await this.resolveValidatedVaultDir(ws);
    if (!(await pathExists(path.join(vaultRealPath, '.git')))) {
      return this.persistAndEmit(vaultId, {
        vault_id: vaultId,
        paused: paused ? 1 : 0,
        interval_seconds: intervalSeconds,
        state: 'no_remote',
        last_sync_at: existingRow?.last_sync_at ?? null,
        last_attempt_at: now,
        last_error: null,
        ahead: 0,
        behind: 0,
        dirty_count: 0,
        remote_name: null,
        upstream_ref: null,
        conflict_json: null,
        updated_at: now,
      });
    }

    // If paused on a conflict, never auto-resolve. Only clear if resolved externally.
    const existingConflict = parseConflictJson(existingRow?.conflict_json ?? null);
    if (existingConflict) {
      if (trigger === 'interval' || trigger === 'post_turn') {
        return this.rowToStatus(vaultId, existingRow);
      }
      const externallyResolved = await this.isConflictResolvedExternally(
        vaultRealPath,
        existingConflict.remoteSha,
      );
      if (!externallyResolved) {
        return this.rowToStatus(vaultId, existingRow);
      }
    }

    // Never during a turn: check derived occupancy synchronously before acquiring RunQueue.
    if (this.isVaultOccupied(vaultId, vaultRealPath)) {
      const prev = this.deferredUntilIdle.get(vaultId);
      this.deferredUntilIdle.set(vaultId, {
        trigger: trigger === 'manual' ? 'manual' : (prev?.trigger ?? trigger),
        attribution: attribution ?? prev?.attribution,
      });
      const waitingStatus = this.rowToStatus(vaultId, existingRow);
      this.emitSyncStatus(vaultId, waitingStatus);
      return waitingStatus;
    }

    const treeKey = treeRootOf(vaultRealPath);
    const claimId = `notes-sync:${vaultId}:${crypto.randomBytes(4).toString('hex')}`;
    if (this.runQueue) {
      const grant = this.runQueue.tryAcquire(treeKey, claimId);
      if (!grant.granted) {
        this.deferredUntilIdle.set(vaultId, { trigger, attribution });
        const waitingStatus = this.rowToStatus(vaultId, existingRow);
        this.emitSyncStatus(vaultId, waitingStatus);
        return waitingStatus;
      }
    }

    this.deferredUntilIdle.delete(vaultId);
    this.syncingVaults.add(vaultId);

    try {
      // Emit transient `syncing` status to connected clients.
      const syncingRow: NoteVaultSyncRow = {
        vault_id: vaultId,
        paused: paused ? 1 : 0,
        interval_seconds: intervalSeconds,
        state: 'syncing',
        last_sync_at: existingRow?.last_sync_at ?? null,
        last_attempt_at: now,
        last_error: existingRow?.last_error ?? null,
        ahead: existingRow?.ahead ?? 0,
        behind: existingRow?.behind ?? 0,
        dirty_count: existingRow?.dirty_count ?? 0,
        remote_name: existingRow?.remote_name ?? null,
        upstream_ref: existingRow?.upstream_ref ?? null,
        conflict_json: null,
        updated_at: now,
      };
      this.emitSyncStatus(vaultId, this.rowToStatus(vaultId, syncingRow));

      // Step 1: Ensure `.worktrees/` is excluded, then stage & commit any local changes.
      await ensureWorktreesExcluded(vaultRealPath);
      let gitInfo = await this.inspectLocalGit(vaultRealPath);

      if (gitInfo.status.dirtyCount > 0) {
        try {
          await this.stageAndCommitDirty(vaultRealPath, gitInfo.status, trigger, attribution);
        } catch (err) {
          const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
          return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
        }
        gitInfo = await this.inspectLocalGit(vaultRealPath);
      }

      // Step 2: Check remote availability.
      if (!gitInfo.hasRemote || !gitInfo.remoteName) {
        this.onGitChanged?.(vaultRealPath);
        return this.persistAndEmit(vaultId, {
          vault_id: vaultId,
          paused: paused ? 1 : 0,
          interval_seconds: intervalSeconds,
          state: 'no_remote',
          last_sync_at: existingRow?.last_sync_at ?? null,
          last_attempt_at: Date.now(),
          last_error: null,
          ahead: gitInfo.status.ahead,
          behind: gitInfo.status.behind,
          dirty_count: gitInfo.status.dirtyCount,
          remote_name: null,
          upstream_ref: null,
          conflict_json: null,
          updated_at: Date.now(),
        });
      }

      const remoteName = gitInfo.remoteName;
      const headBeforePull = gitInfo.status.headOid;

      // Step 3: Fetch remote.
      try {
        await this.runGit(vaultRealPath, ['fetch', remoteName], {
          timeoutMs: GIT_NETWORK_TIMEOUT_MS,
        });
      } catch (err) {
        const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
        return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
      }

      gitInfo = await this.inspectLocalGit(vaultRealPath);
      const upstreamRef =
        gitInfo.upstreamRef ??
        (gitInfo.status.branch &&
        (await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${gitInfo.status.branch}`))
          ? `${remoteName}/${gitInfo.status.branch}`
          : null);

      // Step 4: Pull --rebase (or fast-forward when ahead === 0).
      if (upstreamRef) {
        const { ahead, behind } = await this.computeAheadBehind(
          vaultRealPath,
          gitInfo.status.headOid,
          upstreamRef,
        );

        if (behind > 0) {
          if (ahead === 0 && gitInfo.status.headOid !== null) {
            try {
              await this.runGit(vaultRealPath, ['merge', '--ff-only', upstreamRef]);
            } catch (err) {
              const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
              return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
            }
          } else if (gitInfo.status.headOid === null) {
            // Unborn local branch with existing remote branch: fast-forward checkout.
            try {
              await this.runGit(vaultRealPath, ['merge', '--ff-only', upstreamRef]);
            } catch (err) {
              const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
              return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
            }
          } else {
            // Diverged: run `git rebase <upstreamRef>`; on conflict, capture both sides and abort.
            const localHeadSha = gitInfo.status.headOid;
            const remoteSha = await this.revParse(vaultRealPath, upstreamRef);
            const baseSha = remoteSha
              ? await this.mergeBase(vaultRealPath, localHeadSha, remoteSha)
              : null;

            try {
              await this.runGit(vaultRealPath, ['rebase', upstreamRef]);
            } catch (err) {
              const inRebase =
                (await pathExists(path.join(vaultRealPath, '.git', 'rebase-merge'))) ||
                (await pathExists(path.join(vaultRealPath, '.git', 'rebase-apply')));
              const unmerged = inRebase ? await this.listUnmergedPaths(vaultRealPath) : [];

              if (inRebase && unmerged.length > 0 && remoteSha) {
                // Also inspect multi-commit overlap via `git merge-tree` when available.
                const extraPaths = await this.detectMergeTreeConflicts(
                  vaultRealPath,
                  localHeadSha,
                  remoteSha,
                );
                const allPaths = [...new Set([...unmerged, ...extraPaths])].sort();
                const conflictFiles = await this.classifyConflictFiles(
                  vaultRealPath,
                  allPaths,
                  localHeadSha,
                  remoteSha,
                  baseSha,
                );

                // Abort rebase immediately so working tree stays clean at `localHeadSha`.
                await this.runGit(vaultRealPath, ['rebase', '--abort']).catch(() => undefined);

                const conflictSummary: VaultSyncConflictSummary = {
                  detectedAt: Date.now(),
                  branch: gitInfo.status.branch ?? 'HEAD',
                  upstream: upstreamRef,
                  localHeadSha,
                  remoteSha,
                  baseSha,
                  files: conflictFiles,
                };
                const afterAbort = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
                const ab = await this.computeAheadBehind(
                  vaultRealPath,
                  afterAbort.status.headOid,
                  upstreamRef,
                );
                this.onGitChanged?.(vaultRealPath);
                return this.persistAndEmit(vaultId, {
                  vault_id: vaultId,
                  paused: 1,
                  interval_seconds: intervalSeconds,
                  state: 'conflict',
                  last_sync_at: existingRow?.last_sync_at ?? null,
                  last_attempt_at: Date.now(),
                  last_error: `Sync conflict in ${conflictFiles.length} ${conflictFiles.length === 1 ? 'file' : 'files'}; rebase aborted and sync paused.`,
                  ahead: ab.ahead,
                  behind: ab.behind,
                  dirty_count: afterAbort.status.dirtyCount,
                  remote_name: remoteName,
                  upstream_ref: upstreamRef,
                  conflict_json: JSON.stringify(conflictSummary),
                  updated_at: Date.now(),
                });
              }

              // Non-conflict rebase error: abort if rebase state exists and report git's error.
              if (inRebase) {
                await this.runGit(vaultRealPath, ['rebase', '--abort']).catch(() => undefined);
              }
              const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
              return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
            }
          }
        }
      }

      gitInfo = await this.inspectLocalGit(vaultRealPath);
      const headAfterPull = gitInfo.status.headOid;
      if (headAfterPull && headAfterPull !== headBeforePull) {
        // Pulled remote commits: reindex immediately so FTS5 and browser live-reload fire promptly.
        await this.docWorkspaces.rescanAndRetryWatcher(vaultId).catch(() => undefined);
      }

      // Step 5: Push main branch (never force-push, never push worktree branches).
      if (gitInfo.status.headOid !== null) {
        const effectiveUpstream =
          gitInfo.upstreamRef ??
          (gitInfo.status.branch &&
          (await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${gitInfo.status.branch}`))
            ? `${remoteName}/${gitInfo.status.branch}`
            : null);

        const needsUpstream = !gitInfo.status.hasUpstream;
        const ab = effectiveUpstream
          ? await this.computeAheadBehind(vaultRealPath, gitInfo.status.headOid, effectiveUpstream)
          : { ahead: 1, behind: 0 };

        if (ab.ahead > 0 || needsUpstream) {
          const pushArgv = needsUpstream
            ? ['push', '-u', remoteName, 'HEAD']
            : ['push', remoteName, 'HEAD'];
          try {
            await this.runSafeGitPush(vaultRealPath, pushArgv);
          } catch (err) {
            const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
            return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
          }
        }
      }

      // Step 6: Refresh final counts and persist success.
      const finalInfo = await this.inspectLocalGit(vaultRealPath);
      this.onGitChanged?.(vaultRealPath);
      const finishedAt = Date.now();
      return this.persistAndEmit(vaultId, {
        vault_id: vaultId,
        paused: paused ? 1 : 0,
        interval_seconds: intervalSeconds,
        state: paused ? 'paused' : 'idle',
        last_sync_at: finishedAt,
        last_attempt_at: finishedAt,
        last_error: null,
        ahead: finalInfo.status.ahead,
        behind: finalInfo.status.behind,
        dirty_count: finalInfo.status.dirtyCount,
        remote_name: finalInfo.remoteName,
        upstream_ref: finalInfo.upstreamRef,
        conflict_json: null,
        updated_at: finishedAt,
      });
    } finally {
      this.syncingVaults.delete(vaultId);
      this.runQueue?.release(treeKey, claimId);
    }
  }

  private async stageAndCommitDirty(
    vaultRealPath: string,
    status: DetailedGitStatus,
    trigger: SyncTrigger,
    attribution?: SyncAttribution,
  ): Promise<void> {
    if (attribution?.kind === 'pocket_agent') {
      const authorName = `Pocket Agent (${attribution.agentName})`;
      const authorEmail = await this.resolveAgentEmail(vaultRealPath);
      const msg = `Notes update by Pocket Agent (${attribution.agentName}) (chat ${attribution.chatId})`;

      if (attribution.changedFiles && attribution.changedFiles.length > 0) {
        const turnPaths = attribution.changedFiles.filter((p) => !isObsidianPath(p));
        if (turnPaths.length > 0) {
          await this.runGit(vaultRealPath, ['add', '-A', '--', ...turnPaths]);
          if (await this.hasStagedChanges(vaultRealPath)) {
            await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
          }
        }
        // Any remaining dirty changes outside the Pocket Agent's turn belong to the human.
        const remaining = await this.inspectLocalGit(vaultRealPath);
        if (remaining.status.dirtyCount > 0) {
          await this.runGit(vaultRealPath, ['add', '-A']);
          if (await this.hasStagedChanges(vaultRealPath)) {
            await this.commitChanges(
              vaultRealPath,
              `Vault sync (${trigger}): ${remaining.status.dirtyCount} ${remaining.status.dirtyCount === 1 ? 'change' : 'changes'}`,
            );
          }
        }
        return;
      }

      await this.runGit(vaultRealPath, ['add', '-A']);
      if (await this.hasStagedChanges(vaultRealPath)) {
        await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
      }
      return;
    }

    if (attribution?.kind === 'coding_agent') {
      const authorName = `${attribution.agentId} via PocketAgent`;
      const authorEmail = await this.resolveAgentEmail(vaultRealPath);
      const msg = `Notes update by ${attribution.agentDisplayName} (session ${attribution.sessionId})`;
      await this.runGit(vaultRealPath, ['add', '-A']);
      if (await this.hasStagedChanges(vaultRealPath)) {
        await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
      }
      return;
    }

    // Human edits use the configured git identity untouched.
    await this.runGit(vaultRealPath, ['add', '-A']);
    if (await this.hasStagedChanges(vaultRealPath)) {
      const count = status.dirtyCount;
      await this.commitChanges(
        vaultRealPath,
        `Vault sync (${trigger}): ${count} ${count === 1 ? 'change' : 'changes'}`,
      );
    }
  }

  private async commitChanges(
    vaultRealPath: string,
    message: string,
    agentIdentity?: { name: string; email: string },
  ): Promise<void> {
    const argv: string[] = [];
    if (agentIdentity) {
      argv.push('-c', `user.name=${agentIdentity.name}`, '-c', `user.email=${agentIdentity.email}`);
    }
    argv.push('commit', '-m', message);
    await this.runGit(vaultRealPath, argv);
  }

  private async resolveAgentEmail(vaultRealPath: string): Promise<string> {
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['config', '--get', 'user.email']);
      const email = stdout.trim();
      if (email) return email;
    } catch {
      // Fall back to local synthetic address when host has no git email configured.
    }
    return 'pocketagent@localhost';
  }

  private async hasStagedChanges(vaultRealPath: string): Promise<boolean> {
    try {
      await this.runGit(vaultRealPath, ['diff', '--cached', '--quiet']);
      return false;
    } catch (err) {
      // Exit code 1 means staged changes exist.
      const code = (err as { code?: unknown })?.code;
      if (code === 1) return true;
      // On an unborn repo `diff --cached --quiet` may behave differently; check index directly.
      const { stdout } = await this.runGit(vaultRealPath, ['diff', '--cached', '--name-only']);
      return stdout.trim().length > 0;
    }
  }

  private async inspectLocalGit(vaultRealPath: string): Promise<{
    status: DetailedGitStatus;
    hasRemote: boolean;
    remoteName: string | null;
    upstreamRef: string | null;
  }> {
    const { stdout } = await this.runGit(vaultRealPath, [
      'status',
      '--porcelain=2',
      '--branch',
      '--untracked-files=normal',
    ]);
    const status = parseDetailedGitStatus(stdout);

    let remoteName: string | null = null;
    if (status.upstream) {
      const slash = status.upstream.indexOf('/');
      remoteName = slash > 0 ? status.upstream.slice(0, slash) : null;
    }
    if (!remoteName) {
      try {
        const { stdout: remotesOut } = await this.runGit(vaultRealPath, ['remote']);
        const remotes = remotesOut
          .split('\n')
          .map((r) => r.trim())
          .filter(Boolean);
        if (remotes.includes('origin')) {
          remoteName = 'origin';
        } else if (remotes.length > 0) {
          remoteName = remotes[0] ?? null;
        }
      } catch {
        remoteName = null;
      }
    }

    return {
      status,
      hasRemote: remoteName !== null,
      remoteName,
      upstreamRef: status.upstream,
    };
  }

  private async refExists(vaultRealPath: string, ref: string): Promise<boolean> {
    try {
      await this.runGit(vaultRealPath, ['show-ref', '--verify', '--quiet', ref]);
      return true;
    } catch {
      return false;
    }
  }

  private async revParse(vaultRealPath: string, ref: string): Promise<string | null> {
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['rev-parse', '--verify', ref]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  private async mergeBase(vaultRealPath: string, a: string, b: string): Promise<string | null> {
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['merge-base', a, b]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  private async computeAheadBehind(
    vaultRealPath: string,
    headOid: string | null,
    upstreamRef: string,
  ): Promise<{ ahead: number; behind: number }> {
    if (!headOid) {
      try {
        const { stdout } = await this.runGit(vaultRealPath, ['rev-list', '--count', upstreamRef]);
        return { ahead: 0, behind: Number(stdout.trim() || 0) };
      } catch {
        return { ahead: 0, behind: 0 };
      }
    }
    try {
      const { stdout } = await this.runGit(vaultRealPath, [
        'rev-list',
        '--left-right',
        '--count',
        `${headOid}...${upstreamRef}`,
      ]);
      const parts = stdout.trim().split(/\s+/);
      return {
        ahead: Number(parts[0] ?? 0),
        behind: Number(parts[1] ?? 0),
      };
    } catch {
      return { ahead: 0, behind: 0 };
    }
  }

  private async listUnmergedPaths(vaultRealPath: string): Promise<string[]> {
    const { stdout } = await this.runGit(vaultRealPath, [
      'diff',
      '--name-only',
      '--diff-filter=U',
      '-z',
    ]);
    return stdout.split('\0').filter((p) => p.length > 0);
  }

  private async detectMergeTreeConflicts(
    vaultRealPath: string,
    localHeadSha: string,
    remoteSha: string,
  ): Promise<string[]> {
    try {
      await this.runGit(vaultRealPath, [
        'merge-tree',
        '--write-tree',
        '--name-only',
        '--no-messages',
        localHeadSha,
        remoteSha,
      ]);
      return [];
    } catch (err) {
      // `git merge-tree --write-tree --name-only` exits 1 on conflict and prints
      // `<tree-oid>\n<conflicted-path-1>\n<conflicted-path-2>...` on stdout.
      const stdout = typeof (err as { stdout?: unknown })?.stdout === 'string'
        ? (err as { stdout: string }).stdout
        : '';
      const lines = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      // Skip first line (tree SHA).
      if (lines.length <= 1 || !/^[0-9a-f]{40}$/i.test(lines[0] ?? '')) return [];
      return lines.slice(1);
    }
  }

  private async classifyConflictFiles(
    vaultRealPath: string,
    paths: string[],
    localHeadSha: string,
    remoteSha: string,
    baseSha: string | null,
  ): Promise<VaultSyncConflictFileSummary[]> {
    const out: VaultSyncConflictFileSummary[] = [];
    for (const relPath of paths) {
      const localBuf = await this.readGitBlob(vaultRealPath, localHeadSha, relPath);
      const remoteBuf = await this.readGitBlob(vaultRealPath, remoteSha, relPath);
      const baseBuf = baseSha ? await this.readGitBlob(vaultRealPath, baseSha, relPath) : null;

      const classify = (side: Buffer | null): VaultSyncConflictFileStatus => {
        if (side === null) return 'deleted';
        if (baseBuf === null) return 'added';
        return 'modified';
      };

      const isBinary =
        (localBuf !== null && isBinaryBuffer(localBuf)) ||
        (remoteBuf !== null && isBinaryBuffer(remoteBuf));

      out.push({
        path: relPath,
        localStatus: classify(localBuf),
        remoteStatus: classify(remoteBuf),
        isBinary,
      });
    }
    return out;
  }

  private async readGitBlob(vaultRealPath: string, ref: string, relPath: string): Promise<Buffer | null> {
    try {
      return await this.runGitBuffer(vaultRealPath, ['show', `${ref}:${relPath}`]);
    } catch {
      return null;
    }
  }

  private async readDiskBlob(vaultRealPath: string, relPath: string): Promise<Buffer | null> {
    try {
      const abs = this.assertContainedRelPath(vaultRealPath, relPath);
      return await fsp.readFile(abs);
    } catch {
      return null;
    }
  }

  private assertContainedRelPath(vaultRealPath: string, relPath: string): string {
    if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
      throw new DocWorkspaceValidationError(`Invalid vault path: "${relPath}".`);
    }
    const abs = path.resolve(vaultRealPath, relPath);
    if (!isContained(vaultRealPath, abs) || abs === vaultRealPath) {
      throw new DocWorkspaceValidationError(`Vault path escapes root: "${relPath}".`);
    }
    return abs;
  }

  private async isConflictResolvedExternally(
    vaultRealPath: string,
    remoteSha: string,
  ): Promise<boolean> {
    if (
      (await pathExists(path.join(vaultRealPath, '.git', 'rebase-merge'))) ||
      (await pathExists(path.join(vaultRealPath, '.git', 'rebase-apply'))) ||
      (await pathExists(path.join(vaultRealPath, '.git', 'MERGE_HEAD')))
    ) {
      return false;
    }
    const unmerged = await this.listUnmergedPaths(vaultRealPath).catch(() => ['unknown']);
    if (unmerged.length > 0) return false;
    try {
      await this.runGit(vaultRealPath, ['merge-base', '--is-ancestor', remoteSha, 'HEAD']);
      return true;
    } catch {
      return false;
    }
  }

  private persistError(
    vaultId: string,
    existingRow: NoteVaultSyncRow | null,
    gitInfo: {
      status: DetailedGitStatus;
      remoteName: string | null;
      upstreamRef: string | null;
    },
    errorMessage: string,
    paused: boolean,
    intervalSeconds: number,
  ): VaultSyncStatus {
    const now = Date.now();
    // Push/auth failures live in vault status (lastError), not noisy error log lines.
    this.logger?.debug?.({ vaultId, error: errorMessage }, 'notes vault sync failed');
    return this.persistAndEmit(vaultId, {
      vault_id: vaultId,
      paused: paused ? 1 : 0,
      interval_seconds: intervalSeconds,
      state: 'error',
      last_sync_at: existingRow?.last_sync_at ?? null,
      last_attempt_at: now,
      last_error: errorMessage,
      ahead: gitInfo.status.ahead,
      behind: gitInfo.status.behind,
      dirty_count: gitInfo.status.dirtyCount,
      remote_name: gitInfo.remoteName,
      upstream_ref: gitInfo.upstreamRef,
      conflict_json: null,
      updated_at: now,
    });
  }

  private persistAndEmit(vaultId: string, row: NoteVaultSyncRow): VaultSyncStatus {
    // Final persisted status ends the transient `syncing` phase before shaping the DTO/SSE event.
    if (row.state !== 'syncing') {
      this.syncingVaults.delete(vaultId);
    }
    upsertNoteVaultSync(this.db, row);
    const status = this.rowToStatus(vaultId, row);
    this.emitSyncStatus(vaultId, status);
    return status;
  }

  private rowToStatus(vaultId: string, row: NoteVaultSyncRow | null): VaultSyncStatus {
    const paused = (row?.paused ?? 0) === 1;
    const conflict = parseConflictJson(row?.conflict_json ?? null);
    const syncing = this.syncingVaults.has(vaultId);
    const persistedState = (row?.state ?? 'idle') as VaultSyncState;
    const state: VaultSyncState = syncing
      ? 'syncing'
      : conflict
        ? 'conflict'
        : persistedState;
    return {
      state,
      paused,
      intervalSeconds: row?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS,
      hasRemote: Boolean(row?.remote_name),
      remoteName: row?.remote_name ?? null,
      upstreamRef: row?.upstream_ref ?? null,
      ahead: row?.ahead ?? 0,
      behind: row?.behind ?? 0,
      dirtyCount: row?.dirty_count ?? 0,
      lastSyncAt: row?.last_sync_at ?? null,
      lastAttemptAt: row?.last_attempt_at ?? null,
      lastError: row?.last_error ?? null,
      waitingForTurn: this.deferredUntilIdle.has(vaultId),
      conflict,
    };
  }

  private emitSyncStatus(vaultId: string, status: VaultSyncStatus): void {
    this.docWorkspaces.publishWorkspaceEvent(vaultId, {
      type: 'sync_status',
      vaultId,
      status,
    });
  }

  private findVaultForMainTree(treeRoot: string): DocWorkspace | null {
    const normalizedTree = treeRootOf(treeRoot);
    for (const ws of this.docWorkspaces.list('notes')) {
      let vaultReal = ws.path;
      try {
        vaultReal = fs.realpathSync(ws.path);
      } catch {
        vaultReal = ws.path;
      }
      if (treeRootOf(vaultReal) === normalizedTree) {
        return ws;
      }
    }
    return null;
  }

  private async handleCodingSessionTurnComplete(sessionId: string): Promise<void> {
    if (this.stopped || !this.sessions) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Linked worktrees (`.worktrees/<branch>`) resolve to their own tree root, so
    // `findVaultForMainTree` returns null and worktree turns NEVER trigger a sync/push.
    let sessionRealCwd = session.spec.cwd;
    try {
      sessionRealCwd = fs.realpathSync(session.spec.cwd);
    } catch {
      sessionRealCwd = session.spec.cwd;
    }
    const vault = this.findVaultForMainTree(sessionRealCwd);
    if (!vault) return;

    try {
      const vaultReal = await this.resolveValidatedVaultDir(vault);
      if (!(await pathExists(path.join(vaultReal, '.git')))) return;
      const gitInfo = await this.inspectLocalGit(vaultReal);
      if (gitInfo.status.dirtyCount === 0 && !this.deferredUntilIdle.has(vault.id)) return;
      await this.syncVault(vault.id, 'post_turn', {
        kind: 'coding_agent',
        agentId: session.spec.agent,
        agentDisplayName: session.spec.agentDisplayName,
        sessionId: session.id,
      });
    } catch (err) {
      this.logger?.debug?.({ err, vaultId: vault.id, sessionId }, 'post-turn coding sync skipped');
    }
  }

  private async handlePlannerTurnComplete(
    chatId: string,
    turnId?: string,
    changedFiles?: string[],
  ): Promise<void> {
    if (this.stopped || !this.plannerChats) return;
    const chat = this.plannerChats.get(chatId);
    if (!chat?.docWorkspaceId) return;
    const ws = this.docWorkspaces.get(chat.docWorkspaceId);
    if (!ws || ws.kind !== 'notes') return;

    const dbEntries = turnId ? this.docWorkspaces.listTurnChangedFiles(turnId, ws.id) : [];
    const dbPaths: string[] = [];
    for (const entry of dbEntries) {
      if (entry.relPath) dbPaths.push(entry.relPath);
      if (entry.fromRelPath) dbPaths.push(entry.fromRelPath);
    }
    const files = [...new Set([...(changedFiles ?? []), ...dbPaths])];
    const touched = files.length > 0;

    if (touched) {
      await this.syncVault(ws.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: chat.workspaceName ?? 'Pocket Agent',
        chatId: chat.id,
        ...(turnId ? { turnId } : {}),
        changedFiles: files,
      });
    } else if (this.deferredUntilIdle.has(ws.id)) {
      await this.flushDeferredForVault(ws.id);
    }
  }

  private async handleTreeIdle(treeRoot: string): Promise<void> {
    if (this.stopped) return;
    const vault = this.findVaultForMainTree(treeRoot);
    if (!vault) return;
    await this.flushDeferredForVault(vault.id);
  }

  private async flushDeferredForVault(vaultId: string): Promise<void> {
    if (this.stopped) return;
    const deferred = this.deferredUntilIdle.get(vaultId);
    if (!deferred) return;
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      this.deferredUntilIdle.delete(vaultId);
      return;
    }
    try {
      const vaultReal = await this.resolveValidatedVaultDir(ws);
      if (this.isVaultOccupied(vaultId, vaultReal)) return;
      this.deferredUntilIdle.delete(vaultId);
      await this.syncVault(vaultId, deferred.trigger, deferred.attribution);
    } catch (err) {
      this.logger?.debug?.({ err, vaultId }, 'deferred vault sync flush failed');
    }
  }
}
