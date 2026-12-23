import crypto from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  appendTimestampedCapture,
  buildInkNotebookPageMarkdownSummary,
  inkNotebookDirRelPath,
  isAnnotationInkJsonPath,
  isAnnotationSidecarJsonPath,
  isAnnotationSidecarOrInkPath,
  isInkNotebookPageJsonPath,
  isInkNotebookPath,
  mergeAnnotationInkFiles,
  mergeAnnotationSidecars,
  mergeInkNotebookManifests,
  mergeInkNotebookPages,
  noteRelPathFromSidecarPath,
  parseInkNotebookPageJson,
  parseInkNotebookPageRelPath,
  syncInkNotebookDateSectionsInMarkdown,
  VAULT_CONFIG_REL_PATH,
  VAULT_CUSTOM_ICONS_DIR,
  type DocWorkspace,
  type InkNotebookMetadata,
  type InkNotebookPageMarkdownSummary,
  type ResolveVaultSyncConflictsRequest,
  type TimestampedCaptureBlock,
  type VaultSyncConflictFileDetail,
  type VaultSyncConflictFileStatus,
  type VaultSyncConflictFileSummary,
  type VaultSyncConflictSummary,
  type VaultSyncState,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import {
  listDailyNoteCapturesForPath,
  pruneNoteCaptures,
  pruneNoteFeedSeen,
  readNoteVaultSync,
  updateNoteVaultSyncSettings,
  upsertNoteVaultSync,
  type Db,
  type NoteVaultSyncRow,
} from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  isProtectedWorkspacePath,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import {
  buildBatchModeGitSshCommand,
  execSafeGit,
  execSafeGitBuffer,
  resolveCoreSshCommand,
  spawnSafeGit,
} from '../git/safe-git.js';
import { findWorktreeRoot, treeRootOf } from '../git/worktree-paths.js';
import { canonicalizePath, canonicalPathKey } from '../path-identity.js';
import type { PlannerChatService } from '../planner/chats.js';
import type { RunQueue } from '../runs/queue.js';
import { buildChildEnv } from '../sessions/env.js';
import type { SessionManager } from '../sessions/manager.js';
import { isContained, WorkspaceError, type WorkspaceRegistry } from '../workspaces/index.js';
import { isObsidianPath } from './obsidian-config.js';

export const DEFAULT_SYNC_INTERVAL_SECONDS = 300;
const DEFAULT_SWEEP_TICK_MS = 15_000;
const CAPTURE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const GIT_LOCAL_TIMEOUT_MS = 30_000;
const GIT_NETWORK_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_CONFLICT_FILE_BYTES = 512 * 1024;
const MAX_ERROR_LEN = 1200;

export type SyncTrigger = 'interval' | 'post_turn' | 'manual' | 'post_merge' | 'capture';

/**
 * Explicit re-entrancy token handed to callbacks running inside
 * `NotesSyncService.withVaultWriteLock`. Passing an explicit token instead of
 * ambient `AsyncLocalStorage` prevents fire-and-forget promises or timers
 * spawned inside a locked callback from inheriting "lock already held" after
 * the holder releases.
 */
export interface VaultWriteLockToken {
  readonly vaultId: string;
  readonly _token: symbol;
}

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
      | 'lock_timeout'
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
  /** PA-281: Optional callback to reconcile annotation sidecar index/SSE after pull/merge. */
  onAnnotationsSynced?: (vaultId: string) => void;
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
 * Resolves the git metadata directory for `repoRealPath`, supporting both a
 * standard `.git` directory and a `.git` file containing `gitdir: <path>`
 * (e.g. linked worktrees or separate-git-dir vaults). Returns `null` if
 * `repoRealPath` is not a git repository.
 */
export async function resolveGitDir(repoRealPath: string): Promise<string | null> {
  const dotGit = path.join(repoRealPath, '.git');
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    return dotGit;
  }
  if (stat.isFile()) {
    try {
      const raw = await fsp.readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
      if (!match?.[1]) return null;
      const target = path.resolve(repoRealPath, match[1]);
      const targetStat = await fsp.stat(target);
      return targetStat.isDirectory() ? target : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Ensures `.worktrees/` is listed in `<gitdir>/info/exclude` so linked
 * worktrees created for vault reorganizations are never staged by `git add -A`.
 */
export async function ensureWorktreesExcluded(repoRealPath: string): Promise<void> {
  const gitDir = await resolveGitDir(repoRealPath);
  if (!gitDir) return;
  const excludePath = path.join(gitDir, 'info', 'exclude');
  try {
    const existing = await fsp.readFile(excludePath, 'utf8').catch(() => '');
    if (existing.split('\n').some((line) => line.trim() === '.worktrees/')) return;
    const withNewline = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
    await fsp.mkdir(path.dirname(excludePath), { recursive: true });
    await fsp.writeFile(excludePath, `${withNewline}.worktrees/\n`);
  } catch {
    // Non-fatal if `.git` is read-only; git still ignores nested repos.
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
  private readonly onAnnotationsSynced?: (vaultId: string) => void;
  private readonly gitEnvOverrides?: Record<string, string>;
  private readonly logger?: NotesSyncServiceOptions['logger'];

  private timer: ReturnType<typeof setInterval> | null = null;
  private unsubscribes: Array<() => void> = [];
  private stopped = false;
  private lastCapturePruneAt = 0;

  /** Active single-flight sync/merge promise per vault id. */
  private readonly activeOps = new Map<string, Promise<VaultSyncStatus>>();
  /** Coalesced follow-up trigger arriving while an op is already running. */
  private readonly queuedFollowUp = new Map<
    string,
    { trigger: SyncTrigger; attributions: SyncAttribution[] }
  >();
  /** Syncs deferred because an agent or Pocket Agent chat was mid-turn in the vault tree. */
  private readonly deferredUntilIdle = new Map<
    string,
    { trigger: SyncTrigger; attributions: SyncAttribution[] }
  >();
  /** In-memory `syncing` flag so concurrent readers immediately see active sync state. */
  private readonly syncingVaults = new Set<string>();
  /** Per-vault async write mutex shared between git sync/rebase and editor/agent mutations. */
  private readonly vaultWriteLocks = new Map<string, Promise<unknown>>();
  /** Live holder token symbol per vault id — strictly scoped to the active holder lifetime. */
  private readonly activeVaultLockTokens = new Map<string, symbol>();
  /** Coalesces concurrent unlocked `git fetch` calls (e.g. `pullBeforeCapture` + `executeSync`) per vault. */
  private readonly activeFetches = new Map<string, Promise<void>>();
  /**
   * Synchronously recorded coding-agent attributions while `handleCodingSessionTurnComplete`
   * inspects a vault's git status asynchronously, closing any window where an active sync's
   * Phase 1 or Phase 3 commits the agent's files as human before `syncVault` is called.
   */
  private readonly pendingTurnAttributions = new Map<string, SyncAttribution[]>();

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
    this.onAnnotationsSynced = opts.onAnnotationsSynced;
    this.gitEnvOverrides = opts.gitEnvOverrides;
    this.logger = opts.logger;
  }

  /** Attach live turn-completion / idle hooks and start the interval sweep timer. */
  init(): void {
    this.stopped = false;
    if (this.sessions) {
      this.unsubscribes.push(
        this.sessions.onSessionTurnComplete((sessionId) => {
          void this.handleCodingSessionTurnComplete(sessionId).catch((err) => {
            this.logger?.warn({ err, sessionId }, 'notes post-turn coding sync failed unexpectedly');
          });
        }),
      );
      this.unsubscribes.push(
        this.sessions.onTreeIdle((treeRoot) => {
          void this.handleTreeIdle(treeRoot).catch((err) => {
            this.logger?.warn({ err, treeRoot }, 'notes tree-idle deferred sync failed unexpectedly');
          });
        }),
      );
    }

    if (this.plannerChats) {
      this.unsubscribes.push(
        this.plannerChats.observeAll((chatId, event) => {
          if (event.kind !== 'turn_complete') return;
          const changedByWorkspace = new Map<string, string[]>();
          for (const entry of event.changedFiles ?? []) {
            if (!entry.workspaceId) continue;
            const list = changedByWorkspace.get(entry.workspaceId) ?? [];
            if (entry.relPath) list.push(entry.relPath);
            if (entry.fromRelPath) list.push(entry.fromRelPath);
            changedByWorkspace.set(entry.workspaceId, list);
          }
          void this.handlePlannerTurnComplete(chatId, event.turnId, changedByWorkspace).catch((err) => {
            this.logger?.warn({ err, chatId }, 'notes post-turn planner sync failed unexpectedly');
          });
        }),
      );
      this.unsubscribes.push(
        this.plannerChats.onAnyChatIdle((_chatId, docWorkspaceId, touchedVaultIds) => {
          const toFlush = new Set<string>();
          if (docWorkspaceId) toFlush.add(docWorkspaceId);
          if (touchedVaultIds) {
            for (const vid of touchedVaultIds) toFlush.add(vid);
          }
          if (toFlush.size > 0) {
            for (const vaultId of toFlush) {
              void this.flushDeferredForVault(vaultId).catch((err) => {
                this.logger?.warn({ err, vaultId }, 'notes planner-idle deferred sync failed unexpectedly');
              });
            }
          } else if (this.deferredUntilIdle.size > 0) {
            for (const vaultId of [...this.deferredUntilIdle.keys()]) {
              void this.flushDeferredForVault(vaultId).catch((err) => {
                this.logger?.warn({ err, vaultId }, 'notes planner-idle deferred sync failed unexpectedly');
              });
            }
          }
        }),
      );
    }

    if (this.enableInterval && this.sweepTickMs > 0) {
      this.timer = setInterval(() => {
        void this.sweepDueVaults().catch((err) => {
          this.logger?.warn({ err }, 'notes interval sync sweep failed unexpectedly');
        });
      }, this.sweepTickMs);
      this.timer.unref?.();
    }
  }

  /**
   * Stop the interval sweep timer, detach all turn/idle listeners, and await any
   * in-flight git sync operations (up to `timeoutMs`) so shutdown does not leave
   * a half-finished rebase or merge behind.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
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
    this.pendingTurnAttributions.clear();

    const inFlight = [...this.activeOps.values()];
    if (inFlight.length > 0) {
      let timerHandle: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(inFlight),
        new Promise<void>((resolve) => {
          timerHandle = setTimeout(resolve, timeoutMs);
          timerHandle.unref?.();
        }),
      ]).finally(() => {
        if (timerHandle !== null) clearTimeout(timerHandle);
      });
    }
  }

  private async buildGitEnv(
    cwd: string,
    opts: { envOverrides?: Record<string, string>; network?: boolean } = {},
  ): Promise<NodeJS.ProcessEnv> {
    const baseEnv = buildChildEnv({
      cwd,
      overrides: {
        GIT_TERMINAL_PROMPT: '0',
        ...(this.gitEnvOverrides ?? {}),
        ...(opts.envOverrides ?? {}),
      },
    });
    const coreSsh =
      opts.network && !baseEnv.GIT_SSH_COMMAND
        ? await resolveCoreSshCommand(cwd, baseEnv)
        : null;
    return {
      ...baseEnv,
      GIT_SSH_COMMAND: buildBatchModeGitSshCommand(baseEnv, coreSsh),
    };
  }

  /** Run argv-only `git` inside a validated directory with `buildChildEnv`. */
  async runGit(
    cwd: string,
    argv: readonly string[],
    opts: { timeoutMs?: number; envOverrides?: Record<string, string>; network?: boolean } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const env = await this.buildGitEnv(cwd, opts);
    const fullArgv = [
      '-c',
      'core.quotepath=false',
      '-c',
      'commit.gpgsign=false',
      ...argv,
    ];
    const { stdout, stderr } = await execSafeGit(fullArgv, {
      cwd,
      env,
      timeout: opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
    return { stdout, stderr };
  }

  /** Run argv-only `git` returning raw Buffer stdout (for binary-safe `git show`). */
  async runGitBuffer(
    cwd: string,
    argv: readonly string[],
    opts: { timeoutMs?: number } = {},
  ): Promise<Buffer> {
    const env = await this.buildGitEnv(cwd);
    const fullArgv = ['-c', 'core.quotepath=false', ...argv];
    const { stdout } = await execSafeGitBuffer(fullArgv, {
      cwd,
      env,
      timeout: opts.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
    });
    return stdout;
  }

  /** Run `git push` through the no-force-push guard. */
  async runSafeGitPush(cwd: string, argv: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    assertNoForcePushArgv(argv);
    return this.runGit(cwd, argv, { timeoutMs: GIT_NETWORK_TIMEOUT_MS, network: true });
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
   * returns true when a coding session is mid-turn in the main vault tree (or a
   * parent directory containing the vault, or a non-worktree subdirectory inside
   * it) OR a Pocket Agent chat attached to (or actively mutating) this vault is
   * mid-turn / awaiting approval.
   *
   * Linked worktrees (`.worktrees/<branch>`) remain completely independent so an
   * agent reorganizing a vault in a worktree does NOT block main-vault sync.
   */
  isVaultOccupied(vaultId: string, vaultRealPath: string): boolean {
    const vaultTree = treeRootOf(vaultRealPath);
    if (this.sessions) {
      for (const busy of this.sessions.busyTreeRoots()) {
        const busyReal = canonicalizePath(busy);
        // A session inside any linked `.worktrees/<x>` occupies only its worktree.
        if (findWorktreeRoot(busyReal) !== null) continue;
        const busyTree = treeRootOf(busyReal);
        if (
          busyTree === vaultTree ||
          isContained(busyTree, vaultTree) ||
          isContained(vaultTree, busyTree)
        ) {
          return true;
        }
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

    if (refreshLocal && !this.syncingVaults.has(vaultId) && !this.activeOps.has(vaultId)) {
      try {
        const realPath = await this.resolveValidatedVaultDir(ws);
        if ((await resolveGitDir(realPath)) !== null) {
          const { status, remoteName, upstreamRef, hasRemote } = await this.inspectLocalGit(realPath);
          const interrupted = await this.detectInterruptedGitOp(realPath);
          const paused = (row?.paused ?? 0) === 1;
          const existingConflict = parseConflictJson(row?.conflict_json ?? null);
          let state: VaultSyncState;
          let lastError = hasRemote ? (row?.last_error ?? null) : null;
          if (existingConflict) {
            state = 'conflict';
          } else if (interrupted) {
            state = 'error';
            lastError = `Interrupted git ${interrupted} detected in vault; finish or abort it before syncing.`;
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
            last_error: lastError,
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
   * Serializes editor file mutations (`saveNote`, `createNote`, rename, delete,
   * attachment upload, quick capture, turn undo) against local working-tree git
   * sync / rebase / conflict-resolution operations on the same vault so a write
   * can never land mid-rebase and be wiped by `git rebase --abort`.
   *
   * Re-entrancy is opt-in via an explicit `heldToken` validated against the
   * currently active holder symbol (never ambient `AsyncLocalStorage`), so
   * fire-and-forget promises or timers spawned inside a locked callback can
   * never inherit "lock already held" after the holder releases.
   */
  async withVaultWriteLock<T>(
    vaultId: string,
    fn: (lockToken: VaultWriteLockToken) => Promise<T>,
    heldToken?: VaultWriteLockToken,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    if (
      heldToken &&
      heldToken.vaultId === vaultId &&
      this.activeVaultLockTokens.get(vaultId) === heldToken._token
    ) {
      return fn(heldToken);
    }
    const prev = this.vaultWriteLocks.get(vaultId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.vaultWriteLocks.set(vaultId, tail);

    const timeoutMs = opts?.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const acquired = await Promise.race([
        prev.catch(() => undefined).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (!acquired) {
        // Resolve our gate immediately so subsequent waiters pass right through
        // once `prev` finishes, and clean up the tail map entry when it settles.
        release();
        void tail.finally(() => {
          if (this.vaultWriteLocks.get(vaultId) === tail) {
            this.vaultWriteLocks.delete(vaultId);
          }
        });
        throw new NotesSyncError(
          'Timed out waiting for another vault operation to finish; please retry.',
          'lock_timeout',
          { retryable: true, waitMs: timeoutMs },
        );
      }
    } else {
      await prev.catch(() => undefined);
    }

    const tokenSym = Symbol(`vault-lock:${vaultId}`);
    const lockToken: VaultWriteLockToken = { vaultId, _token: tokenSym };
    this.activeVaultLockTokens.set(vaultId, tokenSym);
    try {
      return await fn(lockToken);
    } finally {
      if (this.activeVaultLockTokens.get(vaultId) === tokenSym) {
        this.activeVaultLockTokens.delete(vaultId);
      }
      release();
      if (this.vaultWriteLocks.get(vaultId) === tail) {
        this.vaultWriteLocks.delete(vaultId);
      }
    }
  }

  /**
   * Coalesces concurrent unlocked `git fetch` calls for the same vault so
   * `pullBeforeCapture` and `executeSync` never contend on `.git/refs/remotes/*.lock`.
   * When a caller passes a tighter `timeoutMs` (e.g. `pullBeforeCapture`'s 2 s budget),
   * waiting is bounded by `timeoutMs` without aborting a shared full sync's fetch.
   */
  private async fetchRemoteCoalesced(
    vaultId: string,
    vaultRealPath: string,
    remoteName: string,
    timeoutMs: number,
  ): Promise<void> {
    let fetchPromise = this.activeFetches.get(vaultId);
    if (!fetchPromise) {
      const p = this.runGit(vaultRealPath, ['fetch', remoteName], {
        timeoutMs: GIT_NETWORK_TIMEOUT_MS,
        network: true,
      })
        .then(() => undefined)
        .finally(() => {
          if (this.activeFetches.get(vaultId) === p) {
            this.activeFetches.delete(vaultId);
          }
        });
      this.activeFetches.set(vaultId, p);
      fetchPromise = p;
    }

    if (timeoutMs >= GIT_NETWORK_TIMEOUT_MS) {
      await fetchPromise;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        fetchPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`git fetch timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * PA-195 (Notes 8): Bounded pre-capture pull for daily notes.
   *
   * When a vault has a git remote and sync is active (not paused, no conflict,
   * no agent mid-turn), fetches unlocked and fast-forwards (`merge --ff-only`)
   * under the vault write lock before creating or appending today's daily note.
   * If Obsidian desktop already created or edited today's note and pushed it,
   * pulling first lets quick capture append directly with linear history and
   * zero conflict. Any network/offline/busy/timeout condition degrades quietly
   * to `false` so local capture is never blocked.
   */
  async pullBeforeCapture(vaultId: string, opts: { timeoutMs?: number } = {}): Promise<boolean> {
    if (this.stopped) return false;
    const timeoutMs = opts.timeoutMs ?? 2_000;
    if (timeoutMs <= 0) return false;

    const deadline = Date.now() + timeoutMs;
    try {
      const ws = this.docWorkspaces.get(vaultId);
      if (!ws || ws.kind !== 'notes') return false;

      const existingRow = readNoteVaultSync(this.db, vaultId);
      if ((existingRow?.paused ?? 0) === 1) return false;
      if (parseConflictJson(existingRow?.conflict_json ?? null)) return false;

      // If a full sync is already running, wait up to our budget for it to land
      // remote commits before reading today's daily note.
      const existingOp = this.activeOps.get(vaultId);
      if (existingOp) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            existingOp.catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timeoutMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
        return false;
      }

      const vaultRealPath = await this.resolveValidatedVaultDir(ws);
      if ((await resolveGitDir(vaultRealPath)) === null) return false;
      if (this.isVaultOccupied(vaultId, vaultRealPath)) return false;

      const initialInfo = await this.inspectLocalGit(vaultRealPath);
      if (!initialInfo.hasRemote || !initialInfo.remoteName) return false;
      const remoteName = initialInfo.remoteName;

      const fetchBudget = Math.max(200, deadline - Date.now());
      await this.fetchRemoteCoalesced(
        vaultId,
        vaultRealPath,
        remoteName,
        Math.min(fetchBudget, GIT_NETWORK_TIMEOUT_MS),
      );

      const lockBudget = Math.max(200, deadline - Date.now());
      if (this.isVaultOccupied(vaultId, vaultRealPath)) return false;

      const treeKey = treeRootOf(vaultRealPath);
      const claimId = `notes-sync:${vaultId}:prepull:${crypto.randomBytes(4).toString('hex')}`;
      if (this.runQueue) {
        const grant = this.runQueue.tryAcquire(treeKey, claimId);
        if (!grant.granted) return false;
      }
      try {
        return await this.withVaultWriteLock(
          vaultId,
          async () => {
            if (this.isVaultOccupied(vaultId, vaultRealPath)) return false;
            if ((await this.detectInterruptedGitOp(vaultRealPath)) !== null) return false;

            const gitInfo = await this.inspectLocalGit(vaultRealPath);
            const upstreamRef =
              gitInfo.upstreamRef ??
              (gitInfo.status.branch &&
              (await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${gitInfo.status.branch}`))
                ? `${remoteName}/${gitInfo.status.branch}`
                : null);
            if (!upstreamRef) return false;

            const { ahead, behind } = await this.computeAheadBehind(
              vaultRealPath,
              gitInfo.status.headOid,
              upstreamRef,
            );
            if (behind <= 0 || (ahead > 0 && gitInfo.status.headOid !== null)) {
              return false;
            }

            try {
              await this.runGit(vaultRealPath, ['merge', '--ff-only', upstreamRef]);
            } catch {
              // Dirty working tree overlapping remote path or non-ff: leave clean for Layer 2.
              return false;
            }

            this.onGitChanged?.(vaultRealPath);
            await this.docWorkspaces.rescanAndRetryWatcher(vaultId).catch(() => undefined);

            const afterInfo = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
            const latestRow = readNoteVaultSync(this.db, vaultId);
            upsertNoteVaultSync(this.db, {
              vault_id: vaultId,
              paused: latestRow?.paused ?? 0,
              interval_seconds: latestRow?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS,
              state: latestRow?.state === 'no_remote' ? 'idle' : (latestRow?.state ?? 'idle'),
              last_sync_at: latestRow?.last_sync_at ?? null,
              last_attempt_at: latestRow?.last_attempt_at ?? null,
              last_error: latestRow?.last_error ?? null,
              ahead: afterInfo.status.ahead,
              behind: afterInfo.status.behind,
              dirty_count: afterInfo.status.dirtyCount,
              remote_name: afterInfo.remoteName ?? remoteName,
              upstream_ref: afterInfo.upstreamRef ?? upstreamRef,
              conflict_json: latestRow?.conflict_json ?? null,
              updated_at: Date.now(),
            });
            return true;
          },
          undefined,
          { timeoutMs: lockBudget },
        );
      } finally {
        this.runQueue?.release(treeKey, claimId);
      }
    } catch (err) {
      this.logger?.debug?.({ err: cleanGitError(err), vaultId }, 'pre-capture daily pull skipped');
      return false;
    }
  }

  /**
   * Run an exclusive git operation on the main vault (shared by sync and
   * worktree merge so they never overlap each other or a live agent turn).
   */
  async runExclusiveOnMainVault<T>(
    vaultId: string,
    fn: (vaultRealPath: string, ws: DocWorkspace) => Promise<T>,
    heldLockToken?: VaultWriteLockToken,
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
      return await this.withVaultWriteLock(vaultId, () => fn(vaultRealPath, ws), heldLockToken);
    } finally {
      this.runQueue?.release(treeKey, claimId);
      if (this.deferredUntilIdle.has(vaultId) && !this.stopped) {
        // Never pass `heldLockToken`: background deferred sync must acquire its
        // own lock after any outer caller (e.g. `executeRename`) finishes.
        void this.flushDeferredForVault(vaultId).catch((err) => {
          this.logger?.warn({ err, vaultId }, 'deferred vault sync flush after exclusive op failed');
        });
      }
    }
  }

  private mergeAttributions(
    existing: readonly SyncAttribution[],
    incoming: readonly SyncAttribution[],
  ): SyncAttribution[] {
    const out = [...existing];
    for (const item of incoming) {
      if (item.kind === 'coding_agent') {
        if (!out.some((a) => a.kind === 'coding_agent' && a.sessionId === item.sessionId)) {
          out.push(item);
        }
      } else {
        const match = out.find(
          (a): a is Extract<SyncAttribution, { kind: 'pocket_agent' }> =>
            a.kind === 'pocket_agent' && a.chatId === item.chatId && a.turnId === item.turnId,
        );
        if (match) {
          if (item.changedFiles && item.changedFiles.length > 0) {
            match.changedFiles = [...new Set([...(match.changedFiles ?? []), ...item.changedFiles])];
          }
        } else {
          out.push({ ...item, ...(item.changedFiles ? { changedFiles: [...item.changedFiles] } : {}) });
        }
      }
    }
    return out;
  }

  /** Trigger a sync for one vault (interval, post-turn, manual, or post-merge). */
  async syncVault(
    vaultId: string,
    trigger: SyncTrigger,
    attribution?: SyncAttribution | readonly SyncAttribution[],
  ): Promise<VaultSyncStatus> {
    const ws = this.requireVault(vaultId);
    const incomingAttributions: SyncAttribution[] = attribution
      ? Array.isArray(attribution)
        ? [...attribution]
        : [attribution as SyncAttribution]
      : [];
    const existing = this.activeOps.get(vaultId);
    if (existing) {
      // Coalesce concurrent triggers: queue at most one follow-up pass, preserving all attributions.
      const prev = this.queuedFollowUp.get(vaultId);
      this.queuedFollowUp.set(vaultId, {
        trigger: trigger === 'manual' ? 'manual' : (prev?.trigger ?? trigger),
        attributions: this.mergeAttributions(prev?.attributions ?? [], incomingAttributions),
      });
      return existing;
    }

    const op = this.executeSync(ws, trigger, incomingAttributions).finally(() => {
      this.activeOps.delete(vaultId);
      this.syncingVaults.delete(vaultId);
      const followUp = this.queuedFollowUp.get(vaultId);
      if (followUp && !this.stopped) {
        this.queuedFollowUp.delete(vaultId);
        void this.syncVault(vaultId, followUp.trigger, followUp.attributions).catch((err) => {
          this.logger?.warn({ err, vaultId }, 'queued follow-up vault sync failed');
        });
      }
    });
    this.activeOps.set(vaultId, op);
    return op;
  }

  /** Sweep every registered Notes vault and sync any whose interval is due (and retry deferred vaults when idle). */
  async sweepDueVaults(now = Date.now()): Promise<void> {
    if (this.stopped) return;
    if (now - this.lastCapturePruneAt >= CAPTURE_PRUNE_INTERVAL_MS) {
      this.lastCapturePruneAt = now;
      try {
        pruneNoteCaptures(this.db, now);
      } catch (err) {
        this.logger?.debug?.({ err }, 'periodic note_captures retention prune failed');
      }
      try {
        pruneNoteFeedSeen(this.db, now);
      } catch (err) {
        this.logger?.debug?.({ err }, 'periodic note_feed_seen retention prune failed');
      }
    }
    const vaults = this.docWorkspaces.list('notes');
    for (const ws of vaults) {
      if (this.stopped) return;
      if (this.activeOps.has(ws.id)) continue;

      // Backstop for deferred syncs (RunQueue's 30s backstop rule): if a sync was
      // deferred while another exclusive op or agent held the vault and no idle
      // callback woke it, retry as soon as the vault is unoccupied.
      if (this.deferredUntilIdle.has(ws.id)) {
        try {
          await this.flushDeferredForVault(ws.id);
        } catch (err) {
          this.logger?.debug?.({ err, vaultId: ws.id }, 'deferred vault sync sweep retry failed');
        }
        continue;
      }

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

      const interrupted = await this.detectInterruptedGitOp(vaultRealPath);
      if (interrupted) {
        throw new NotesSyncError(
          `Interrupted git ${interrupted} detected in vault; finish or abort it before resolving conflicts.`,
          'git_failed',
        );
      }

      // 2. Commit any unrelated dirty files outside conflicted paths, then restore
      // conflicted paths to HEAD so `git merge --no-commit --no-ff` can start cleanly.
      await ensureWorktreesExcluded(vaultRealPath);
      const { status: preStatus } = await this.inspectLocalGit(vaultRealPath);
      const unrelatedDirty = preStatus.dirtyPaths.filter((p) => !conflictedSet.has(p));
      const stageableUnrelated = await this.filterStageablePaths(vaultRealPath, unrelatedDirty, {
        allowVaultConfig: true,
      });
      if (stageableUnrelated.length > 0) {
        await this.runGit(vaultRealPath, ['add', '-A', '--', ...stageableUnrelated]);
        if (await this.hasStagedChanges(vaultRealPath)) {
          await this.commitChanges(vaultRealPath, 'Vault sync: save edits before conflict resolution');
        }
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
      const identityArgs = await this.humanGitIdentityArgs(vaultRealPath);
      const gitDir = await resolveGitDir(vaultRealPath);
      try {
        try {
          await this.runGit(vaultRealPath, [...identityArgs, 'merge', '--no-commit', '--no-ff', conflict.remoteSha]);
          mergeStarted = true;
        } catch {
          // Expected when files conflict — verify MERGE_HEAD exists.
          mergeStarted = gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD')));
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
        if (mergeStarted || (gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD'))))) {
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
  /**
   * Filters `relPaths` to paths safe and valid to pass to `git add -A -- ...`:
   * - drops `.obsidian/` and protected workspace paths
   * - drops paths escaping `vaultRealPath`
   * - drops untracked paths that do not exist on disk (e.g. created-then-renamed/deleted)
   * - drops untracked paths matched by `.gitignore` / `.git/info/exclude` via
   *   `git check-ignore -z --stdin` so `git add` never exits 1 on ignored files
   *   (tracked paths are kept even if a later `.gitignore` matches them).
   */
  private async findIgnoredPaths(
    vaultRealPath: string,
    relPaths: readonly string[],
  ): Promise<Set<string>> {
    if (relPaths.length === 0) return new Set();
    const env = await this.buildGitEnv(vaultRealPath);
    return new Promise<Set<string>>((resolve) => {
      const child = spawnSafeGit(
        ['-c', 'core.quotepath=false', 'check-ignore', '-z', '--stdin'],
        { cwd: vaultRealPath, env, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const chunks: Buffer[] = [];
      let settled = false;
      const done = (out: Set<string>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(out);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        done(new Set());
      }, GIT_LOCAL_TIMEOUT_MS);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      child.on('error', () => done(new Set()));
      child.on('close', (code) => {
        if (code === 0) {
          const text = Buffer.concat(chunks).toString('utf8');
          done(new Set(text.split('\0').filter(Boolean)));
        } else {
          // Exit 1 means none ignored; any other error falls back gracefully.
          done(new Set());
        }
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE if git exits early.
      });
      child.stdin?.end(`${relPaths.join('\0')}\0`);
    });
  }

  private async filterStageablePaths(
    vaultRealPath: string,
    relPaths: readonly string[],
    opts?: { allowVaultConfig?: boolean; allowAnnotations?: boolean },
  ): Promise<string[]> {
    const allowVaultConfig = opts?.allowVaultConfig === true;
    const allowAnnotations = opts?.allowAnnotations !== false;
    const normalized = [
      ...new Set(
        relPaths
          .map((p) => p.replace(/\\/g, '/').replace(/^\/+/, ''))
          .filter(
            (p) =>
              p &&
              !isObsidianPath(p) &&
              (!isProtectedWorkspacePath(p) ||
                (allowAnnotations && isAnnotationSidecarOrInkPath(p)) ||
                (allowVaultConfig &&
                  (p === VAULT_CONFIG_REL_PATH || p.startsWith(`${VAULT_CUSTOM_ICONS_DIR}/`)))),
          ),
      ),
    ];
    if (normalized.length === 0) return [];

    const trackedSet = new Set<string>();
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['ls-files', '-z']);
      for (const entry of stdout.split('\0')) {
        if (entry) trackedSet.add(entry);
      }
    } catch {
      // Unborn repo or empty index: no tracked paths yet.
    }

    const trackedCandidates: string[] = [];
    const untrackedCandidates: string[] = [];
    for (const rel of normalized) {
      let abs: string;
      try {
        abs = this.assertContainedRelPath(vaultRealPath, rel);
      } catch {
        continue;
      }
      if (trackedSet.has(rel)) {
        trackedCandidates.push(rel);
      } else if (await pathExists(abs)) {
        untrackedCandidates.push(rel);
      }
    }

    if (untrackedCandidates.length === 0) {
      return trackedCandidates;
    }
    const ignored = await this.findIgnoredPaths(vaultRealPath, untrackedCandidates);
    return [
      ...trackedCandidates,
      ...untrackedCandidates.filter((rel) => !ignored.has(rel)),
    ];
  }

  async commitScopedPaths(
    vaultId: string,
    relPaths: readonly string[],
    message: string,
    heldLockToken?: VaultWriteLockToken,
    opts?: { allowVaultConfig?: boolean; allowAnnotations?: boolean },
  ): Promise<string | null> {
    const existingRow = readNoteVaultSync(this.db, vaultId);
    if (parseConflictJson(existingRow?.conflict_json ?? null)) {
      return null;
    }

    try {
      return await this.runExclusiveOnMainVault(
        vaultId,
        async (vaultRealPath) => {
          if ((await resolveGitDir(vaultRealPath)) === null) {
            return null;
          }
          const interrupted = await this.detectInterruptedGitOp(vaultRealPath);
          if (interrupted) {
            this.logger?.warn(
              { vaultId, interrupted },
              'skipped scoped git commit because interrupted git operation is present',
            );
            return null;
          }
          await ensureWorktreesExcluded(vaultRealPath);

          const stageList = await this.filterStageablePaths(vaultRealPath, relPaths, {
            allowVaultConfig: opts?.allowVaultConfig,
            allowAnnotations: opts?.allowAnnotations,
          });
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
        },
        heldLockToken,
      );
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

  /**
   * Checks `<gitdir>` (supporting both `.git` directories and `.git` gitdir
   * files) for interrupted rebase, merge, cherry-pick, revert, or bisect state.
   */
  async detectInterruptedGitOp(repoRealPath: string): Promise<string | null> {
    const gitDir = await resolveGitDir(repoRealPath);
    if (!gitDir) return null;
    if (await pathExists(path.join(gitDir, 'rebase-merge'))) return 'rebase (.git/rebase-merge)';
    if (await pathExists(path.join(gitDir, 'rebase-apply'))) return 'rebase (.git/rebase-apply)';
    if (await pathExists(path.join(gitDir, 'MERGE_HEAD'))) return 'merge (.git/MERGE_HEAD)';
    if (await pathExists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick (.git/CHERRY_PICK_HEAD)';
    if (await pathExists(path.join(gitDir, 'REVERT_HEAD'))) return 'revert (.git/REVERT_HEAD)';
    if (await pathExists(path.join(gitDir, 'BISECT_LOG'))) return 'bisect (.git/BISECT_LOG)';
    return null;
  }

  private async hasMergeCommitsSince(vaultRealPath: string, upstreamRef: string): Promise<boolean> {
    try {
      const { stdout } = await this.runGit(vaultRealPath, [
        'rev-list',
        '--merges',
        '--count',
        `${upstreamRef}..HEAD`,
      ]);
      return Number(stdout.trim() || 0) > 0;
    } catch {
      return false;
    }
  }

  private persistErrorIfVaultExists(
    vaultId: string,
    existingRow: NoteVaultSyncRow | null,
    errorMessage: string,
    paused: boolean,
    intervalSeconds: number,
  ): VaultSyncStatus {
    this.syncingVaults.delete(vaultId);
    const stillExists = this.docWorkspaces.get(vaultId);
    if (!stillExists || stillExists.kind !== 'notes') {
      return this.rowToStatus(vaultId, existingRow);
    }
    const now = Date.now();
    this.logger?.debug?.({ vaultId, error: errorMessage }, 'notes vault sync failed');
    return this.persistAndEmit(vaultId, {
      vault_id: vaultId,
      paused: paused ? 1 : 0,
      interval_seconds: intervalSeconds,
      state: 'error',
      last_sync_at: existingRow?.last_sync_at ?? null,
      last_attempt_at: now,
      last_error: errorMessage,
      ahead: existingRow?.ahead ?? 0,
      behind: existingRow?.behind ?? 0,
      dirty_count: existingRow?.dirty_count ?? 0,
      remote_name: existingRow?.remote_name ?? null,
      upstream_ref: existingRow?.upstream_ref ?? null,
      conflict_json: null,
      updated_at: now,
    });
  }

  private async executeSync(
    ws: DocWorkspace,
    trigger: SyncTrigger,
    attributions: readonly SyncAttribution[] = [],
  ): Promise<VaultSyncStatus> {
    const vaultId = ws.id;
    let effectiveTrigger: SyncTrigger = trigger;
    let effectiveAttributions: SyncAttribution[] = [...attributions];
    const now = Date.now();
    const existingRow = readNoteVaultSync(this.db, vaultId);
    const paused = (existingRow?.paused ?? 0) === 1;
    const intervalSeconds = existingRow?.interval_seconds ?? DEFAULT_SYNC_INTERVAL_SECONDS;

    // Automatic syncs (including post-capture) respect the Pause toggle.
    if (paused && (trigger === 'interval' || trigger === 'post_turn' || trigger === 'capture')) {
      return this.rowToStatus(vaultId, existingRow);
    }

    let vaultRealPath: string;
    try {
      vaultRealPath = await this.resolveValidatedVaultDir(ws);
    } catch (err) {
      return this.persistErrorIfVaultExists(
        vaultId,
        existingRow,
        err instanceof Error ? err.message : cleanGitError(err),
        paused,
        intervalSeconds,
      );
    }

    if ((await resolveGitDir(vaultRealPath)) === null) {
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
      if (trigger === 'interval' || trigger === 'post_turn' || trigger === 'capture') {
        return this.rowToStatus(vaultId, existingRow);
      }
      const externallyResolved = await this.isConflictResolvedExternally(
        vaultRealPath,
        existingConflict.remoteSha,
      ).catch(() => false);
      if (!externallyResolved) {
        return this.rowToStatus(vaultId, existingRow);
      }
    }

    const deferForOccupancy = (pendingAttrs: readonly SyncAttribution[]): VaultSyncStatus => {
      const prev = this.deferredUntilIdle.get(vaultId);
      this.deferredUntilIdle.set(vaultId, {
        trigger: effectiveTrigger === 'manual' ? 'manual' : (prev?.trigger ?? effectiveTrigger),
        attributions: this.mergeAttributions(prev?.attributions ?? [], pendingAttrs),
      });
      this.syncingVaults.delete(vaultId);
      const waitingStatus = this.rowToStatus(vaultId, readNoteVaultSync(this.db, vaultId) ?? existingRow);
      this.emitSyncStatus(vaultId, waitingStatus);
      return waitingStatus;
    };

    // Never during a turn: fast pre-check before emitting `syncing`.
    if (this.isVaultOccupied(vaultId, vaultRealPath)) {
      return deferForOccupancy(effectiveAttributions);
    }

    const treeKey = treeRootOf(vaultRealPath);
    const runLocalPhase = async <T>(
      fn: () => Promise<T>,
    ): Promise<{ deferred: true } | { deferred: false; value: T }> => {
      if (this.isVaultOccupied(vaultId, vaultRealPath)) {
        return { deferred: true };
      }
      const claimId = `notes-sync:${vaultId}:${crypto.randomBytes(4).toString('hex')}`;
      if (this.runQueue) {
        const grant = this.runQueue.tryAcquire(treeKey, claimId);
        if (!grant.granted) {
          return { deferred: true };
        }
      }
      try {
        return await this.withVaultWriteLock(vaultId, async () => {
          // Re-check inside lock to close any window between `beginTurn` and lock acquisition.
          if (this.isVaultOccupied(vaultId, vaultRealPath)) {
            return { deferred: true } as const;
          }
          const value = await fn();
          return { deferred: false, value } as const;
        });
      } finally {
        this.runQueue?.release(treeKey, claimId);
      }
    };

    // Subsume any deferred sync entry atomically before marking `syncing`: a
    // post-turn sync that cleared occupancy after the turn ended satisfies the
    // deferred trigger too, while preserving any `manual` priority or earlier
    // turn attributions in case Phase 1 has to defer again.
    const pendingDeferred = this.deferredUntilIdle.get(vaultId);
    if (pendingDeferred) {
      this.deferredUntilIdle.delete(vaultId);
      if (pendingDeferred.trigger === 'manual') effectiveTrigger = 'manual';
      effectiveAttributions = this.mergeAttributions(
        pendingDeferred.attributions,
        effectiveAttributions,
      );
    }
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

      // Phase 1 (LOCKED): Guard against interrupted git ops, stage & commit local changes,
      // and check remote availability. Lock is released before network `git fetch`.
      type Phase1Result =
        | { done: true; status: VaultSyncStatus }
        | {
            done: false;
            remoteName: string;
            headBeforePull: string | null;
            gitInfo: Awaited<ReturnType<NotesSyncService['inspectLocalGit']>>;
          };

      const phase1Outcome = await runLocalPhase<Phase1Result>(async () => {
        const interrupted = await this.detectInterruptedGitOp(vaultRealPath);
        if (interrupted) {
          return {
            done: true,
            status: this.persistErrorIfVaultExists(
              vaultId,
              existingRow,
              `Interrupted git ${interrupted} detected in vault; finish or abort it before syncing.`,
              paused,
              intervalSeconds,
            ),
          };
        }

        await ensureWorktreesExcluded(vaultRealPath);
        let gitInfo: Awaited<ReturnType<NotesSyncService['inspectLocalGit']>>;
        try {
          gitInfo = await this.inspectLocalGit(vaultRealPath);
        } catch (err) {
          return {
            done: true,
            status: this.persistErrorIfVaultExists(
              vaultId,
              existingRow,
              cleanGitError(err),
              paused,
              intervalSeconds,
            ),
          };
        }

        if (gitInfo.status.dirtyCount > 0) {
          const pendingTurnAttrs = this.takePendingTurnAttributions(vaultId);
          const phase1Attributions = this.mergeAttributions(effectiveAttributions, pendingTurnAttrs);
          const phase1Trigger =
            pendingTurnAttrs.length > 0 && effectiveAttributions.length === 0
              ? 'post_turn'
              : effectiveTrigger;
          try {
            await this.stageAndCommitDirty(
              vaultId,
              vaultRealPath,
              gitInfo.status,
              phase1Trigger,
              phase1Attributions,
            );
          } catch (err) {
            if (pendingTurnAttrs.length > 0) {
              const cur = this.pendingTurnAttributions.get(vaultId) ?? [];
              this.pendingTurnAttributions.set(vaultId, this.mergeAttributions(pendingTurnAttrs, cur));
            }
            const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
            return {
              done: true,
              status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
            };
          }
          gitInfo = await this.inspectLocalGit(vaultRealPath);
        }

        if (!gitInfo.hasRemote || !gitInfo.remoteName) {
          this.onGitChanged?.(vaultRealPath);
          return {
            done: true,
            status: this.persistAndEmit(vaultId, {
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
            }),
          };
        }

        return {
          done: false,
          remoteName: gitInfo.remoteName,
          headBeforePull: gitInfo.status.headOid,
          gitInfo,
        };
      });

      if (phase1Outcome.deferred) {
        return deferForOccupancy(effectiveAttributions);
      }
      if (phase1Outcome.value.done) {
        return phase1Outcome.value.status;
      }

      const { remoteName, headBeforePull } = phase1Outcome.value;
      let lastGitInfo = phase1Outcome.value.gitInfo;

      // Phase 2 (UNLOCKED): Network `git fetch` (coalesced with any concurrent
      // `pullBeforeCapture`). Neither `withVaultWriteLock` nor `RunQueue` is held
      // during network I/O so slow/blackholed remotes never stall editor saves,
      // note switches, quick captures, or agent turn starts.
      try {
        await this.fetchRemoteCoalesced(vaultId, vaultRealPath, remoteName, GIT_NETWORK_TIMEOUT_MS);
      } catch (err) {
        const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => lastGitInfo);
        return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
      }

      // Phase 3 (LOCKED): Re-verify occupancy, commit any edits (including agent
      // turns that completed during `fetch`), integrate remote commits (`--ff-only`,
      // `merge --no-ff --no-edit`, or `rebase`), reindex if `HEAD` moved, and capture
      // an explicit `<headSha>:refs/heads/<branch>` push plan. Lock is released
      // before network `git push`.
      type Phase3PushPlan = {
        argv: string[];
        setUpstreamBranch: string | null;
      };
      type Phase3Result =
        | { done: true; status: VaultSyncStatus }
        | {
            done: false;
            pushPlan: Phase3PushPlan | null;
            gitInfo: Awaited<ReturnType<NotesSyncService['inspectLocalGit']>>;
          };

      const phase3Outcome = await runLocalPhase<Phase3Result>(async () => {
        const interrupted = await this.detectInterruptedGitOp(vaultRealPath);
        if (interrupted) {
          return {
            done: true,
            status: this.persistErrorIfVaultExists(
              vaultId,
              existingRow,
              `Interrupted git ${interrupted} detected in vault; finish or abort it before syncing.`,
              paused,
              intervalSeconds,
            ),
          };
        }

        let gitInfo = await this.inspectLocalGit(vaultRealPath);
        lastGitInfo = gitInfo;

        // An editor save, quick capture, or agent turn may have completed while
        // `fetch` ran unlocked. Consume any queued/pending agent attributions so
        // turns finishing during `fetch` keep their exact agent author rather than
        // being committed as human edits, while preserving any queued manual
        // "Sync now" follow-up so it still runs a fresh `fetch`.
        if (gitInfo.status.dirtyCount > 0) {
          const pendingFollowUp = this.queuedFollowUp.get(vaultId);
          const followUpAttrs = pendingFollowUp?.attributions ?? [];
          const pendingTurnAttrs = this.takePendingTurnAttributions(vaultId);
          const phase3Attributions = this.mergeAttributions(followUpAttrs, pendingTurnAttrs);
          const phase3Trigger =
            followUpAttrs.length > 0 && pendingFollowUp
              ? pendingFollowUp.trigger
              : pendingTurnAttrs.length > 0
                ? 'post_turn'
                : trigger;
          if (pendingFollowUp && followUpAttrs.length > 0) {
            if (pendingFollowUp.trigger === 'manual') {
              this.queuedFollowUp.set(vaultId, { trigger: 'manual', attributions: [] });
            } else {
              this.queuedFollowUp.delete(vaultId);
            }
          }
          try {
            await this.stageAndCommitDirty(
              vaultId,
              vaultRealPath,
              gitInfo.status,
              phase3Trigger,
              phase3Attributions,
            );
          } catch (err) {
            if (pendingFollowUp && followUpAttrs.length > 0) {
              const cur = this.queuedFollowUp.get(vaultId);
              this.queuedFollowUp.set(vaultId, {
                trigger:
                  cur?.trigger === 'manual' || pendingFollowUp.trigger === 'manual'
                    ? 'manual'
                    : pendingFollowUp.trigger,
                attributions: this.mergeAttributions(followUpAttrs, cur?.attributions ?? []),
              });
            }
            if (pendingTurnAttrs.length > 0) {
              const cur = this.pendingTurnAttributions.get(vaultId) ?? [];
              this.pendingTurnAttributions.set(vaultId, this.mergeAttributions(pendingTurnAttrs, cur));
            }
            const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
            return {
              done: true,
              status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
            };
          }
          gitInfo = await this.inspectLocalGit(vaultRealPath);
          lastGitInfo = gitInfo;
        }

        const upstreamRef =
          gitInfo.upstreamRef ??
          (gitInfo.status.branch &&
          (await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${gitInfo.status.branch}`))
            ? `${remoteName}/${gitInfo.status.branch}`
            : null);

        const gitDir = await resolveGitDir(vaultRealPath);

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
                return {
                  done: true,
                  status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
                };
              }
            } else if (gitInfo.status.headOid === null) {
              // Unborn local branch with existing remote branch: fast-forward checkout.
              try {
                await this.runGit(vaultRealPath, ['merge', '--ff-only', upstreamRef]);
              } catch (err) {
                const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
                return {
                  done: true,
                  status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
                };
              }
            } else {
              const localHeadSha = gitInfo.status.headOid;
              const remoteSha = await this.revParse(vaultRealPath, upstreamRef);
              const baseSha = remoteSha
                ? await this.mergeBase(vaultRealPath, localHeadSha, remoteSha)
                : null;
              const hasLocalMerges = await this.hasMergeCommitsSince(vaultRealPath, upstreamRef);

              if (hasLocalMerges) {
                // Unpushed local history contains a merge commit (e.g. a prior conflict resolution
                // or worktree merge). Plain `git rebase` would flatten the merge commit and replay
                // the already-resolved conflict; use `git merge --no-ff --no-edit` (bypassing any
                // global `merge.ff=only`) to apply only the new upstream delta on top of the
                // resolved state.
                const identityArgs = await this.humanGitIdentityArgs(vaultRealPath);
                try {
                  await this.runGit(vaultRealPath, [...identityArgs, 'merge', '--no-ff', '--no-edit', upstreamRef]);
                } catch (err) {
                  const inMerge = gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD')));
                  const unmerged = inMerge ? await this.listUnmergedPaths(vaultRealPath) : [];
                  if (inMerge && unmerged.length > 0 && remoteSha) {
                    const sortedPaths = [...unmerged].sort();
                    let autoMerged = await this.tryAutoMergeDailyCaptureConflict(
                      vaultId,
                      vaultRealPath,
                      gitDir,
                      'merge',
                      sortedPaths,
                      localHeadSha,
                      remoteSha,
                      baseSha,
                    );
                    if (!autoMerged) {
                      autoMerged = await this.tryAutoMergeAnnotationSidecarConflicts(
                        vaultId,
                        vaultRealPath,
                        gitDir,
                        'merge',
                        sortedPaths,
                        localHeadSha,
                        remoteSha,
                        baseSha,
                      );
                    }
                    if (!autoMerged) {
                      const conflictFiles = await this.classifyConflictFiles(
                        vaultRealPath,
                        sortedPaths,
                        localHeadSha,
                        remoteSha,
                        baseSha,
                      );
                      await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);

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
                      return {
                        done: true,
                        status: this.persistAndEmit(vaultId, {
                          vault_id: vaultId,
                          paused: 1,
                          interval_seconds: intervalSeconds,
                          state: 'conflict',
                          last_sync_at: existingRow?.last_sync_at ?? null,
                          last_attempt_at: Date.now(),
                          last_error: `Sync conflict in ${conflictFiles.length} ${conflictFiles.length === 1 ? 'file' : 'files'}; merge aborted and sync paused.`,
                          ahead: ab.ahead,
                          behind: ab.behind,
                          dirty_count: afterAbort.status.dirtyCount,
                          remote_name: remoteName,
                          upstream_ref: upstreamRef,
                          conflict_json: JSON.stringify(conflictSummary),
                          updated_at: Date.now(),
                        }),
                      };
                    }
                  } else {
                    if (inMerge) {
                      await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
                    }
                    const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
                    return {
                      done: true,
                      status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
                    };
                  }
                }
              } else {
                // Linear divergence: run `git rebase <upstreamRef>`; on conflict, capture both sides and abort.
                const identityArgs = await this.humanGitIdentityArgs(vaultRealPath);
                try {
                  await this.runGit(vaultRealPath, [...identityArgs, 'rebase', upstreamRef]);
                } catch (err) {
                  const inRebase =
                    gitDir !== null &&
                    ((await pathExists(path.join(gitDir, 'rebase-merge'))) ||
                      (await pathExists(path.join(gitDir, 'rebase-apply'))));
                  const unmerged = inRebase ? await this.listUnmergedPaths(vaultRealPath) : [];

                  if (inRebase && unmerged.length > 0 && remoteSha) {
                    const extraPaths = await this.detectMergeTreeConflicts(
                      vaultRealPath,
                      localHeadSha,
                      remoteSha,
                    );
                    const allPaths = [...new Set([...unmerged, ...extraPaths])].sort();
                    let autoMerged = await this.tryAutoMergeDailyCaptureConflict(
                      vaultId,
                      vaultRealPath,
                      gitDir,
                      'rebase',
                      allPaths,
                      localHeadSha,
                      remoteSha,
                      baseSha,
                    );
                    if (!autoMerged) {
                      autoMerged = await this.tryAutoMergeAnnotationSidecarConflicts(
                        vaultId,
                        vaultRealPath,
                        gitDir,
                        'rebase',
                        allPaths,
                        localHeadSha,
                        remoteSha,
                        baseSha,
                      );
                    }
                    if (!autoMerged) {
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
                      return {
                        done: true,
                        status: this.persistAndEmit(vaultId, {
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
                        }),
                      };
                    }
                  } else {
                    if (inRebase) {
                      await this.runGit(vaultRealPath, ['rebase', '--abort']).catch(() => undefined);
                    }
                    const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => gitInfo);
                    return {
                      done: true,
                      status: this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds),
                    };
                  }
                }
              }
            }
          }
        }

        gitInfo = await this.inspectLocalGit(vaultRealPath);
        lastGitInfo = gitInfo;
        const headAfterPull = gitInfo.status.headOid;
        if (headAfterPull && headAfterPull !== headBeforePull) {
          await this.docWorkspaces.rescanAndRetryWatcher(vaultId).catch(() => undefined);
          this.onAnnotationsSynced?.(vaultId);
        }

        let pushPlan: Phase3PushPlan | null = null;
        if (gitInfo.status.headOid !== null) {
          const branch = gitInfo.status.branch;
          if (!branch) {
            return {
              done: true,
              status: this.persistError(
                vaultId,
                existingRow,
                gitInfo,
                'Vault is in detached HEAD state; check out a branch before pushing.',
                paused,
                intervalSeconds,
              ),
            };
          }
          const headSha = gitInfo.status.headOid;
          const effectiveUpstream =
            gitInfo.upstreamRef ??
            ((await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${branch}`))
              ? `${remoteName}/${branch}`
              : null);

          const needsUpstream = !gitInfo.status.hasUpstream;
          const ab = effectiveUpstream
            ? await this.computeAheadBehind(vaultRealPath, headSha, effectiveUpstream)
            : { ahead: 1, behind: 0 };

          if (ab.ahead > 0 || needsUpstream) {
            // Capture the exact commit SHA and destination branch ref inside locked
            // Phase 3 (preferring the configured upstream merge ref so e.g. local
            // `main` tracking `origin/master` pushes to `refs/heads/master`) and push
            // an explicit `<headSha>:<destRef>` refspec (never bare `HEAD`) so an
            // unlocked Phase 4 push cannot push a different branch if a session runs
            // `git checkout -b other` concurrently.
            const destRef = await this.resolvePushDestRef(
              vaultRealPath,
              branch,
              gitInfo.status.hasUpstream,
            );
            pushPlan = {
              argv: ['push', remoteName, `${headSha}:${destRef}`],
              setUpstreamBranch: needsUpstream ? branch : null,
            };
          }
        }

        return { done: false, pushPlan, gitInfo };
      });

      if (phase3Outcome.deferred) {
        // Phase 1 already committed `attributions`; defer remaining pull/push until idle.
        return deferForOccupancy([]);
      }
      if (phase3Outcome.value.done) {
        return phase3Outcome.value.status;
      }

      // Phase 4 (UNLOCKED): Push exact SHA to explicit main branch refspec (never force-push,
      // never bare `HEAD`, never push worktree branches).
      if (phase3Outcome.value.pushPlan) {
        const { argv: pushArgv, setUpstreamBranch } = phase3Outcome.value.pushPlan;
        try {
          await this.runSafeGitPush(vaultRealPath, pushArgv);
        } catch (err) {
          const refreshed = await this.inspectLocalGit(vaultRealPath).catch(() => lastGitInfo);
          return this.persistError(vaultId, existingRow, refreshed, cleanGitError(err), paused, intervalSeconds);
        }
        if (setUpstreamBranch) {
          // Set upstream tracking explicitly on `setUpstreamBranch` (never implicit `HEAD`).
          await this.runGit(vaultRealPath, [
            'branch',
            '--set-upstream-to',
            `${remoteName}/${setUpstreamBranch}`,
            setUpstreamBranch,
          ]).catch(() => undefined);
        }
      }

      // Phase 5: Refresh final counts and persist success.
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
    } catch (err) {
      return this.persistErrorIfVaultExists(
        vaultId,
        existingRow,
        cleanGitError(err),
        paused,
        intervalSeconds,
      );
    } finally {
      this.syncingVaults.delete(vaultId);
    }
  }

  /**
   * Returns true when `relPath` on disk has the exact SHA-256 of the latest
   * `doc_file_versions` row recorded by `actor = 'user'`, proving the dirty
   * bytes came from the human Notes editor rather than a coding agent.
   */
  private async isHumanUiEditedDirtyFile(
    vaultId: string,
    vaultRealPath: string,
    relPath: string,
  ): Promise<boolean> {
    try {
      const latest = this.db
        .prepare(
          `SELECT sha256, actor
             FROM doc_file_versions
            WHERE workspace_id = ? AND rel_path = ?
            ORDER BY created_at DESC
            LIMIT 1`,
        )
        .get(vaultId, relPath) as { sha256: string; actor: string } | undefined;
      if (!latest || latest.actor !== 'user') return false;
      const abs = this.assertContainedRelPath(vaultRealPath, relPath);
      const buf = await fsp.readFile(abs);
      const digest = crypto.createHash('sha256').update(buf).digest('hex');
      return digest === latest.sha256;
    } catch {
      return false;
    }
  }

  private async stageAndCommitDirty(
    vaultId: string,
    vaultRealPath: string,
    status: DetailedGitStatus,
    trigger: SyncTrigger,
    attributions: readonly SyncAttribution[],
  ): Promise<void> {
    const pocketAttributions = attributions.filter(
      (a): a is Extract<SyncAttribution, { kind: 'pocket_agent' }> => a.kind === 'pocket_agent',
    );
    const codingAttributions = attributions.filter(
      (a): a is Extract<SyncAttribution, { kind: 'coding_agent' }> => a.kind === 'coding_agent',
    );

    // 1. Commit Pocket Agent turns first:
    // - If explicit `changedFiles` is provided and non-empty, stage only filtered paths
    //   (dropping deleted-untracked, protected, `.obsidian/`, and gitignored paths).
    // - If explicit `changedFiles` is empty (`[]`), skip agent commit so unrelated dirty
    //   files fall through to step 3 under human identity.
    // - If `changedFiles` is undefined (legacy/manual callers), separate human UI edits
    //   so UI saves are not misattributed to Pocket Agent.
    for (const pa of pocketAttributions) {
      const authorName = `Pocket Agent (${pa.agentName})`;
      const authorEmail = await this.resolveAgentEmail(vaultRealPath);
      const msg = `Notes update by Pocket Agent (${pa.agentName}) (chat ${pa.chatId})`;

      if (pa.changedFiles !== undefined) {
        if (pa.changedFiles.length === 0) continue;
        const stageList = await this.filterStageablePaths(vaultRealPath, pa.changedFiles);
        if (stageList.length > 0) {
          await this.runGit(vaultRealPath, ['add', '-A', '--', ...stageList]);
          if (await this.hasStagedChanges(vaultRealPath)) {
            await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
          }
        }
      } else {
        const cur = await this.inspectLocalGit(vaultRealPath);
        const agentPaths: string[] = [];
        for (const p of cur.status.dirtyPaths) {
          if (!(await this.isHumanUiEditedDirtyFile(vaultId, vaultRealPath, p))) {
            agentPaths.push(p);
          }
        }
        const stageList = await this.filterStageablePaths(vaultRealPath, agentPaths);
        if (stageList.length > 0) {
          await this.runGit(vaultRealPath, ['add', '-A', '--', ...stageList]);
          if (await this.hasStagedChanges(vaultRealPath)) {
            await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
          }
        }
      }
    }

    // 2. Commit coding-agent turns, separating any dirty files proven to be human UI saves
    // so human edits are not misattributed to the coding agent.
    if (codingAttributions.length > 0) {
      const afterPocket = await this.inspectLocalGit(vaultRealPath);
      if (afterPocket.status.dirtyCount > 0) {
        const agentPaths: string[] = [];
        for (const p of afterPocket.status.dirtyPaths) {
          if (!(await this.isHumanUiEditedDirtyFile(vaultId, vaultRealPath, p))) {
            agentPaths.push(p);
          }
        }

        const primary = codingAttributions[0]!;
        const authorName =
          codingAttributions.length === 1
            ? `${primary.agentId} via PocketAgent`
            : `${codingAttributions.map((a) => a.agentId).join(' + ')} via PocketAgent`;
        const authorEmail = await this.resolveAgentEmail(vaultRealPath);
        const msg =
          codingAttributions.length === 1
            ? `Notes update by ${primary.agentDisplayName} (session ${primary.sessionId})`
            : `Notes update by ${codingAttributions.map((a) => `${a.agentDisplayName} (session ${a.sessionId})`).join(', ')}`;

        const stageAgent = await this.filterStageablePaths(vaultRealPath, agentPaths);
        if (stageAgent.length > 0) {
          await this.runGit(vaultRealPath, ['add', '-A', '--', ...stageAgent]);
          if (await this.hasStagedChanges(vaultRealPath)) {
            await this.commitChanges(vaultRealPath, msg, { name: authorName, email: authorEmail });
          }
        }
      }
    }

    // 3. Commit any remaining dirty changes under the human git identity (with Docker fallback).
    const remaining = await this.inspectLocalGit(vaultRealPath);
    if (remaining.status.dirtyCount > 0) {
      await this.runGit(vaultRealPath, ['add', '-A']);
      if (await this.hasStagedChanges(vaultRealPath)) {
        const count = remaining.status.dirtyCount || status.dirtyCount;
        await this.commitChanges(
          vaultRealPath,
          `Vault sync (${trigger}): ${count} ${count === 1 ? 'change' : 'changes'}`,
        );
      }
    }
  }

  /**
   * Resolves the configured git user identity, falling back to
   * `PocketAgent <pocketagent@localhost>` when unset (e.g. default Docker containers)
   * so human commits, conflict merges, and worktree merges never fail with
   * "unable to auto-detect email address".
   */
  async resolveHumanIdentity(vaultRealPath: string): Promise<{ name: string; email: string }> {
    let name = '';
    let email = '';
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['config', '--get', 'user.name']);
      name = stdout.trim();
    } catch {
      // Unset.
    }
    try {
      const { stdout } = await this.runGit(vaultRealPath, ['config', '--get', 'user.email']);
      email = stdout.trim();
    } catch {
      // Unset.
    }
    return {
      name: name || 'PocketAgent',
      email: email || 'pocketagent@localhost',
    };
  }

  /** Returns `-c user.name=... -c user.email=...` args using configured identity or Docker fallback. */
  async humanGitIdentityArgs(vaultRealPath: string): Promise<string[]> {
    const id = await this.resolveHumanIdentity(vaultRealPath);
    return ['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`];
  }

  private async commitChanges(
    vaultRealPath: string,
    message: string,
    agentIdentity?: { name: string; email: string },
  ): Promise<void> {
    const identity = agentIdentity ?? (await this.resolveHumanIdentity(vaultRealPath));
    await this.runGit(vaultRealPath, [
      '-c',
      `user.name=${identity.name}`,
      '-c',
      `user.email=${identity.email}`,
      'commit',
      '-m',
      message,
    ]);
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

    // When a remote is configured but the branch has no tracking upstream yet
    // (e.g. after a failed first `push -u`), `git status --porcelain=2` omits
    // `# branch.ab`, so compute ahead/behind explicitly rather than reporting 0/0.
    if (!status.hasUpstream && status.headOid !== null && remoteName !== null) {
      const candidateRef =
        status.branch && (await this.refExists(vaultRealPath, `refs/remotes/${remoteName}/${status.branch}`))
          ? `${remoteName}/${status.branch}`
          : null;
      if (candidateRef) {
        const ab = await this.computeAheadBehind(vaultRealPath, status.headOid, candidateRef);
        status.ahead = ab.ahead;
        status.behind = ab.behind;
      } else {
        try {
          const { stdout: countOut } = await this.runGit(vaultRealPath, ['rev-list', '--count', 'HEAD']);
          status.ahead = Number(countOut.trim() || 0);
        } catch {
          // Leave as 0.
        }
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

  /**
   * PA-195 (Notes 8): Walks the persisted `note_captures` SHA-256 chain
   * backwards from `localSha256` to prove that EVERY byte change on `relPath`
   * since `baseSha256` (or since local creation when `baseSha256 === null`) came
   * exclusively from daily quick-capture appends. Any manual/agent edit breaks
   * the chain and returns `null`, preserving PA-190's no-auto-resolve invariant.
   */
  private resolveDailyCaptureBlockChain(
    vaultId: string,
    relPath: string,
    localSha256: string,
    baseSha256: string | null,
  ): { blocks: TimestampedCaptureBlock[]; localTemplatePrefix: string | null } | null {
    const rows = listDailyNoteCapturesForPath(this.db, vaultId, relPath, 64);
    if (rows.length === 0) return null;

    const byNextSha = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (!byNextSha.has(row.next_content_sha256)) {
        byNextSha.set(row.next_content_sha256, row);
      }
    }

    const blocksReversed: TimestampedCaptureBlock[] = [];
    const visited = new Set<string>();
    let cursor: string | null = localSha256;

    for (let steps = 0; steps < 32 && cursor !== null; steps++) {
      if (visited.has(cursor)) return null;
      visited.add(cursor);

      const row = byNextSha.get(cursor);
      if (!row || !row.capture_block_json) return null;

      let block: TimestampedCaptureBlock;
      let templatePrefix: string | null = null;
      try {
        const parsed = JSON.parse(row.capture_block_json) as TimestampedCaptureBlock & {
          templatePrefix?: unknown;
        };
        if (!parsed || typeof parsed.timestampLabel !== 'string' || typeof parsed.text !== 'string') {
          return null;
        }
        block = {
          timestampLabel: parsed.timestampLabel,
          text: parsed.text,
          ...(Array.isArray(parsed.embedLines) ? { embedLines: parsed.embedLines } : {}),
        };
        if (typeof parsed.templatePrefix === 'string') {
          templatePrefix = parsed.templatePrefix;
        }
      } catch {
        return null;
      }

      blocksReversed.push(block);

      if (baseSha256 === null) {
        if (row.created_locally === 1 && row.prev_content_sha256 === null) {
          return {
            blocks: blocksReversed.reverse(),
            localTemplatePrefix: templatePrefix,
          };
        }
        cursor = row.prev_content_sha256;
        continue;
      }

      if (row.prev_content_sha256 === baseSha256) {
        return { blocks: blocksReversed.reverse(), localTemplatePrefix: null };
      }
      cursor = row.prev_content_sha256;
    }

    return null;
  }

  /**
   * PA-195 (Notes 8): Narrow, provably lossless fallback when pre-capture pull
   * could not prevent a remote daily-note conflict (e.g. offline capture or
   * desktop pushed concurrently). Auto-merges ONLY when:
   * - Exactly one path conflicted (`allPaths.length === 1`), is non-binary,
   *   strictly valid UTF-8 (no silent U+FFFD replacement), and non-protected, AND
   * - `resolveDailyCaptureBlockChain` cryptographically verifies via SHA-256
   *   that local's entire delta on `relPath` consists solely of quick-capture
   *   block(s) (add/add or modify/modify with zero manual/agent edits), AND
   * - On add/add (`baseSha256 === null`), any non-empty local expanded template
   *   prefix is already matched verbatim at the start of `remoteText` so
   *   differing local template bytes (e.g. `{{time}}` or divergent templates)
   *   are never silently discarded.
   *
   * Appends the captured block(s) onto `remoteSha`'s version under
   * `DocWorkspaceService.withFileMutationLock` and records a clean 2-parent
   * merge commit (never force-pushing). Returns `false` on any mismatch or
   * unexpected error so PA-190's normal conflict-pause path runs instead.
   */
  private async tryAutoMergeDailyCaptureConflict(
    vaultId: string,
    vaultRealPath: string,
    gitDir: string | null,
    inProgressOp: 'rebase' | 'merge',
    allPaths: readonly string[],
    localHeadSha: string,
    remoteSha: string,
    baseSha: string | null,
  ): Promise<boolean> {
    if (allPaths.length !== 1) return false;
    const relPath = allPaths[0]!;
    if (isObsidianPath(relPath) || isProtectedWorkspacePath(relPath)) return false;

    const localBuf = await this.readGitBlob(vaultRealPath, localHeadSha, relPath);
    const remoteBuf = await this.readGitBlob(vaultRealPath, remoteSha, relPath);
    if (localBuf === null || remoteBuf === null) return false;
    if (isBinaryBuffer(localBuf) || isBinaryBuffer(remoteBuf)) return false;

    // Refuse invalid UTF-8 byte sequences (e.g. Latin-1 / arbitrary bytes without
    // NUL) so `toString('utf8')` + `writeFile` can never corrupt bytes into U+FFFD.
    const localText = localBuf.toString('utf8');
    const remoteText = remoteBuf.toString('utf8');
    if (
      !Buffer.from(localText, 'utf8').equals(localBuf) ||
      !Buffer.from(remoteText, 'utf8').equals(remoteBuf)
    ) {
      return false;
    }

    const baseBuf = baseSha ? await this.readGitBlob(vaultRealPath, baseSha, relPath) : null;
    const localSha256 = crypto.createHash('sha256').update(localBuf).digest('hex');
    const baseSha256 = baseBuf ? crypto.createHash('sha256').update(baseBuf).digest('hex') : null;

    const chain = this.resolveDailyCaptureBlockChain(vaultId, relPath, localSha256, baseSha256);
    if (!chain || chain.blocks.length === 0) return false;

    // On add/add, verify that discarding local's template header cannot lose any
    // differing template bytes (including CRLF vs LF, BOM, or trailing blank
    // lines): every raw byte of any non-empty local template prefix must already
    // appear verbatim at the start of `remoteText`.
    if (baseSha256 === null) {
      if (chain.localTemplatePrefix !== null) {
        const localTpl = chain.localTemplatePrefix;
        if (localTpl.length > 0) {
          const endsWithLineBreak = localTpl.endsWith('\n') || localTpl.endsWith('\r');
          const prefixMatches = endsWithLineBreak
            ? remoteText.startsWith(localTpl)
            : remoteText === localTpl ||
              remoteText.startsWith(`${localTpl}\n`) ||
              remoteText.startsWith(`${localTpl}\r\n`);
          if (!prefixMatches) {
            return false;
          }
        }
      } else {
        // Legacy or untemplated row: prove local contained ONLY the bare blocks
        // with no unrecorded template prefix.
        let bareBlocks = '';
        for (const block of chain.blocks) {
          bareBlocks = appendTimestampedCapture(bareBlocks, block);
        }
        if (localText !== bareBlocks) {
          return false;
        }
      }
    }

    let mergedContent = remoteText;
    for (const block of chain.blocks) {
      mergedContent = appendTimestampedCapture(mergedContent, block);
    }

    // Abort the failed rebase/merge back to clean `localHeadSha`, then record a
    // clean 2-parent merge commit with `remoteSha` applying the lossless result.
    await this.runGit(vaultRealPath, [inProgressOp, '--abort']).catch(() => undefined);

    const identityArgs = await this.humanGitIdentityArgs(vaultRealPath);
    let mergeStarted = false;
    try {
      try {
        await this.runGit(vaultRealPath, [...identityArgs, 'merge', '--no-commit', '--no-ff', remoteSha]);
        mergeStarted = true;
      } catch {
        mergeStarted = gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD')));
        if (!mergeStarted) {
          return false;
        }
      }

      const abs = this.assertContainedRelPath(vaultRealPath, relPath);
      await this.docWorkspaces.withFileMutationLock(abs, vaultId, async () => {
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, mergedContent, 'utf8');
      });
      await this.runGit(vaultRealPath, ['add', '--', relPath]);

      const remaining = await this.listUnmergedPaths(vaultRealPath);
      if (remaining.length > 0) {
        await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
        return false;
      }

      await this.commitChanges(
        vaultRealPath,
        'Vault sync: merge remote daily note with quick capture',
      );
      this.logger?.info?.(
        { vaultId, relPath, blocksMerged: chain.blocks.length },
        'auto-merged lossless daily quick-capture conflict with remote',
      );
      return true;
    } catch (err) {
      if (mergeStarted || (gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD'))))) {
        await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
      }
      this.logger?.debug?.(
        { err: cleanGitError(err), vaultId, relPath },
        'daily quick-capture auto-merge fell back to manual conflict resolution',
      );
      return false;
    }
  }

  /**
   * PA-281 / PA-296 / PA-300: Documented exception to "sync never auto-resolves
   * conflicts" (alongside PA-195's `tryAutoMergeDailyCaptureConflict`).
   *
   * Auto-merges ONLY when EVERY conflicted path is:
   * - a valid annotation sidecar (`.annotations/<note>.json`),
   * - an annotation ink file (`.annotations/<note>.ink/<id>.json`),
   * - an ink notebook page file (`<notebook>.ink/page-NNNN.json`, `<dateKey>.json`,
   *   or `p_<id>.json`, PA-296 / PA-300), OR
   * - an ink notebook manifest (`<notebook>.ink.md`, PA-300).
   *
   * Any conflict touching even a single other path (e.g. a regular `.md` note or
   * non-page `.json`) returns `false` immediately so PA-190's conflict-pause runs
   * unchanged (no partial auto-merge).
   *
   * For each conflicted ink notebook page: parses ours/theirs/base, unions
   * strokes/stickers/text boxes and tombstones by `id`, resolves same-`id`
   * conflicts by newer `updatedAt` / `deletedAt` (with deterministic tie-break),
   * respects tombstone compaction, and enforces stroke/byte caps. Invalid JSON,
   * newer schema version, or cap overflow on ANY side falls back immediately to
   * PA-190's conflict pause.
   *
   * For each conflicted `.ink.md` manifest: runs a strict field-wise 3-way merge
   * across every frontmatter field (`pa-ink-notebook`, `pa-ink-notebook-min`,
   * `datesConfirmed`, `pageDates` per page key, `regionOverrides` per page key,
   * `background`, comments, and unrecognised custom keys) and user Markdown prose
   * outside `<!-- pa-ink-pages:start/end -->`. Declines immediately (falling back
   * to PA-190's conflict pause) on any same-field conflict, non-paper background
   * divergence, conflicting paper page reorder or delete-vs-modify, user prose
   * conflict, or recognized-text index block that cannot be rebuilt purely from
   * `.ink/*.json`. When the auto-generated index block differs (or page order /
   * `pageDates` / companion pages changed), deterministically rebuilds the index
   * block from the post-merge `.ink/*.json` page blobs BEFORE aborting the
   * in-progress rebase/merge.
   */
  private async tryAutoMergeAnnotationSidecarConflicts(
    vaultId: string,
    vaultRealPath: string,
    gitDir: string | null,
    inProgressOp: 'rebase' | 'merge',
    allPaths: readonly string[],
    localHeadSha: string,
    remoteSha: string,
    baseSha: string | null,
  ): Promise<boolean> {
    if (allPaths.length === 0) return false;
    if (
      !allPaths.every(
        (p) => isAnnotationSidecarOrInkPath(p) || isInkNotebookPageJsonPath(p) || isInkNotebookPath(p),
      )
    ) {
      return false;
    }

    const mergedPayloads = new Map<string, string>();
    const absPaths: string[] = [];
    const mergedNotebookPagePaths: string[] = [];
    let mergedAnnotationCount = 0;

    // Process non-manifest files (especially `.ink/*.json` pages) BEFORE `.ink.md`
    // manifests so index-block rebuilds can read freshly merged page JSONs.
    const orderedPaths = [
      ...allPaths.filter((p) => !isInkNotebookPath(p)),
      ...allPaths.filter((p) => isInkNotebookPath(p)),
    ];

    for (const relPath of orderedPaths) {
      let abs: string;
      try {
        abs = this.assertContainedRelPath(vaultRealPath, relPath);
      } catch {
        return false;
      }

      const localBuf = await this.readGitBlob(vaultRealPath, localHeadSha, relPath);
      const remoteBuf = await this.readGitBlob(vaultRealPath, remoteSha, relPath);
      const baseBuf = baseSha ? await this.readGitBlob(vaultRealPath, baseSha, relPath) : null;

      if (localBuf === null || remoteBuf === null) return false;
      if (isBinaryBuffer(localBuf) || isBinaryBuffer(remoteBuf)) return false;
      if (baseBuf !== null && isBinaryBuffer(baseBuf)) return false;

      const oursRaw = localBuf.toString('utf8');
      const theirsRaw = remoteBuf.toString('utf8');
      const baseRaw = baseBuf !== null ? baseBuf.toString('utf8') : null;

      if (
        !Buffer.from(oursRaw, 'utf8').equals(localBuf) ||
        !Buffer.from(theirsRaw, 'utf8').equals(remoteBuf) ||
        (baseBuf !== null && baseRaw !== null && !Buffer.from(baseRaw, 'utf8').equals(baseBuf))
      ) {
        return false;
      }

      if (isAnnotationSidecarJsonPath(relPath)) {
        const noteRelPath = noteRelPathFromSidecarPath(relPath);
        if (!noteRelPath) return false;
        const merged = mergeAnnotationSidecars({
          oursRaw,
          theirsRaw,
          baseRaw,
          noteRelPath,
          nowMs: Date.now(),
        });
        if (!merged.ok) {
          this.logger?.debug?.(
            { vaultId, relPath, reason: merged.reason },
            'annotation sidecar auto-merge declined; falling back to conflict pause',
          );
          return false;
        }
        mergedPayloads.set(relPath, merged.serialized);
        absPaths.push(abs);
        mergedAnnotationCount += 1;
      } else if (isAnnotationInkJsonPath(relPath)) {
        const merged = mergeAnnotationInkFiles({ oursRaw, theirsRaw });
        if (!merged.ok) {
          this.logger?.debug?.(
            { vaultId, relPath, reason: merged.reason },
            'annotation ink auto-merge declined; falling back to conflict pause',
          );
          return false;
        }
        mergedPayloads.set(relPath, merged.serialized);
        absPaths.push(abs);
        mergedAnnotationCount += 1;
      } else if (isInkNotebookPageJsonPath(relPath)) {
        const parsedPath = parseInkNotebookPageRelPath(relPath);
        if (!parsedPath) return false;
        const merged = mergeInkNotebookPages({
          oursRaw,
          theirsRaw,
          baseRaw,
          nowMs: Date.now(),
        });
        const keyMatches = parsedPath.pageKey
          ? merged.ok && merged.page.pageKey === parsedPath.pageKey
          : merged.ok && merged.page.page === parsedPath.page;
        if (!merged.ok || !keyMatches) {
          this.logger?.debug?.(
            {
              vaultId,
              relPath,
              reason: merged.ok ? 'page_number_path_mismatch' : merged.reason,
            },
            'ink notebook page auto-merge declined; falling back to conflict pause',
          );
          return false;
        }
        mergedPayloads.set(relPath, merged.serialized);
        absPaths.push(abs);
        mergedNotebookPagePaths.push(relPath);
      } else if (isInkNotebookPath(relPath)) {
        const inkDirPrefix = `${inkNotebookDirRelPath(relPath).toLowerCase()}/`;
        const hasMergedCompanionPage = [...mergedPayloads.keys()].some((k) =>
          k.toLowerCase().startsWith(inkDirPrefix),
        );
        const merged = mergeInkNotebookManifests({
          oursRaw,
          theirsRaw,
          baseRaw,
          allowRebuildManagedIndex: true,
          forceRebuildManagedIndex: hasMergedCompanionPage,
        });
        if (!merged.ok) {
          this.logger?.debug?.(
            { vaultId, relPath, reason: merged.reason },
            'ink notebook manifest auto-merge declined; falling back to conflict pause',
          );
          return false;
        }
        let finalSerialized = merged.serialized;
        if (merged.needsIndexRebuild) {
          const rebuilt = await this.rebuildMergedNotebookIndexBlock(
            vaultRealPath,
            relPath,
            merged.serialized,
            merged.metadata,
            localHeadSha,
            remoteSha,
            baseSha,
            mergedPayloads,
          );
          if (rebuilt === null) {
            this.logger?.debug?.(
              { vaultId, relPath, reason: 'managed_index_rebuild_failed' },
              'ink notebook manifest index rebuild declined; falling back to conflict pause',
            );
            return false;
          }
          finalSerialized = rebuilt;
        }
        mergedPayloads.set(relPath, finalSerialized);
        absPaths.push(abs);
        mergedNotebookPagePaths.push(relPath);
      } else {
        return false;
      }
    }

    // Abort the failed rebase/merge back to clean `localHeadSha`, then record a
    // clean 2-parent merge commit with `remoteSha` applying the merged files.
    await this.runGit(vaultRealPath, [inProgressOp, '--abort']).catch(() => undefined);

    const identityArgs = await this.humanGitIdentityArgs(vaultRealPath);
    let mergeStarted = false;
    try {
      try {
        await this.runGit(vaultRealPath, [...identityArgs, 'merge', '--no-commit', '--no-ff', remoteSha]);
        mergeStarted = true;
      } catch {
        mergeStarted = gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD')));
        if (!mergeStarted) {
          return false;
        }
      }

      const actualUnmerged = await this.listUnmergedPaths(vaultRealPath);
      if (actualUnmerged.some((p) => !mergedPayloads.has(p))) {
        await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
        return false;
      }

      await this.docWorkspaces.withFileMutationLocks(absPaths, vaultId, async () => {
        for (const [relPath, serialized] of mergedPayloads) {
          const abs = this.assertContainedRelPath(vaultRealPath, relPath);
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          const tmp = `${abs}.merge.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
          try {
            await fsp.writeFile(tmp, serialized, 'utf8');
            await fsp.rename(tmp, abs);
          } catch (ioErr) {
            await fsp.rm(tmp, { force: true }).catch(() => undefined);
            throw ioErr;
          }
        }
      });

      await this.runGit(vaultRealPath, ['add', '--', ...mergedPayloads.keys()]);

      const remaining = await this.listUnmergedPaths(vaultRealPath);
      if (remaining.length > 0) {
        await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
        return false;
      }

      const mergeLabel =
        mergedNotebookPagePaths.length > 0 && mergedAnnotationCount === 0
          ? `ink notebook ${mergedNotebookPagePaths.length === 1 ? 'page' : 'pages'}`
          : mergedAnnotationCount > 0 && mergedNotebookPagePaths.length === 0
            ? `annotation ${mergedAnnotationCount === 1 ? 'sidecar' : 'sidecars'}`
            : 'annotation sidecars and ink pages';
      await this.commitChanges(
        vaultRealPath,
        `Vault sync: merge ${mergeLabel} (${mergedPayloads.size} ${mergedPayloads.size === 1 ? 'file' : 'files'})`,
      );
      if (mergedAnnotationCount > 0) {
        this.onAnnotationsSynced?.(vaultId);
      }
      if (mergedNotebookPagePaths.length > 0) {
        void this.docWorkspaces.scheduleScan(vaultId, new Set(mergedNotebookPagePaths));
      }
      this.logger?.info?.(
        {
          vaultId,
          mergedCount: mergedPayloads.size,
          annotationCount: mergedAnnotationCount,
          notebookPageCount: mergedNotebookPagePaths.length,
        },
        'auto-merged sidecar/ink page conflict with remote',
      );
      return true;
    } catch (err) {
      if (mergeStarted || (gitDir !== null && (await pathExists(path.join(gitDir, 'MERGE_HEAD'))))) {
        await this.runGit(vaultRealPath, ['merge', '--abort']).catch(() => undefined);
      }
      this.logger?.debug?.(
        { err: cleanGitError(err), vaultId },
        'annotation sidecar auto-merge fell back to manual conflict resolution',
      );
      return false;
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

  /**
   * Lists direct blob entries inside `dirRelPath` at git `ref`, returning a map
   * of `relPath -> blobOid`. Returns `null` if git fails or a symlink is found.
   */
  private async listGitTreeBlobs(
    vaultRealPath: string,
    ref: string,
    dirRelPath: string,
  ): Promise<Map<string, string> | null> {
    try {
      const buf = await this.runGitBuffer(vaultRealPath, [
        '-c',
        'core.quotepath=false',
        'ls-tree',
        '-z',
        ref,
        '--',
        `${dirRelPath}/`,
      ]);
      const out = new Map<string, string>();
      if (buf.length === 0) return out;
      const records = buf.toString('utf8').split('\0');
      for (const rec of records) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        if (tab <= 0) return null;
        const meta = rec.slice(0, tab).split(' ');
        const filePath = rec.slice(tab + 1);
        const mode = meta[0];
        const type = meta[1];
        const oid = meta[2];
        if (!mode || !type || !oid || !filePath) return null;
        if (mode === '120000') return null; // Never follow symlinks inside `.ink/`
        if (type === 'blob') {
          out.set(filePath, oid);
        }
      }
      return out;
    } catch {
      return null;
    }
  }

  /**
   * Deterministically rebuilds the `<!-- pa-ink-pages:start/end -->` index block
   * of a merged `.ink.md` manifest from the post-merge companion `.ink/*.json`
   * page blobs (combining `mergedPayloads` for conflicted pages and git blobs
   * for non-conflicted pages) BEFORE aborting the in-progress rebase/merge.
   * Returns `null` on any unreadable/corrupt page file or modify/delete conflict
   * so PA-190's conflict pause runs cleanly.
   */
  private async rebuildMergedNotebookIndexBlock(
    vaultRealPath: string,
    notebookRelPath: string,
    mergedManifest: string,
    mergedMetadata: InkNotebookMetadata,
    localHeadSha: string,
    remoteSha: string,
    baseSha: string | null,
    mergedPayloads: ReadonlyMap<string, string>,
  ): Promise<string | null> {
    const inkDirRel = inkNotebookDirRelPath(notebookRelPath);
    const [oursTree, theirsTree, baseTree] = await Promise.all([
      this.listGitTreeBlobs(vaultRealPath, localHeadSha, inkDirRel),
      this.listGitTreeBlobs(vaultRealPath, remoteSha, inkDirRel),
      baseSha
        ? this.listGitTreeBlobs(vaultRealPath, baseSha, inkDirRel)
        : Promise.resolve(new Map<string, string>()),
    ]);
    if (!oursTree || !theirsTree || !baseTree) return null;

    const allPagePaths = new Set<string>([
      ...oursTree.keys(),
      ...theirsTree.keys(),
      ...[...mergedPayloads.keys()].filter((p) => p.startsWith(`${inkDirRel}/`)),
    ]);

    const summaries: InkNotebookPageMarkdownSummary[] = [];
    for (const pageRelPath of [...allPagePaths].sort()) {
      const parsedPath = parseInkNotebookPageRelPath(pageRelPath);
      if (!parsedPath || parsedPath.notebookRelPath.toLowerCase() !== notebookRelPath.toLowerCase()) {
        continue;
      }

      let rawJson: string;
      const preMerged = mergedPayloads.get(pageRelPath);
      if (preMerged !== undefined) {
        rawJson = preMerged;
      } else {
        const oOid = oursTree.get(pageRelPath);
        const tOid = theirsTree.get(pageRelPath);
        const bOid = baseTree.get(pageRelPath);

        let sourceRef: string | null = null;
        if (oOid && tOid) {
          if (oOid === tOid) {
            sourceRef = localHeadSha;
          } else if (bOid && oOid === bOid) {
            sourceRef = remoteSha;
          } else if (bOid && tOid === bOid) {
            sourceRef = localHeadSha;
          } else {
            return null; // Divergent non-merged page file; decline cleanly
          }
        } else if (oOid && !tOid) {
          if (bOid) {
            if (oOid === bOid) continue; // Cleanly deleted on remote
            return null; // Modify/delete conflict
          }
          sourceRef = localHeadSha; // Newly added locally
        } else if (!oOid && tOid) {
          if (bOid) {
            if (tOid === bOid) continue; // Cleanly deleted locally
            return null; // Modify/delete conflict
          }
          sourceRef = remoteSha; // Newly added on remote
        } else {
          continue;
        }

        const buf = await this.readGitBlob(vaultRealPath, sourceRef, pageRelPath);
        if (!buf || isBinaryBuffer(buf)) return null;
        const decoded = buf.toString('utf8');
        if (!Buffer.from(decoded, 'utf8').equals(buf)) return null;
        rawJson = decoded;
      }

      const parsedPage = parseInkNotebookPageJson(rawJson);
      if (!parsedPage.ok) return null;

      const summary = buildInkNotebookPageMarkdownSummary({
        page: parsedPath.page,
        ...(parsedPath.pageKey ? { pageKey: parsedPath.pageKey } : {}),
        pageData: parsedPage.page,
        background: mergedMetadata.background,
        pageDates: mergedMetadata.pageDates,
      });
      if (summary) summaries.push(summary);
    }

    return syncInkNotebookDateSectionsInMarkdown(mergedManifest, summaries);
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

  private findVaultsForTree(
    treeRoot: string,
    opts: { includeContainedVaults?: boolean } = {},
  ): DocWorkspace[] {
    const dirReal = canonicalizePath(treeRoot);
    // Linked worktrees (`.worktrees/<branch>`) never trigger main-vault sync/push.
    if (findWorktreeRoot(dirReal) !== null) return [];
    const normalizedTree = treeRootOf(dirReal);
    const includeContained = opts.includeContainedVaults ?? true;

    const matches: DocWorkspace[] = [];
    for (const ws of this.docWorkspaces.list('notes')) {
      const vaultReal = canonicalizePath(ws.path);
      const vaultTree = treeRootOf(vaultReal);
      const isDirectOrSubdir =
        canonicalPathKey(vaultTree) === canonicalPathKey(normalizedTree) ||
        isContained(vaultTree, normalizedTree);
      const isParentOfVault = includeContained && isContained(normalizedTree, vaultTree);
      if (isDirectOrSubdir || isParentOfVault) {
        matches.push(ws);
      }
    }
    return matches;
  }

  private async resolvePushDestRef(
    vaultRealPath: string,
    branch: string,
    hasUpstream: boolean,
  ): Promise<string> {
    if (hasUpstream) {
      try {
        const { stdout } = await this.runGit(vaultRealPath, [
          'config',
          '--get',
          `branch.${branch}.merge`,
        ]);
        const mergeRef = stdout.trim();
        if (mergeRef.startsWith('refs/heads/')) {
          return mergeRef;
        }
      } catch {
        // Fall back to `refs/heads/<branch>` when unset.
      }
    }
    return `refs/heads/${branch}`;
  }

  private takePendingTurnAttributions(vaultId: string): SyncAttribution[] {
    const items = this.pendingTurnAttributions.get(vaultId);
    if (!items || items.length === 0) return [];
    this.pendingTurnAttributions.delete(vaultId);
    return items;
  }

  private removePendingCodingAttribution(vaultId: string, sessionId: string): void {
    const items = this.pendingTurnAttributions.get(vaultId);
    if (!items) return;
    const remaining = items.filter(
      (item) => !(item.kind === 'coding_agent' && item.sessionId === sessionId),
    );
    if (remaining.length === 0) this.pendingTurnAttributions.delete(vaultId);
    else this.pendingTurnAttributions.set(vaultId, remaining);
  }

  private async handleCodingSessionTurnComplete(sessionId: string): Promise<void> {
    if (this.stopped || !this.sessions) return;
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Linked worktrees (`.worktrees/<branch>`) resolve to their own tree root, so
    // `findVaultsForTree` returns empty and worktree turns NEVER trigger a sync/push.
    // Only attribute post-turn commits to vaults the session is actually running IN
    // (direct vault or non-worktree subdir). A session running in a parent directory
    // above a vault may never have touched the vault, so it must only flush already-
    // deferred syncs — never commit dirty child-vault files under the parent agent's name.
    const directVaults = this.findVaultsForTree(session.spec.cwd, { includeContainedVaults: false });
    const directIds = new Set(directVaults.map((v) => v.id));
    const allVaults = this.findVaultsForTree(session.spec.cwd, { includeContainedVaults: true });
    const deferredChildVaults = allVaults.filter(
      (vault) => !directIds.has(vault.id) && this.deferredUntilIdle.has(vault.id),
    );

    const codingAttribution: SyncAttribution = {
      kind: 'coding_agent',
      agentId: session.spec.agent,
      agentDisplayName: session.spec.agentDisplayName,
      sessionId: session.id,
    };

    // Synchronously record/queue the coding-agent attribution BEFORE the first
    // `await` so an already-in-flight sync returning from unlocked `fetch` (or a
    // new sync starting during `inspectLocalGit`) cannot beat this callback to
    // Phase 3/Phase 1 and commit the agent's dirty files under human identity.
    const activeSyncPromises: Array<Promise<unknown>> = [];
    const idleDirectVaults: DocWorkspace[] = [];
    for (const vault of directVaults) {
      if (this.activeOps.has(vault.id)) {
        activeSyncPromises.push(
          this.syncVault(vault.id, 'post_turn', codingAttribution).catch((err) => {
            this.logger?.debug?.({ err, vaultId: vault.id, sessionId }, 'post-turn coding sync skipped');
          }),
        );
      } else {
        const prev = this.pendingTurnAttributions.get(vault.id) ?? [];
        this.pendingTurnAttributions.set(
          vault.id,
          this.mergeAttributions(prev, [codingAttribution]),
        );
        idleDirectVaults.push(vault);
      }
    }

    // Fan out per-vault syncs concurrently so one slow remote never delays sibling vaults.
    await Promise.allSettled([
      ...activeSyncPromises,
      ...idleDirectVaults.map(async (vault) => {
        try {
          const vaultReal = await this.resolveValidatedVaultDir(vault);
          if ((await resolveGitDir(vaultReal)) === null) return;
          const gitInfo = await this.inspectLocalGit(vaultReal);
          if (gitInfo.status.dirtyCount === 0 && !this.deferredUntilIdle.has(vault.id)) return;
          this.removePendingCodingAttribution(vault.id, session.id);
          await this.syncVault(vault.id, 'post_turn', codingAttribution);
        } catch (err) {
          this.logger?.debug?.({ err, vaultId: vault.id, sessionId }, 'post-turn coding sync skipped');
        } finally {
          this.removePendingCodingAttribution(vault.id, session.id);
        }
      }),
      ...deferredChildVaults.map((vault) => this.flushDeferredForVault(vault.id)),
    ]);
  }

  private async handlePlannerTurnComplete(
    chatId: string,
    turnId?: string,
    changedByWorkspace?: Map<string, string[]>,
  ): Promise<void> {
    if (this.stopped || !this.plannerChats) return;
    const chat = this.plannerChats.get(chatId);
    if (!chat) return;

    // Collect every notes vault touched during this turn — both the attached
    // `chat.docWorkspaceId` AND any other notes vault mutated by an unattached chat.
    const touchedFilesByVault = new Map<string, string[]>();
    if (changedByWorkspace) {
      for (const [wsId, paths] of changedByWorkspace) {
        const ws = this.docWorkspaces.get(wsId);
        if (ws?.kind === 'notes' && paths.length > 0) {
          touchedFilesByVault.set(wsId, [...new Set(paths)]);
        }
      }
    }
    if (turnId) {
      const dbEntries = this.docWorkspaces.listTurnChangedFiles(turnId);
      for (const entry of dbEntries) {
        const ws = this.docWorkspaces.get(entry.workspaceId);
        if (ws?.kind !== 'notes') continue;
        const list = touchedFilesByVault.get(entry.workspaceId) ?? [];
        if (entry.relPath) list.push(entry.relPath);
        if (entry.fromRelPath) list.push(entry.fromRelPath);
        touchedFilesByVault.set(entry.workspaceId, [...new Set(list)]);
      }
    }

    const tasks: Array<Promise<unknown>> = [...touchedFilesByVault.entries()].map(
      async ([vaultId, files]) => {
        try {
          await this.syncVault(vaultId, 'post_turn', {
            kind: 'pocket_agent',
            agentName: chat.workspaceName ?? 'Pocket Agent',
            chatId: chat.id,
            ...(turnId ? { turnId } : {}),
            changedFiles: files,
          });
        } catch (err) {
          this.logger?.debug?.({ err, vaultId, chatId }, 'post-turn planner sync skipped');
        }
      },
    );

    if (chat.docWorkspaceId && !touchedFilesByVault.has(chat.docWorkspaceId)) {
      if (this.deferredUntilIdle.has(chat.docWorkspaceId)) {
        tasks.push(this.flushDeferredForVault(chat.docWorkspaceId));
      }
    }
    await Promise.allSettled(tasks);
  }

  private async handleTreeIdle(treeRoot: string): Promise<void> {
    if (this.stopped) return;
    const vaults = this.findVaultsForTree(treeRoot);
    await Promise.allSettled(vaults.map((vault) => this.flushDeferredForVault(vault.id)));
  }

  private async flushDeferredForVault(vaultId: string): Promise<void> {
    if (this.stopped) return;
    if (!this.deferredUntilIdle.has(vaultId)) return;
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      this.deferredUntilIdle.delete(vaultId);
      return;
    }
    try {
      const vaultReal = await this.resolveValidatedVaultDir(ws);
      // Wait for any in-flight sync op (e.g. `handlePlannerTurnComplete` fired
      // on `turn_complete` right before `onAnyChatIdle`) instead of pushing a
      // stale deferred trigger into `queuedFollowUp`. If that op runs a full
      // sync it consumes `deferredUntilIdle` (and its attributions); if it
      // deferred or skipped (e.g. paused + post_turn), `deferredUntilIdle`
      // stays populated and we start one clean sync once `activeOps` is empty.
      while (!this.stopped) {
        const existingOp = this.activeOps.get(vaultId);
        if (!existingOp) break;
        await existingOp.catch(() => undefined);
      }
      if (this.stopped) return;
      if (this.isVaultOccupied(vaultId, vaultReal)) return;
      const deferred = this.deferredUntilIdle.get(vaultId);
      if (!deferred) return;
      this.deferredUntilIdle.delete(vaultId);
      await this.syncVault(vaultId, deferred.trigger, deferred.attributions);
    } catch (err) {
      this.logger?.debug?.({ err, vaultId }, 'deferred vault sync flush failed');
    }
  }
}
