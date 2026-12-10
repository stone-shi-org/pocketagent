import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PushDetector,
  attributePush,
  parseReflogLine,
  readGitRemoteUrlFromCommonDir,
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
  opts: { branch?: string; remoteUrl?: string } = {},
): Promise<{ repoDir: string; gitDir: string }> {
  const repoDir = path.join(parent, name);
  const gitDir = path.join(repoDir, '.git');
  await fs.mkdir(path.join(gitDir, 'logs', 'refs', 'remotes', 'origin'), { recursive: true });
  await fs.writeFile(path.join(gitDir, 'HEAD'), `ref: refs/heads/${opts.branch ?? 'main'}\n`);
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
): Promise<{ wtDir: string; wtGitDir: string }> {
  const wtDir = path.join(mainRepoDir, '.worktrees', slug);
  const wtGitDir = path.join(mainGitDir, 'worktrees', slug);
  await fs.mkdir(wtDir, { recursive: true });
  await fs.mkdir(wtGitDir, { recursive: true });
  await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
  await fs.writeFile(path.join(wtGitDir, 'commondir'), '../..\n');
  await fs.writeFile(path.join(wtGitDir, 'HEAD'), `ref: refs/heads/${branch}\n`);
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

    // Pocket Agent turn that ran bash inside the repo -> attributed to planner chat!
    const attrPlanner = await attributePush(
      pushFeatB,
      [
        {
          chatKind: 'planner',
          sessionId: null,
          conversationId: null,
          chatId: 'pchat-9',
          chatTitle: 'Release coordinator',
          cwds: [repoDir],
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
});
