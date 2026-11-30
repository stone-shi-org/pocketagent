import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  DocWorkspace,
  MergeVaultWorktreeRequest,
  MergeVaultWorktreeResponse,
  VaultWorktreeCommitSummary,
  VaultWorktreeDiffFile,
  VaultWorktreeDiffResponse,
  VaultWorktreeInfo,
  VaultWorktreesResponse,
} from '@pocketagent/protocol';
import { DocWorkspaceNotFoundError, type DocWorkspaceService } from '../doc-workspaces/index.js';
import { WorktreeError, type WorktreeService } from '../git/worktree.js';
import { readGitBranch } from '../projects/index.js';
import type { SessionManager } from '../sessions/manager.js';
import { isContained } from '../workspaces/index.js';
import {
  ensureWorktreesExcluded,
  NotesSyncError,
  parseDetailedGitStatus,
  resolveGitDir,
  type NotesSyncService,
} from './sync.js';

const MAX_PATCH_BYTES = 512 * 1024;

export class NotesWorktreeError extends Error {
  override readonly name = 'NotesWorktreeError';
  constructor(
    message: string,
    readonly code:
      | 'invalid'
      | 'not_found'
      | 'already_exists'
      | 'branch_exists'
      | 'worktree_busy'
      | 'worktree_dirty'
      | 'vault_conflict'
      | 'merge_conflict'
      | 'git_failed',
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NotesWorktreeServiceOptions {
  docWorkspaces: DocWorkspaceService;
  worktrees: WorktreeService;
  sync: NotesSyncService;
  sessions?: SessionManager;
  onGitChanged?: (vaultRealPath: string) => void;
}

interface ParsedWorktreeEntry {
  cwd: string;
  headSha: string;
  branch: string | null;
}

function parseWorktreeListPorcelain(output: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  let current: Partial<ParsedWorktreeEntry> | null = null;

  const flush = (): void => {
    if (current?.cwd) {
      entries.push({
        cwd: current.cwd,
        headSha: current.headSha ?? '',
        branch: current.branch ?? null,
      });
    }
    current = null;
  };

  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = { cwd: line.slice('worktree '.length).trim(), branch: null, headSha: '' };
    } else if (current && line.startsWith('HEAD ')) {
      current.headSha = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    }
  }
  flush();
  return entries;
}

function parseNumstatAndNameStatus(
  numstatOut: string,
  nameStatusOut: string,
): VaultWorktreeDiffFile[] {
  const statusMap = new Map<
    string,
    { status: VaultWorktreeDiffFile['status']; oldPath?: string }
  >();

  for (const rawLine of nameStatusOut.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    if (code.startsWith('R')) {
      const oldPath = parts[1];
      const newPath = parts[2];
      if (newPath) {
        statusMap.set(newPath, { status: 'renamed', ...(oldPath ? { oldPath } : {}) });
      }
    } else {
      const filePath = parts[1];
      if (!filePath) continue;
      const status: VaultWorktreeDiffFile['status'] =
        code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
      statusMap.set(filePath, { status });
    }
  }

  const files: VaultWorktreeDiffFile[] = [];
  const seen = new Set<string>();

  for (const rawLine of numstatOut.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const addRaw = parts[0] ?? '0';
    const delRaw = parts[1] ?? '0';
    // For renames, `git diff --numstat -z` is clearest, but standard format can be
    // `add\tdel\told => new` or `add\tdel\tpath`.
    const isBinary = addRaw === '-' || delRaw === '-';
    const additions = isBinary ? 0 : Number(addRaw) || 0;
    const deletions = isBinary ? 0 : Number(delRaw) || 0;
    const filePath = parts.slice(2).join('\t');
    const meta = statusMap.get(filePath);
    if (meta) {
      seen.add(filePath);
      files.push({
        path: filePath,
        ...(meta.oldPath ? { oldPath: meta.oldPath } : {}),
        status: meta.status,
        additions,
        deletions,
        isBinary,
      });
    } else {
      // Check if a rename entry matches suffix.
      let matchedKey: string | null = null;
      for (const [key] of statusMap) {
        if (!seen.has(key) && filePath.includes(key)) {
          matchedKey = key;
          break;
        }
      }
      if (matchedKey) {
        const m = statusMap.get(matchedKey)!;
        seen.add(matchedKey);
        files.push({
          path: matchedKey,
          ...(m.oldPath ? { oldPath: m.oldPath } : {}),
          status: m.status,
          additions,
          deletions,
          isBinary,
        });
      } else {
        files.push({
          path: filePath,
          status: 'modified',
          additions,
          deletions,
          isBinary,
        });
      }
    }
  }

  for (const [filePath, meta] of statusMap) {
    if (seen.has(filePath)) continue;
    files.push({
      path: filePath,
      ...(meta.oldPath ? { oldPath: meta.oldPath } : {}),
      status: meta.status,
      additions: 0,
      deletions: 0,
      isBinary: false,
    });
  }

  return files;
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
 * PA-190 (Notes 3): Opt-in worktrees for large vault reorganizations
 * ("reorganize my vault").
 *
 * Creates worktrees under `<vault>/.worktrees/<slug>` via `WorktreeService`,
 * never lets the sync loop push a worktree branch, previews commits + diff,
 * merges cleanly into the vault's main branch, and syncs afterwards.
 */
export class NotesWorktreeService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly worktrees: WorktreeService;
  private readonly sync: NotesSyncService;
  private readonly sessions?: SessionManager;
  private readonly onGitChanged?: (vaultRealPath: string) => void;

  constructor(opts: NotesWorktreeServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.worktrees = opts.worktrees;
    this.sync = opts.sync;
    this.sessions = opts.sessions;
    this.onGitChanged = opts.onGitChanged;
  }

  private requireVault(vaultId: string): DocWorkspace {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    return ws;
  }

  private emitWorktreesChanged(vaultId: string): void {
    this.docWorkspaces.publishWorkspaceEvent(vaultId, {
      type: 'worktrees_changed',
      vaultId,
      changedAt: Date.now(),
    });
  }

  /** Fast count of linked `.worktrees/*` checkouts for `NoteVaultInfo.worktreeCount`. */
  async countWorktrees(vaultRealPath: string): Promise<number> {
    const wtRoot = path.join(vaultRealPath, '.worktrees');
    try {
      const entries = await fsp.readdir(wtRoot, { withFileTypes: true });
      let count = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (await pathExists(path.join(wtRoot, entry.name, '.git'))) count++;
      }
      return count;
    } catch {
      return 0;
    }
  }

  async listWorktrees(vaultId: string): Promise<VaultWorktreesResponse> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.sync.resolveValidatedVaultDir(ws);
    if ((await resolveGitDir(vaultRealPath)) === null) {
      return { mainBranch: null, worktrees: [] };
    }

    const mainBranch = await readGitBranch(vaultRealPath);
    const linked = await this.findLinkedWorktrees(vaultRealPath);
    const out: VaultWorktreeInfo[] = [];

    for (const entry of linked) {
      if (!entry.branch) continue;
      let aheadOfMain = 0;
      if (mainBranch) {
        try {
          const { stdout } = await this.sync.runGit(vaultRealPath, [
            'rev-list',
            '--count',
            `${mainBranch}..${entry.branch}`,
          ]);
          aheadOfMain = Number(stdout.trim()) || 0;
        } catch {
          aheadOfMain = 0;
        }
      }

      let dirtyCount = 0;
      try {
        const { stdout } = await this.sync.runGit(entry.cwd, [
          'status',
          '--porcelain=2',
          '--branch',
          '--untracked-files=normal',
        ]);
        dirtyCount = parseDetailedGitStatus(stdout).dirtyCount;
      } catch {
        dirtyCount = 0;
      }

      const hasActiveSession = this.sessions?.hasAliveSessionIn(entry.cwd) ?? false;
      out.push({
        cwd: entry.cwd,
        branch: entry.branch,
        headSha: entry.headSha,
        aheadOfMain,
        dirtyCount,
        hasActiveSession,
      });
    }

    return { mainBranch, worktrees: out };
  }

  async createWorktree(vaultId: string, branchName: string): Promise<VaultWorktreeInfo> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.sync.resolveValidatedVaultDir(ws);
    let created: { cwd: string; branch: string };
    try {
      created = await this.worktrees.create({
        projectCwd: vaultRealPath,
        branchMode: 'new',
        branchName: branchName.trim(),
      });
    } catch (err) {
      if (err instanceof WorktreeError) {
        const code =
          err.code === 'branch_exists'
            ? 'branch_exists'
            : err.code === 'already_exists'
              ? 'already_exists'
              : err.code === 'git_failed'
                ? 'git_failed'
                : 'invalid';
        throw new NotesWorktreeError(err.message, code);
      }
      throw err;
    }

    let headSha = '';
    try {
      const { stdout } = await this.sync.runGit(created.cwd, ['rev-parse', 'HEAD']);
      headSha = stdout.trim();
    } catch {
      headSha = '';
    }

    this.emitWorktreesChanged(vaultId);
    return {
      cwd: created.cwd,
      branch: created.branch,
      headSha,
      aheadOfMain: 0,
      dirtyCount: 0,
      hasActiveSession: false,
    };
  }

  async diffWorktree(vaultId: string, branch: string): Promise<VaultWorktreeDiffResponse> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.sync.resolveValidatedVaultDir(ws);
    const mainBranch = await readGitBranch(vaultRealPath);
    if (!mainBranch) {
      throw new NotesWorktreeError('Vault main checkout is in detached HEAD state.', 'invalid');
    }

    const wt = await this.requireLinkedWorktree(vaultRealPath, branch);

    // Commits on worktree branch not yet in mainBranch.
    const commits: VaultWorktreeCommitSummary[] = [];
    try {
      const { stdout } = await this.sync.runGit(vaultRealPath, [
        'log',
        '--format=%H%x1f%h%x1f%s%x1f%an%x1f%ct',
        `${mainBranch}..${wt.branch}`,
      ]);
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        const [sha = '', shortSha = '', subject = '', author = '', ts = '0'] = line.split('\x1f');
        if (!sha) continue;
        commits.push({
          sha,
          shortSha,
          subject,
          author,
          committedAt: (Number(ts) || 0) * 1000,
        });
      }
    } catch {
      // No commits yet.
    }

    // Dirty files inside the worktree.
    let dirtyFiles: string[] = [];
    try {
      const { stdout } = await this.sync.runGit(wt.cwd, [
        'status',
        '--porcelain=2',
        '--branch',
        '--untracked-files=normal',
      ]);
      dirtyFiles = parseDetailedGitStatus(stdout).dirtyPaths;
    } catch {
      dirtyFiles = [];
    }

    // Diff between mainBranch and worktree branch tip (`main...branch` = changes introduced on branch).
    let files: VaultWorktreeDiffFile[] = [];
    let patch = '';
    let truncated = false;
    try {
      const [{ stdout: numstat }, { stdout: nameStatus }, { stdout: patchOut }] = await Promise.all([
        this.sync.runGit(vaultRealPath, ['diff', '--numstat', `${mainBranch}...${wt.branch}`]),
        this.sync.runGit(vaultRealPath, ['diff', '--name-status', `${mainBranch}...${wt.branch}`]),
        this.sync.runGit(vaultRealPath, ['diff', '--no-color', `${mainBranch}...${wt.branch}`]),
      ]);
      files = parseNumstatAndNameStatus(numstat, nameStatus);
      if (Buffer.byteLength(patchOut, 'utf8') > MAX_PATCH_BYTES) {
        patch = Buffer.from(patchOut, 'utf8').subarray(0, MAX_PATCH_BYTES).toString('utf8');
        truncated = true;
      } else {
        patch = patchOut;
      }
    } catch {
      files = [];
      patch = '';
    }

    return {
      mainBranch,
      branch: wt.branch!,
      cwd: wt.cwd,
      commits,
      dirtyFiles,
      files,
      patch,
      truncated,
    };
  }

  async mergeWorktree(
    vaultId: string,
    request: MergeVaultWorktreeRequest,
  ): Promise<MergeVaultWorktreeResponse> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.sync.resolveValidatedVaultDir(ws);
    const mainBranch = await readGitBranch(vaultRealPath);
    if (!mainBranch) {
      throw new NotesWorktreeError('Vault main checkout is in detached HEAD state.', 'invalid');
    }

    const wt = await this.requireLinkedWorktree(vaultRealPath, request.branch);
    const syncStatusBefore = await this.sync.getSyncStatus(vaultId, false);
    if (syncStatusBefore.state === 'conflict') {
      throw new NotesWorktreeError(
        'Resolve the active vault sync conflict before merging a worktree branch.',
        'vault_conflict',
      );
    }

    if (this.sessions?.hasAliveSessionIn(wt.cwd)) {
      throw new NotesWorktreeError(
        'Stop active sessions running in this worktree before merging.',
        'worktree_busy',
      );
    }

    const wtInterrupted = await this.sync.detectInterruptedGitOp(wt.cwd);
    if (wtInterrupted) {
      throw new NotesWorktreeError(
        `Interrupted git ${wtInterrupted} detected in worktree "${wt.branch}"; finish or abort it before merging.`,
        'git_failed',
      );
    }

    // Check dirty state in the worktree before taking the main vault lock.
    const { stdout: wtStatusOut } = await this.sync.runGit(wt.cwd, [
      'status',
      '--porcelain=2',
      '--branch',
      '--untracked-files=normal',
    ]);
    const wtStatus = parseDetailedGitStatus(wtStatusOut);
    if (wtStatus.dirtyCount > 0) {
      if (!request.commitDirty) {
        throw new NotesWorktreeError(
          `Worktree "${wt.branch}" has ${wtStatus.dirtyCount} uncommitted ${wtStatus.dirtyCount === 1 ? 'change' : 'changes'}. Commit them first or opt in to committing before merge.`,
          'worktree_dirty',
          { dirtyCount: wtStatus.dirtyCount, dirtyFiles: wtStatus.dirtyPaths },
        );
      }
      await this.sync.runGit(wt.cwd, ['add', '-A']);
      const wtIdArgs = await this.sync.humanGitIdentityArgs(wt.cwd);
      await this.sync.runGit(wt.cwd, [
        ...wtIdArgs,
        'commit',
        '-m',
        `Commit worktree changes before merge (${wt.branch})`,
      ]);
    }

    const removeWorktree = request.removeWorktree !== false;
    let worktreeRemoved = false;

    try {
      await this.sync.runExclusiveOnMainVault(vaultId, async (realPath) => {
        const mainInterrupted = await this.sync.detectInterruptedGitOp(realPath);
        if (mainInterrupted) {
          throw new NotesWorktreeError(
            `Interrupted git ${mainInterrupted} detected in vault; finish or abort it before merging.`,
            'git_failed',
          );
        }
        await ensureWorktreesExcluded(realPath);
        const mainIdArgs = await this.sync.humanGitIdentityArgs(realPath);
        // Commit any clean human edits on main checkout so merge never clobbers them.
        const { stdout: mainStatusOut } = await this.sync.runGit(realPath, [
          'status',
          '--porcelain=2',
          '--branch',
          '--untracked-files=normal',
        ]);
        const mainStatus = parseDetailedGitStatus(mainStatusOut);
        if (mainStatus.dirtyCount > 0) {
          await this.sync.runGit(realPath, ['add', '-A']);
          await this.sync.runGit(realPath, [
            ...mainIdArgs,
            'commit',
            '-m',
            `Vault sync: save edits before merging ${wt.branch}`,
          ]);
        }

        // Merge worktree branch into main branch.
        const mainGitDir = await resolveGitDir(realPath);
        try {
          await this.sync.runGit(realPath, [
            ...mainIdArgs,
            'merge',
            '--no-ff',
            '-m',
            `Merge vault worktree '${wt.branch}'`,
            wt.branch!,
          ]);
        } catch (err) {
          const mergeHeadExists =
            mainGitDir !== null && (await pathExists(path.join(mainGitDir, 'MERGE_HEAD')));
          let conflictedFiles: string[] = [];
          if (mergeHeadExists) {
            try {
              const { stdout } = await this.sync.runGit(realPath, [
                'diff',
                '--name-only',
                '--diff-filter=U',
                '-z',
              ]);
              conflictedFiles = stdout.split('\0').filter(Boolean);
            } catch {
              conflictedFiles = [];
            }
            await this.sync.runGit(realPath, ['merge', '--abort']).catch(() => undefined);
          }
          if (conflictedFiles.length > 0) {
            throw new NotesWorktreeError(
              `Merge conflict in ${conflictedFiles.length} ${conflictedFiles.length === 1 ? 'file' : 'files'}: ${conflictedFiles.join(', ')}. Rebase the worktree branch onto ${mainBranch} before merging.`,
              'merge_conflict',
              { files: conflictedFiles },
            );
          }
          throw new NotesWorktreeError(
            err instanceof Error ? err.message : 'git merge failed.',
            'git_failed',
          );
        }

        if (removeWorktree) {
          try {
            await this.worktrees.remove({ worktreeCwd: wt.cwd });
            worktreeRemoved = true;
          } catch {
            // Fall back to direct removal + safe `-d` (branch is already merged).
            await this.sync.runGit(realPath, ['worktree', 'remove', wt.cwd]);
            await this.sync.runGit(realPath, ['branch', '-d', wt.branch!]);
            worktreeRemoved = true;
          }
        }

        this.onGitChanged?.(realPath);
      });
    } catch (err) {
      if (err instanceof NotesSyncError && err.code === 'vault_busy') {
        throw new NotesWorktreeError(err.message, 'worktree_busy');
      }
      throw err;
    }

    // Reindex merged notes so FTS5 and open tabs reload immediately.
    await this.docWorkspaces.rescanAndRetryWatcher(vaultId).catch(() => undefined);
    this.emitWorktreesChanged(vaultId);

    // Sync the merged main branch to remote (respects pause / no_remote).
    const currentStatus = await this.sync.getSyncStatus(vaultId, true);
    const syncStatus =
      currentStatus.hasRemote && !currentStatus.paused
        ? await this.sync.syncVault(vaultId, 'post_merge')
        : currentStatus;

    return {
      ok: true,
      mergedBranch: wt.branch!,
      mainBranch,
      worktreeRemoved,
      syncStatus,
    };
  }

  async discardWorktree(vaultId: string, branch: string): Promise<void> {
    const ws = this.requireVault(vaultId);
    const vaultRealPath = await this.sync.resolveValidatedVaultDir(ws);
    const wt = await this.requireLinkedWorktree(vaultRealPath, branch);

    if (this.sessions?.hasAliveSessionIn(wt.cwd)) {
      throw new NotesWorktreeError(
        'Stop active sessions running in this worktree before discarding it.',
        'worktree_busy',
      );
    }

    await this.sync.runGit(vaultRealPath, ['worktree', 'remove', '--force', wt.cwd]);
    await this.sync.runGit(vaultRealPath, ['branch', '-D', wt.branch!]).catch(() => undefined);
    this.emitWorktreesChanged(vaultId);
  }

  private async findLinkedWorktrees(vaultRealPath: string): Promise<ParsedWorktreeEntry[]> {
    const { stdout } = await this.sync.runGit(vaultRealPath, ['worktree', 'list', '--porcelain']);
    const entries = parseWorktreeListPorcelain(stdout);
    const wtBase = path.join(vaultRealPath, '.worktrees');

    const linked: ParsedWorktreeEntry[] = [];
    for (const entry of entries) {
      let entryReal = entry.cwd;
      try {
        entryReal = fs.realpathSync(entry.cwd);
      } catch {
        continue;
      }
      if (entryReal === vaultRealPath) continue;
      if (!isContained(wtBase, entryReal)) continue;
      linked.push({ ...entry, cwd: entryReal });
    }
    return linked;
  }

  private async requireLinkedWorktree(
    vaultRealPath: string,
    branch: string,
  ): Promise<ParsedWorktreeEntry> {
    const trimmed = branch.trim();
    const linked = await this.findLinkedWorktrees(vaultRealPath);
    const found = linked.find((wt) => wt.branch === trimmed);
    if (!found) {
      throw new NotesWorktreeError(
        `No active vault worktree found for branch "${trimmed}".`,
        'not_found',
      );
    }
    return found;
  }
}
