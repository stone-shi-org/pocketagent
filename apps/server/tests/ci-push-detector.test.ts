import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PushDetector,
  attributePush,
  detectGitPushCommands,
  parseReflogLine,
  readGitRemoteUrlFromCommonDir,
  readHeadShaFromDir,
  readHeadStateFromDir,
  resolveCommonGitDir,
  type AttributedPush,
  type AttributionTurnCandidate,
  type DetectedPush,
} from '../src/ci/push-detector.js';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
} as unknown as FastifyBaseLogger;

const SHA_0 = '0000000000000000000000000000000000000000';
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';
const SHA_D = 'dddddddddddddddddddddddddddddddddddddddd';

function reflogLine(
  oldSha: string,
  newSha: string,
  epochSec: number,
  message: string,
  committer = 'Agent User <agent@example.com>',
): string {
  return `${oldSha} ${newSha} ${committer} ${epochSec} -0800\t${message}\n`;
}

async function makeFakeRepo(
  parent: string,
  name: string,
  opts: { branch?: string; sha?: string; packedRef?: boolean; remoteUrl?: string } = {},
): Promise<{ repoDir: string; gitDir: string }> {
  const repoDir = path.join(parent, name);
  const gitDir = path.join(repoDir, '.git');
  const branch = opts.branch ?? 'main';
  await fs.mkdir(path.join(gitDir, 'logs', 'refs', 'remotes', 'origin'), { recursive: true });
  await fs.writeFile(path.join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
  if (opts.sha) {
    if (opts.packedRef) {
      await fs.writeFile(path.join(gitDir, 'packed-refs'), `# pack-refs\n${opts.sha} refs/heads/${branch}\n`);
    } else {
      const refFile = path.join(gitDir, 'refs', 'heads', branch);
      await fs.mkdir(path.dirname(refFile), { recursive: true });
      await fs.writeFile(refFile, `${opts.sha}\n`);
    }
  }
  await fs.writeFile(
    path.join(gitDir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${opts.remoteUrl ?? 'ssh://git@git.example.com/team/repo.git'}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
  );
  return { repoDir: await fs.realpath(repoDir), gitDir: await fs.realpath(gitDir) };
}

async function makeFakeWorktree(
  mainRepoDir: string,
  mainGitDir: string,
  slug: string,
  branch: string,
  sha?: string,
): Promise<{ wtDir: string; wtGitDir: string }> {
  const wtDir = path.join(mainRepoDir, '.worktrees', slug);
  const wtGitDir = path.join(mainGitDir, 'worktrees', slug);
  await fs.mkdir(wtDir, { recursive: true });
  await fs.mkdir(wtGitDir, { recursive: true });
  await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
  await fs.writeFile(path.join(wtGitDir, 'commondir'), '../..\n');
  await fs.writeFile(path.join(wtGitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
  if (sha) {
    const refFile = path.join(mainGitDir, 'refs', 'heads', branch);
    await fs.mkdir(path.dirname(refFile), { recursive: true });
    await fs.writeFile(refFile, `${sha}\n`);
  }
  return { wtDir: await fs.realpath(wtDir), wtGitDir: await fs.realpath(wtGitDir) };
}

describe('PA-259: PushDetector reflog parsing & attribution', () => {
  const tempDirs: string[] = [];

  async function mkTmp(): Promise<string> {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pa-ci-push-')));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('parses update by push entries and rejects fetch/pull/deletion/malformed lines', () => {
    const ts = 1_765_400_000;
    expect(
      parseReflogLine(reflogLine(SHA_A, SHA_B, ts, 'update by push', 'Stone Shi Jr <s@example.com>').trimEnd()),
    ).toEqual({
      oldSha: SHA_A,
      newSha: SHA_B,
      pushedAt: ts * 1000,
    });

    // Brand-new branch push starts from 0000...0000
    expect(parseReflogLine(reflogLine(SHA_0, SHA_A, ts, 'update by push').trimEnd())).toEqual({
      oldSha: SHA_0,
      newSha: SHA_A,
      pushedAt: ts * 1000,
    });

    // Fetch / pull entries MUST be ignored
    expect(parseReflogLine(reflogLine(SHA_A, SHA_B, ts, 'fetch origin: fast-forward').trimEnd())).toBeNull();
    expect(parseReflogLine(reflogLine(SHA_A, SHA_B, ts, 'fetch origin: forced-update').trimEnd())).toBeNull();
    expect(parseReflogLine(reflogLine(SHA_A, SHA_B, ts, 'update by push extra').trimEnd())).toBeNull();
    // Deletion (newSha all zeros) MUST be ignored
    expect(parseReflogLine(reflogLine(SHA_A, SHA_0, ts, 'update by push').trimEnd())).toBeNull();
    // Malformed lines
    expect(parseReflogLine('not a reflog line')).toBeNull();
  });

  it('resolves common gitdir for main checkouts, subdirectories, and linked worktrees with zero subprocesses', async () => {
    const spawnSpy = vi.spyOn(childProcess, 'spawn');
    const execFileSpy = vi.spyOn(childProcess, 'execFile');
    const execSpy = vi.spyOn(childProcess, 'exec');

    const root = await mkTmp();
    const { repoDir, gitDir } = await makeFakeRepo(root, 'repo', {
      remoteUrl: 'https://user:secret-token@git.example.com/org/repo.git',
    });
    const subDir = path.join(repoDir, 'apps', 'server');
    await fs.mkdir(subDir, { recursive: true });
    const { wtDir } = await makeFakeWorktree(repoDir, gitDir, 'feat-wt', 'feat/wt');
    const wtSubDir = path.join(wtDir, 'packages', 'protocol');
    await fs.mkdir(wtSubDir, { recursive: true });

    expect(await resolveCommonGitDir(repoDir)).toBe(gitDir);
    expect(await resolveCommonGitDir(subDir)).toBe(gitDir);
    expect(await resolveCommonGitDir(wtDir)).toBe(gitDir);
    expect(await resolveCommonGitDir(wtSubDir)).toBe(gitDir);

    // Credentials embedded in remote URL are stripped
    expect(await readGitRemoteUrlFromCommonDir(gitDir, 'origin')).toBe(
      'https://git.example.com/org/repo.git',
    );

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('detects new pushes via incremental offsets, ignores fetches and pre-boot history, and handles reflog rotation', async () => {
    const root = await mkTmp();
    const { repoDir, gitDir } = await makeFakeRepo(root, 'pocketagent', { branch: 'main' });
    const mainLog = path.join(gitDir, 'logs', 'refs', 'remotes', 'origin', 'main');
    const headLog = path.join(gitDir, 'logs', 'refs', 'remotes', 'origin', 'HEAD');

    let clock = 1_765_400_100_000;
    const preBootSec = Math.floor((clock - 120_000) / 1000);

    // Historical push before server boot — MUST NOT replay
    await fs.writeFile(mainLog, reflogLine(SHA_0, SHA_A, preBootSec, 'update by push'));
    await fs.writeFile(headLog, reflogLine(SHA_0, SHA_A, preBootSec, 'update by push'));

    let candidates: AttributionTurnCandidate[] = [
      {
        chatKind: 'session',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        chatId: null,
        chatTitle: 'Build watch worker',
        cwds: [repoDir],
        startedAt: clock - 5_000,
        endedAt: null,
      },
    ];

    const received: AttributedPush[] = [];
    const detector = new PushDetector({
      getWorkspaceRoots: () => [repoDir],
      getExcludedVaultPaths: () => [],
      getAttributionCandidates: () => candidates,
      onAttributedPush: (ev) => {
        received.push(ev);
      },
      now: () => clock,
      logger: silentLogger,
    });

    // Initial seed: records EOF without emitting historical push
    expect(await detector.scanOnce({ seedOnly: true })).toHaveLength(0);
    expect(received).toHaveLength(0);

    // Append a fetch entry (ignored) + a real push entry (emitted)
    const push1Sec = Math.floor(clock / 1000);
    await fs.appendFile(
      mainLog,
      reflogLine(SHA_A, SHA_B, push1Sec, 'fetch origin: fast-forward') +
        reflogLine(SHA_B, SHA_C, push1Sec, 'update by push'),
    );

    const first = await detector.scanOnce();
    expect(first).toHaveLength(1);
    expect(first[0]!.push).toMatchObject({
      gitdir: gitDir,
      repoPath: repoDir,
      remote: 'origin',
      branch: 'main',
      oldSha: SHA_B,
      newSha: SHA_C,
      pushedAt: push1Sec * 1000,
    });
    expect(first[0]!.attribution).toMatchObject({
      chatKind: 'session',
      sessionId: 'sess-1',
      conversationId: 'conv-1',
      chatTitle: 'Build watch worker',
    });

    // Re-scanning unchanged file emits nothing
    expect(await detector.scanOnce()).toHaveLength(0);

    // Simulate `git reflog expire` / `git gc`: temp file + rename replaces inode & shrinks file!
    clock += 15_000;
    const push2Sec = Math.floor(clock / 1000);
    const tmpRotate = `${mainLog}.tmp`;
    // Rotated file keeps an old pre-boot line AND a brand-new post-rotation push
    await fs.writeFile(
      tmpRotate,
      reflogLine(SHA_0, SHA_A, preBootSec, 'update by push') +
        reflogLine(SHA_C, SHA_D, push2Sec, 'update by push'),
    );
    await fs.rename(tmpRotate, mainLog);

    const afterRotate = await detector.scanOnce();
    expect(afterRotate).toHaveLength(1);
    expect(afterRotate[0]!.push.newSha).toBe(SHA_D);

    // Brand-new nested branch (`feat/ci-watch`) created after boot is discovered automatically
    clock += 10_000;
    const push3Sec = Math.floor(clock / 1000);
    await fs.writeFile(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feat/ci-watch\n');
    const featLog = path.join(gitDir, 'logs', 'refs', 'remotes', 'origin', 'feat', 'ci-watch');
    await fs.mkdir(path.dirname(featLog), { recursive: true });
    await fs.writeFile(featLog, reflogLine(SHA_0, SHA_A, push3Sec, 'update by push'));

    const nested = await detector.scanOnce();
    expect(nested).toHaveLength(1);
    expect(nested[0]!.push.branch).toBe('feat/ci-watch');

    // No active agent (human push) -> dropped
    candidates = [];
    clock += 10_000;
    const humanSec = Math.floor(clock / 1000);
    await fs.appendFile(featLog, reflogLine(SHA_A, SHA_B, humanSec, 'update by push'));
    expect(await detector.scanOnce()).toHaveLength(0);
  });

  it('attributes worktree pushes to the matching worktree session, supports recently finished turns within ±30s, supports Pocket Agent turns, and excludes Notes vaults', async () => {
    const root = await mkTmp();
    const { repoDir, gitDir } = await makeFakeRepo(root, 'project', { branch: 'master' });
    const { wtDir: wtA } = await makeFakeWorktree(repoDir, gitDir, 'feat-a', 'feat/a');
    const { wtDir: wtB } = await makeFakeWorktree(repoDir, gitDir, 'feat-b', 'feat/b');
    const { repoDir: vaultDir, gitDir: vaultGitDir } = await makeFakeRepo(root, 'my-notes', {
      branch: 'main',
    });

    const now = 1_765_400_500_000;

    // Two concurrent worktrees in the same repo: branch HEAD tie-breaker picks wtB!
    const pushFeatB: DetectedPush = {
      gitdir: gitDir,
      repoPath: repoDir,
      remote: 'origin',
      remoteUrl: null,
      branch: 'feat/b',
      oldSha: SHA_A,
      newSha: SHA_B,
      pushedAt: now - 10_000,
    };

    const attrWorktree = await attributePush(
      pushFeatB,
      [
        {
          chatKind: 'session',
          sessionId: 'sess-a',
          conversationId: 'conv-a',
          chatId: null,
          chatTitle: 'Worktree A chat',
          cwds: [wtA],
          startedAt: now - 60_000,
          endedAt: null,
        },
        {
          chatKind: 'session',
          sessionId: 'sess-b',
          conversationId: 'conv-b',
          chatId: null,
          chatTitle: 'Worktree B chat',
          cwds: [wtB],
          startedAt: now - 60_000,
          endedAt: now - 2_000, // finished 2s ago, still within ±30s!
        },
      ],
      now,
    );
    expect(attrWorktree).toMatchObject({
      chatKind: 'session',
      sessionId: 'sess-b',
      chatTitle: 'Worktree B chat',
    });

    // Turn ended 45s before push (outside ±30s window) -> ignored!
    const attrOutsideWindow = await attributePush(
      { ...pushFeatB, pushedAt: now },
      [
        {
          chatKind: 'session',
          sessionId: 'sess-old',
          conversationId: null,
          chatId: null,
          chatTitle: 'Old finished chat',
          cwds: [wtB],
          startedAt: now - 120_000,
          endedAt: now - 45_000,
        },
      ],
      now,
    );
    expect(attrOutsideWindow).toBeNull();

    // Pocket Agent turn that ran bash inside the worktree -> attributed to planner chat!
    const attrPlanner = await attributePush(
      pushFeatB,
      [
        {
          chatKind: 'planner',
          sessionId: null,
          conversationId: null,
          chatId: 'pchat-9',
          chatTitle: 'Release coordinator',
          cwds: [wtB],
          startedAt: now - 20_000,
          endedAt: now - 5_000,
        },
      ],
      now,
    );
    expect(attrPlanner).toMatchObject({
      chatKind: 'planner',
      chatId: 'pchat-9',
      sessionId: null,
      chatTitle: 'Release coordinator',
    });

    // Notes vault paths are completely excluded even when an agent is mid-turn there
    const vaultLog = path.join(vaultGitDir, 'logs', 'refs', 'remotes', 'origin', 'main');
    const emittedVault: AttributedPush[] = [];
    const detector = new PushDetector({
      getWorkspaceRoots: () => [repoDir, vaultDir],
      getExcludedVaultPaths: () => [vaultDir],
      getAttributionCandidates: () => [
        {
          chatKind: 'session',
          sessionId: 'sess-vault',
          conversationId: null,
          chatId: null,
          chatTitle: 'Vault sync',
          cwds: [vaultDir],
          startedAt: now - 5_000,
          endedAt: null,
        },
      ],
      onAttributedPush: (ev) => {
        emittedVault.push(ev);
      },
      now: () => now,
      logger: silentLogger,
    });
    await detector.scanOnce({ seedOnly: true });
    await fs.writeFile(vaultLog, reflogLine(SHA_0, SHA_A, Math.floor(now / 1000), 'update by push'));
    expect(await detector.scanOnce()).toHaveLength(0);
    expect(emittedVault).toHaveLength(0);
  });

  it('resolves HEAD branch and SHA across loose refs, packed-refs, linked worktrees, and detached HEAD with zero subprocesses', async () => {
    const spawnSpy = vi.spyOn(childProcess, 'spawn');
    const execFileSpy = vi.spyOn(childProcess, 'execFile');
    const execSpy = vi.spyOn(childProcess, 'exec');

    const root = await mkTmp();
    const { repoDir, gitDir } = await makeFakeRepo(root, 'loose-repo', {
      branch: 'master',
      sha: SHA_A,
    });
    const { wtDir } = await makeFakeWorktree(repoDir, gitDir, 'feat-x', 'feat/x', SHA_B);
    const { repoDir: packedDir } = await makeFakeRepo(root, 'packed-repo', {
      branch: 'main',
      sha: SHA_C,
      packedRef: true,
    });
    const { repoDir: detachedDir, gitDir: detachedGitDir } = await makeFakeRepo(root, 'detached-repo');
    await fs.writeFile(path.join(detachedGitDir, 'HEAD'), `${SHA_D}\n`);

    expect(await readHeadStateFromDir(repoDir)).toEqual({ branch: 'master', sha: SHA_A });
    expect(await readHeadStateFromDir(wtDir)).toEqual({ branch: 'feat/x', sha: SHA_B });
    expect(await readHeadStateFromDir(packedDir)).toEqual({ branch: 'main', sha: SHA_C });
    expect(await readHeadStateFromDir(detachedDir)).toEqual({ branch: null, sha: SHA_D });
    expect(await readHeadShaFromDir(wtDir)).toBe(SHA_B);

    expect(spawnSpy).not.toHaveBeenCalled();
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('parses git push shell commands accurately and ignores quoted strings, dry-runs, and deletions', () => {
    const base = '/data/repo/.worktrees/feat-a';

    expect(detectGitPushCommands('git push', base)).toEqual([
      { cwd: base, targetBranches: [], pushAll: false },
    ]);
    expect(detectGitPushCommands('git push -u origin HEAD:master', base)).toEqual([
      { cwd: base, targetBranches: ['master'], pushAll: false },
    ]);
    expect(
      detectGitPushCommands(
        'git add . && git commit -m "fix git push detector" && git -C /data/repo push origin master',
        base,
      ),
    ).toEqual([{ cwd: '/data/repo', targetBranches: ['master'], pushAll: false }]);
    expect(detectGitPushCommands('cd /data/repo && GIT_TRACE=1 /usr/bin/git push --all', base)).toEqual([
      { cwd: '/data/repo', targetBranches: [], pushAll: true },
    ]);

    // Non-push commands and dry-run/delete pushes must not match
    expect(detectGitPushCommands('git commit -m "mention git push in message"', base)).toEqual([]);
    expect(detectGitPushCommands('grep "git push" apps/server/src/ci/push-detector.ts', base)).toEqual([]);
    expect(detectGitPushCommands('git push --dry-run origin master', base)).toEqual([]);
    expect(detectGitPushCommands('git push -n origin master', base)).toEqual([]);
    expect(detectGitPushCommands('git push --delete origin old-branch', base)).toEqual([]);
    expect(detectGitPushCommands('git push origin :old-branch', base)).toEqual([]);
  });

  it('rejects bystander worktrees on unrelated branches/commits and prioritizes explicit git-push tool calls', async () => {
    const root = await mkTmp();
    const { repoDir, gitDir } = await makeFakeRepo(root, 'repo', {
      branch: 'master',
      sha: SHA_B,
    });
    const { wtDir: wtUnmerged } = await makeFakeWorktree(
      repoDir,
      gitDir,
      'unmerged',
      'feat/unmerged',
      SHA_A,
    );
    const { wtDir: wtPusher } = await makeFakeWorktree(
      repoDir,
      gitDir,
      'pusher',
      'feat/ad-hoc',
      SHA_B,
    );

    const now = 1_765_401_000_000;
    const pushMaster: DetectedPush = {
      gitdir: gitDir,
      repoPath: repoDir,
      remote: 'origin',
      remoteUrl: null,
      branch: 'master',
      oldSha: SHA_A,
      newSha: SHA_B,
      pushedAt: now - 5_000,
    };

    // 1. Bystander worktree on an unmerged branch/commit MUST NOT absorb a push to master.
    expect(
      await attributePush(
        pushMaster,
        [
          {
            chatKind: 'session',
            sessionId: 'sess-unmerged',
            conversationId: 'conv-unmerged',
            chatId: null,
            chatTitle: 'Unmerged worktree agent',
            cwds: [wtUnmerged],
            startedAt: now - 60_000,
            endedAt: null,
          },
        ],
        now,
      ),
    ).toBeNull();

    // 2. Worktree that ran `git -C <main> push origin master` beats an idle/reading agent on master.
    const crossTreeWinner = await attributePush(
      pushMaster,
      [
        {
          chatKind: 'session',
          sessionId: 'sess-bystander-master',
          conversationId: null,
          chatId: null,
          chatTitle: 'Reading code on master',
          cwds: [repoDir],
          startedAt: now - 30_000,
          endedAt: null,
        },
        {
          chatKind: 'session',
          sessionId: 'sess-pusher-wt',
          conversationId: null,
          chatId: null,
          chatTitle: 'Worktree pusher',
          cwds: [wtPusher, repoDir],
          pushCommands: [
            {
              at: now - 7_000,
              cwd: repoDir,
              targetBranches: ['master'],
              pushAll: false,
            },
          ],
          startedAt: now - 60_000,
          endedAt: now - 4_000,
        },
      ],
      now,
    );
    expect(crossTreeWinner).toMatchObject({
      chatKind: 'session',
      sessionId: 'sess-pusher-wt',
    });

    // 3. An agent that pushed `feat/unmerged` must NOT steal a concurrent human push to `master`.
    expect(
      await attributePush(
        pushMaster,
        [
          {
            chatKind: 'session',
            sessionId: 'sess-pushed-other-branch',
            conversationId: null,
            chatId: null,
            chatTitle: 'Pushed own feature branch',
            cwds: [wtUnmerged],
            pushCommands: [
              {
                at: now - 6_000,
                cwd: wtUnmerged,
                targetBranches: ['feat/unmerged'],
                pushAll: false,
              },
            ],
            startedAt: now - 30_000,
            endedAt: null,
          },
        ],
        now,
      ),
    ).toBeNull();

    // 4. Worktree whose HEAD SHA === push.newSha matches HEAD:master push even without pushCommands (wrapper script fallback).
    const shaFallbackWinner = await attributePush(
      pushMaster,
      [
        {
          chatKind: 'session',
          sessionId: 'sess-unmerged',
          conversationId: null,
          chatId: null,
          chatTitle: 'Unmerged worktree',
          cwds: [wtUnmerged],
          startedAt: now - 30_000,
          endedAt: null,
        },
        {
          chatKind: 'session',
          sessionId: 'sess-sha-match',
          conversationId: null,
          chatId: null,
          chatTitle: 'Release script worktree',
          cwds: [wtPusher],
          startedAt: now - 30_000,
          endedAt: null,
        },
      ],
      now,
    );
    expect(shaFallbackWinner).toMatchObject({
      chatKind: 'session',
      sessionId: 'sess-sha-match',
    });
  });
});
