import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MergeVaultWorktreeResponse,
  NoteDocumentResponse,
  NoteVaultEvent,
  NoteVaultInfo,
  PlannerChat,
  TriggerVaultSyncResponse,
  VaultSyncConflictsResponse,
  VaultSyncStatus,
  VaultWorktreeDiffResponse,
  VaultWorktreeInfo,
  VaultWorktreesResponse,
} from '@pocketagent/protocol';
import { buildBatchModeGitSshCommand } from '../src/git/status.js';
import {
  assertNoForcePushArgv,
  parseDetailedGitStatus,
  resolveGitDir,
  type VaultWriteLockToken,
} from '../src/notes/sync.js';
import { treeRootOf } from '../src/git/worktree-paths.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

function sseResponse(dataLines: string[]): Response {
  const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function fakeCompletionResponse(content: string): Response {
  return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
}

function fakeToolCallResponse(name: string, args: Record<string, unknown>, id = 'call_1'): Response {
  return sseResponse([
    JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
          },
        },
      ],
    }),
  ]);
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      ...(env ?? {}),
    },
  }).trim();
}

function configureGitIdentity(repoDir: string, name = 'Stone Human', email = 'stone@example.com'): void {
  git(repoDir, ['config', 'user.name', name]);
  git(repoDir, ['config', 'user.email', email]);
}

interface GitPeerFixture {
  tmpRoot: string;
  bareRemote: string;
  peerB: string;
  cleanup: () => void;
}

/**
 * Creates a real local bare git remote (`origin`) + a second peer checkout
 * (`peerB`, simulating Obsidian desktop with Obsidian Git) with an initial
 * commit on branch `main`.
 */
function createBareAndPeerFixture(): GitPeerFixture {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketagent-notes-sync-'));
  const bareRemote = path.join(tmpRoot, 'vault-remote.git');
  const peerB = path.join(tmpRoot, 'obsidian-desktop');

  fs.mkdirSync(bareRemote, { recursive: true });
  git(bareRemote, ['init', '--bare', '--initial-branch=main']);

  git(tmpRoot, ['clone', bareRemote, peerB]);
  configureGitIdentity(peerB, 'Obsidian Desktop', 'obsidian@example.com');
  fs.writeFileSync(path.join(peerB, 'Welcome.md'), '# Welcome\n\nInitial line.\n');
  fs.writeFileSync(path.join(peerB, 'Daily.md'), '# Daily\n\n- item 1\n');
  git(peerB, ['add', '-A']);
  git(peerB, ['commit', '-m', 'Initial vault commit']);
  git(peerB, ['push', '-u', 'origin', 'main']);

  return {
    tmpRoot,
    bareRemote,
    peerB,
    cleanup: () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

async function cloneVaultViaApi(
  t: TestApp,
  remoteUrl: string,
  name = 'My Vault',
  folderName = 'my-vault',
): Promise<NoteVaultInfo> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: { cookie: t.cookie, 'content-type': 'application/json' },
    payload: {
      mode: 'clone',
      remoteUrl,
      parentDir: t.workspaceRoot,
      folderName,
      name,
    },
  });
  expect(res.statusCode).toBe(201);
  const vault = res.json<NoteVaultInfo>();
  configureGitIdentity(vault.path, 'Stone Human', 'stone@example.com');
  return vault;
}

describe('PA-190 (Notes 3): git sync engine, conflicts & opt-in worktrees', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    vi.restoreAllMocks();
  });

  describe('pure helpers & hard invariants', () => {
    it('assertNoForcePushArgv rejects every force-push flag and +refspec', () => {
      const sampleSha = '0123456789abcdef0123456789abcdef01234567';
      expect(() =>
        assertNoForcePushArgv(['push', 'origin', `${sampleSha}:refs/heads/main`]),
      ).not.toThrow();
      expect(() =>
        assertNoForcePushArgv(['push', 'origin', `${sampleSha}:refs/heads/master`]),
      ).not.toThrow();

      for (const bad of [
        ['push', '-f', 'origin', `${sampleSha}:refs/heads/main`],
        ['push', '--force', 'origin', `${sampleSha}:refs/heads/main`],
        ['push', '--force-with-lease', 'origin', `${sampleSha}:refs/heads/main`],
        ['push', '--force-with-lease=main:abc', 'origin', `${sampleSha}:refs/heads/main`],
        ['push', '--force-if-includes', 'origin', `${sampleSha}:refs/heads/main`],
        ['push', 'origin', `+${sampleSha}:refs/heads/main`],
        ['push', 'origin', '+HEAD:main'],
        ['push', '--all', 'origin'],
        ['push', '--branches', 'origin'],
        ['push', '--mirror', 'origin'],
      ]) {
        expect(() => assertNoForcePushArgv(bad), `expected ${bad.join(' ')} to throw`).toThrow(
          /Refusing/,
        );
      }
    });

    it('parseDetailedGitStatus extracts ahead, behind, upstream, and dirty paths', () => {
      const sample = [
        '# branch.oid 1234567890abcdef1234567890abcdef12345678',
        '# branch.head main',
        '# branch.upstream origin/main',
        '# branch.ab +3 -2',
        '1 .M N... 100644 100644 100644 abc def Notes/My Note.md',
        '? Inbox/New Idea.md',
      ].join('\n');
      expect(parseDetailedGitStatus(sample)).toEqual({
        branch: 'main',
        headOid: '1234567890abcdef1234567890abcdef12345678',
        hasUpstream: true,
        upstream: 'origin/main',
        ahead: 3,
        behind: 2,
        dirtyCount: 2,
        dirtyPaths: ['Notes/My Note.md', 'Inbox/New Idea.md'],
      });
    });
  });

  it('syncs edits round-trip between phone/web vault and Obsidian peer (Acceptance #1)', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // 1. Edit on PocketAgent (simulating phone/browser edit).
    const readRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=Welcome.md`,
      headers: { cookie: t.cookie },
    });
    const doc = readRes.json<NoteDocumentResponse>();

    const saveRes = await t.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: {
        path: 'Welcome.md',
        content: '# Welcome\n\nInitial line.\nAdded from phone.\n',
        baseVersion: doc.version,
      },
    });
    expect(saveRes.statusCode).toBe(200);

    // Manual "Sync now".
    const syncRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(syncRes.statusCode).toBe(200);
    const syncBody = syncRes.json<TriggerVaultSyncResponse>();
    expect(syncBody.syncStatus.state).toBe('idle');
    expect(syncBody.syncStatus.ahead).toBe(0);
    expect(syncBody.syncStatus.behind).toBe(0);
    expect(syncBody.syncStatus.lastSyncAt).not.toBeNull();
    expect(syncBody.syncStatus.lastError).toBeNull();

    // Commit used human's configured git identity.
    const lastAuthor = git(vault.path, ['log', '-1', '--format=%an <%ae>']);
    expect(lastAuthor).toBe('Stone Human <stone@example.com>');

    // Obsidian desktop peer pulls and sees the phone edit.
    git(fixture.peerB, ['pull', '--rebase']);
    expect(fs.readFileSync(path.join(fixture.peerB, 'Welcome.md'), 'utf8')).toContain(
      'Added from phone.',
    );

    // 2. Reverse direction: Obsidian desktop edits and pushes.
    fs.writeFileSync(
      path.join(fixture.peerB, 'Daily.md'),
      '# Daily\n\n- item 1\n- added on Obsidian desktop\n',
    );
    git(fixture.peerB, ['add', 'Daily.md']);
    git(fixture.peerB, ['commit', '-m', 'Obsidian desktop update']);
    git(fixture.peerB, ['push']);

    const events: NoteVaultEvent[] = [];
    const unsub = t.context.notesVaults.subscribeVaultEvents(vault.id, (e) => events.push(e));
    cleanups.push(unsub);

    const sync2Res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(sync2Res.statusCode).toBe(200);
    expect(sync2Res.json<TriggerVaultSyncResponse>().syncStatus.state).toBe('idle');

    // Vault file, search index, and SSE events reflect the remote edit.
    const readDaily = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=Daily.md`,
      headers: { cookie: t.cookie },
    });
    expect(readDaily.json<NoteDocumentResponse>().content).toContain('added on Obsidian desktop');
    expect(events.some((e) => e.type === 'sync_status')).toBe(true);
    expect(
      events.some((e) => e.type === 'file_changed' && e.path === 'Daily.md'),
    ).toBe(true);
  });

  it('supports Pause sync toggle and configurable interval sweep', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // Pause sync + set interval to 60s via PATCH /api/notes/vaults/:id.
    const pauseRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { syncPaused: true, syncIntervalSeconds: 60 },
    });
    expect(pauseRes.statusCode).toBe(200);
    const updated = pauseRes.json<NoteVaultInfo>();
    expect(updated.syncStatus?.paused).toBe(true);
    expect(updated.syncStatus?.state).toBe('paused');
    expect(updated.syncStatus?.intervalSeconds).toBe(60);

    // Make a local edit and run interval sweep far in the future: paused vault must NOT sync.
    fs.writeFileSync(path.join(vault.path, 'Paused.md'), '# Paused\n');
    await t.context.notesSync.sweepDueVaults(Date.now() + 120_000);
    expect(git(vault.path, ['status', '--porcelain'])).toContain('Paused.md');

    // Unpause and run sweep: now it commits and pushes.
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { syncPaused: false },
    });
    await t.context.notesSync.sweepDueVaults(Date.now() + 240_000);
    expect(git(vault.path, ['status', '--porcelain'])).toBe('');
    git(fixture.peerB, ['pull', '--rebase']);
    expect(fs.existsSync(path.join(fixture.peerB, 'Paused.md'))).toBe(true);
  });

  it('attributes coding-agent and Pocket Agent commits with agent name and session/chat ID', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // 1. Coding agent turn attribution.
    fs.writeFileSync(path.join(vault.path, 'AgentNote.md'), '# Written by Claude\n');
    await t.context.notesSync.syncVault(vault.id, 'post_turn', {
      kind: 'coding_agent',
      agentId: 'claude',
      agentDisplayName: 'Claude Code',
      sessionId: 'sess-xyz-123',
    });
    expect(git(vault.path, ['log', '-1', '--format=%an'])).toBe('claude via PocketAgent');
    expect(git(vault.path, ['log', '-1', '--format=%s'])).toContain('sess-xyz-123');

    // 2. Pocket Agent turn attribution (plus separate human commit when mixed).
    fs.writeFileSync(path.join(vault.path, 'PocketNote.md'), '# Written by Pocket Agent\n');
    fs.writeFileSync(path.join(vault.path, 'HumanNote.md'), '# Written by Human\n');
    await t.context.notesSync.syncVault(vault.id, 'post_turn', {
      kind: 'pocket_agent',
      agentName: 'Researcher',
      chatId: 'chat-abc-456',
      changedFiles: ['PocketNote.md'],
    });

    const logLines = git(vault.path, ['log', '-2', '--format=%an|%s']).split('\n');
    // Latest commit is the leftover human file; previous commit is the Pocket Agent's changedFile.
    expect(logLines[0]).toContain('Stone Human|Vault sync');
    expect(logLines[1]).toBe(
      'Pocket Agent (Researcher)|Notes update by Pocket Agent (Researcher) (chat chat-abc-456)',
    );
  });

  it('never runs sync while a coding session or Pocket Agent chat is mid-turn, then runs when idle (Acceptance #3)', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);
    const vaultReal = fs.realpathSync(vault.path);
    fs.writeFileSync(path.join(vault.path, 'DuringTurn.md'), '# Draft mid-turn\n');

    // Simulate coding session mid-turn in main vault tree.
    let busyTrees: string[] = [vaultReal];
    vi.spyOn(t.context.sessions, 'busyTreeRoots').mockImplementation(() => busyTrees);

    const deferredRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(deferredRes.statusCode).toBe(200);
    expect(deferredRes.json<TriggerVaultSyncResponse>().syncStatus.waitingForTurn).toBe(true);
    // Git must NOT have committed or pushed during the turn!
    expect(git(vault.path, ['status', '--porcelain'])).toContain('DuringTurn.md');

    // Now simulate a Pocket Agent chat ALSO mid-turn in the same vault.
    let busyDocs = new Set<string>([vault.id]);
    vi.spyOn(t.context.plannerChats, 'busyDocWorkspaceIds').mockImplementation(() => busyDocs);
    busyTrees = [];

    const stillDeferred = await t.context.notesSync.syncVault(vault.id, 'interval');
    expect(stillDeferred.waitingForTurn).toBe(true);
    expect(git(vault.path, ['status', '--porcelain'])).toContain('DuringTurn.md');

    // A coding session mid-turn in a linked `.worktrees/<branch>` must NOT block main vault sync!
    busyDocs = new Set<string>();
    busyTrees = [path.join(vaultReal, '.worktrees', 'reorg-big')];

    const unblocked = await t.context.notesSync.syncVault(vault.id, 'manual');
    expect(unblocked.waitingForTurn).toBe(false);
    expect(unblocked.state).toBe('idle');
    expect(git(vault.path, ['status', '--porcelain'])).toBe('');
  });

  it('pauses on conflict, aborts rebase cleanly, preserves both edits, and resolves without force-push (Acceptance #2)', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // Peer B edits line 3 and pushes.
    fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nRemote desktop edit.\n');
    git(fixture.peerB, ['add', 'Welcome.md']);
    git(fixture.peerB, ['commit', '-m', 'Desktop edit']);
    git(fixture.peerB, ['push']);

    // Vault A makes a conflicting edit on line 3.
    fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nServer phone edit.\n');

    // Trigger sync -> hits rebase conflict.
    const syncRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(syncRes.statusCode).toBe(200);
    const syncStatus = syncRes.json<TriggerVaultSyncResponse>().syncStatus;
    expect(syncStatus.state).toBe('conflict');
    expect(syncStatus.paused).toBe(true);
    expect(syncStatus.conflict?.files.map((f) => f.path)).toEqual(['Welcome.md']);

    // Rebase MUST be aborted cleanly — no leftover rebase state or conflict markers on disk!
    expect(fs.existsSync(path.join(vault.path, '.git', 'rebase-merge'))).toBe(false);
    expect(fs.existsSync(path.join(vault.path, '.git', 'rebase-apply'))).toBe(false);
    const diskContent = fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8');
    expect(diskContent).toBe('# Welcome\n\nServer phone edit.\n');
    expect(diskContent).not.toContain('<<<<<<<');

    // Subsequent interval sweep MUST NOT auto-resolve.
    await t.context.notesSync.sweepDueVaults(Date.now() + 600_000);
    const afterSweep = await t.context.notesSync.getSyncStatus(vault.id, false);
    expect(afterSweep.state).toBe('conflict');

    // GET /sync/conflicts shows BOTH sides without losing either edit.
    const conflictsRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/sync/conflicts`,
      headers: { cookie: t.cookie },
    });
    expect(conflictsRes.statusCode).toBe(200);
    const conflicts = conflictsRes.json<VaultSyncConflictsResponse>();
    expect(conflicts.files).toHaveLength(1);
    expect(conflicts.files[0]?.localContent).toBe('# Welcome\n\nServer phone edit.\n');
    expect(conflicts.files[0]?.remoteContent).toBe('# Welcome\n\nRemote desktop edit.\n');
    expect(conflicts.files[0]?.baseContent).toBe('# Welcome\n\nInitial line.\n');

    // Resolve by combining BOTH edits (`custom`) -> 2-parent merge commit + fast-forward push.
    const resolveRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: {
        resolutions: [
          {
            path: 'Welcome.md',
            choice: 'custom',
            content: '# Welcome\n\nServer phone edit.\nRemote desktop edit.\n',
          },
        ],
        resumeSync: true,
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    const resolvedStatus = resolveRes.json<TriggerVaultSyncResponse>().syncStatus;
    expect(resolvedStatus.state).toBe('idle');
    expect(resolvedStatus.paused).toBe(false);
    expect(resolvedStatus.conflict).toBeNull();
    expect(resolvedStatus.ahead).toBe(0);

    // Verify 2-parent merge commit (no history rewrite / no force-push) and peer receives both edits.
    const parents = git(vault.path, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
    expect(parents.length).toBe(3); // commit + 2 parents

    git(fixture.peerB, ['pull', '--rebase']);
    const peerContent = fs.readFileSync(path.join(fixture.peerB, 'Welcome.md'), 'utf8');
    expect(peerContent).toContain('Server phone edit.');
    expect(peerContent).toContain('Remote desktop edit.');
  });

  it('surfaces git auth/push failure messages directly in vault sync status', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // Install a pre-receive hook on bare remote rejecting push with a clear message.
    const hookPath = path.join(fixture.bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\necho "remote auth denied: SSH key rejected" >&2\nexit 1\n',
      { mode: 0o755 },
    );

    fs.writeFileSync(path.join(vault.path, 'Blocked.md'), '# Cannot push\n');
    const syncRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(syncRes.statusCode).toBe(200);
    const status = syncRes.json<TriggerVaultSyncResponse>().syncStatus;
    expect(status.state).toBe('error');
    expect(status.lastError).toContain('remote auth denied: SSH key rejected');
    expect(status.ahead).toBe(1);

    // Status is persisted and visible via GET /api/notes/vaults/:id/sync and GET /api/notes/vaults.
    const getStatusRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(getStatusRes.json<VaultSyncStatus>().lastError).toContain('SSH key rejected');
  });

  it('creates opt-in worktree, never pushes worktree branch before merge, previews diff, then merges and syncs (Acceptance #4)', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // Create opt-in reorganization worktree.
    const createWtRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branchName: 'reorg/folders' },
    });
    expect(createWtRes.statusCode).toBe(201);
    const wt = createWtRes.json<VaultWorktreeInfo>();
    expect(wt.branch).toBe('reorg/folders');
    expect(wt.cwd).toContain(`${path.sep}.worktrees${path.sep}`);

    // Make commits inside the worktree (simulating an agent reorganizing the vault).
    configureGitIdentity(wt.cwd, 'claude via PocketAgent', 'pocketagent@localhost');
    fs.mkdirSync(path.join(wt.cwd, 'Archive'), { recursive: true });
    fs.writeFileSync(path.join(wt.cwd, 'Archive', 'Index.md'), '# Archive Index\n\nReorganized!\n');
    git(wt.cwd, ['add', '-A']);
    git(wt.cwd, ['commit', '-m', 'Reorganize archive folder']);

    // Run vault sync multiple times: worktree branch MUST NEVER be pushed to remote,
    // and `.worktrees/` MUST NEVER be staged into main!
    for (let i = 0; i < 2; i++) {
      const syncRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/sync`,
        headers: { cookie: t.cookie },
      });
      expect(syncRes.statusCode).toBe(200);
    }

    const remoteHeads = git(fixture.bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
    expect(remoteHeads.split('\n')).toEqual(['refs/heads/main']);
    expect(remoteHeads).not.toContain('reorg/folders');
    expect(git(vault.path, ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('.worktrees');

    // List worktrees shows aheadOfMain === 1.
    const listWtRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/worktrees`,
      headers: { cookie: t.cookie },
    });
    expect(listWtRes.statusCode).toBe(200);
    const wtList = listWtRes.json<VaultWorktreesResponse>();
    expect(wtList.worktrees).toHaveLength(1);
    expect(wtList.worktrees[0]?.aheadOfMain).toBe(1);

    // Preview diff via GET /worktrees/diff?branch=reorg/folders.
    const diffRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/worktrees/diff?branch=${encodeURIComponent('reorg/folders')}`,
      headers: { cookie: t.cookie },
    });
    expect(diffRes.statusCode).toBe(200);
    const diff = diffRes.json<VaultWorktreeDiffResponse>();
    expect(diff.commits).toHaveLength(1);
    expect(diff.files.map((f) => f.path)).toEqual(['Archive/Index.md']);
    expect(diff.patch).toContain('Reorganized!');

    // Uncommitted change in worktree refuses merge with 409 worktree_dirty unless commitDirty is set.
    fs.writeFileSync(path.join(wt.cwd, 'Archive', 'Notes.md'), '# Uncommitted\n');
    const dirtyMerge = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees/merge`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branch: 'reorg/folders' },
    });
    expect(dirtyMerge.statusCode).toBe(409);

    // Merge with commitDirty: true -> merges into main, removes worktree & branch, and syncs to remote!
    const mergeRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees/merge`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branch: 'reorg/folders', commitDirty: true, removeWorktree: true },
    });
    expect(mergeRes.statusCode).toBe(200);
    const merged = mergeRes.json<MergeVaultWorktreeResponse>();
    expect(merged.mergedBranch).toBe('reorg/folders');
    expect(merged.mainBranch).toBe('main');
    expect(merged.worktreeRemoved).toBe(true);
    expect(merged.syncStatus.state).toBe('idle');

    // Remote STILL never got the worktree branch — only main was pushed with merged changes!
    const remoteHeadsAfter = git(fixture.bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
    expect(remoteHeadsAfter.split('\n')).toEqual(['refs/heads/main']);

    git(fixture.peerB, ['pull', '--rebase']);
    expect(fs.readFileSync(path.join(fixture.peerB, 'Archive', 'Index.md'), 'utf8')).toContain(
      'Reorganized!',
    );
    expect(fs.readFileSync(path.join(fixture.peerB, 'Archive', 'Notes.md'), 'utf8')).toContain(
      'Uncommitted',
    );
  });

  it('strips POCKETAGENT_* environment variables from child git processes', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    process.env.POCKETAGENT_SECRET_TEST_LEAK = 'must-never-leak';
    cleanups.push(() => {
      delete process.env.POCKETAGENT_SECRET_TEST_LEAK;
    });

    const t = await createTestApp();
    cleanups.push(t.cleanup);
    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    const dumpFile = path.join(fixture.tmpRoot, 'hook-env.txt');
    const hookPath = path.join(fixture.bareRemote, 'hooks', 'pre-receive');
    fs.writeFileSync(hookPath, `#!/bin/sh\nenv > "${dumpFile}"\nexit 0\n`, { mode: 0o755 });

    fs.writeFileSync(path.join(vault.path, 'EnvCheck.md'), '# Check\n');
    const res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(res.statusCode).toBe(200);
    const capturedEnv = fs.readFileSync(dumpFile, 'utf8');
    expect(capturedEnv).not.toContain('POCKETAGENT_SECRET_TEST_LEAK');
    expect(capturedEnv).not.toContain('POCKETAGENT_AUTH_TOKEN');
  });

  it('supports agent-assisted conflict resolution (disk choice), refuses incomplete resolution, and aborts conflicting worktree merges cleanly', async () => {
    const fixture = createBareAndPeerFixture();
    cleanups.push(fixture.cleanup);
    const t = await createTestApp();
    cleanups.push(t.cleanup);

    const vault = await cloneVaultViaApi(t, fixture.bareRemote);

    // 1. Create a 2-file conflict.
    fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nPeer B welcome.\n');
    fs.writeFileSync(path.join(fixture.peerB, 'Daily.md'), '# Daily\n\nPeer B daily.\n');
    git(fixture.peerB, ['add', '-A']);
    git(fixture.peerB, ['commit', '-m', 'Peer B both']);
    git(fixture.peerB, ['push']);

    fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal welcome.\n');
    fs.writeFileSync(path.join(vault.path, 'Daily.md'), '# Daily\n\nLocal daily.\n');

    const conflictSync = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync`,
      headers: { cookie: t.cookie },
    });
    expect(conflictSync.json<TriggerVaultSyncResponse>().syncStatus.state).toBe('conflict');

    // Incomplete resolution (missing Daily.md) MUST be refused — nothing auto-resolves.
    const partialRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: {
        resolutions: [{ path: 'Welcome.md', choice: 'local' }],
      },
    });
    expect(partialRes.statusCode).toBe(400);

    // Simulate an agent editing Welcome.md on disk to combine both sides, while user picks remote for Daily.md.
    fs.writeFileSync(
      path.join(vault.path, 'Welcome.md'),
      '# Welcome\n\nAgent combined local + Peer B.\n',
    );
    const resolveRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: {
        resolutions: [
          { path: 'Welcome.md', choice: 'disk' },
          { path: 'Daily.md', choice: 'remote' },
        ],
        resumeSync: true,
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json<TriggerVaultSyncResponse>().syncStatus.state).toBe('idle');
    expect(fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8')).toContain(
      'Agent combined local + Peer B.',
    );
    expect(fs.readFileSync(path.join(vault.path, 'Daily.md'), 'utf8')).toContain('Peer B daily.');

    // 2. Conflicting worktree merge aborts cleanly (409 merge_conflict, no MERGE_HEAD left) and discard cleans it up.
    const createWt = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branchName: 'reorg/conflict-test' },
    });
    expect(createWt.statusCode).toBe(201);
    const wt = createWt.json<VaultWorktreeInfo>();
    configureGitIdentity(wt.cwd);
    fs.writeFileSync(path.join(wt.cwd, 'Daily.md'), '# Daily\n\nWorktree rewrite.\n');
    git(wt.cwd, ['add', 'Daily.md']);
    git(wt.cwd, ['commit', '-m', 'Worktree edit']);

    // Conflicting edit on main.
    fs.writeFileSync(path.join(vault.path, 'Daily.md'), '# Daily\n\nMain rewrite.\n');
    git(vault.path, ['add', 'Daily.md']);
    git(vault.path, ['commit', '-m', 'Main edit']);

    const mergeConflict = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees/merge`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branch: 'reorg/conflict-test' },
    });
    expect(mergeConflict.statusCode).toBe(409);
    expect(fs.existsSync(path.join(vault.path, '.git', 'MERGE_HEAD'))).toBe(false);

    // Discard the conflicting worktree cleanly.
    const discardRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/worktrees/discard`,
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      payload: { branch: 'reorg/conflict-test' },
    });
    expect(discardRes.statusCode).toBe(204);
    expect(fs.existsSync(wt.cwd)).toBe(false);
  });

  describe('review regressions & edge cases', () => {
    it('never emits unhandled rejections when vault directory disappears or vault is deleted during sync (Must-Fix #1)', async () => {
      const rejections: unknown[] = [];
      const onRejection = (reason: unknown) => {
        rejections.push(reason);
      };
      process.on('unhandledRejection', onRejection);
      cleanups.push(() => {
        process.off('unhandledRejection', onRejection);
      });

      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Remove the vault directory on disk so realpath/git fails.
      fs.rmSync(vault.path, { recursive: true, force: true });

      const errStatus = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(errStatus.state).toBe('error');
      expect(errStatus.lastError).toBeTruthy();

      // Trigger background-style queued follow-up + delete vault from DB mid-flight.
      const vault2 = await cloneVaultViaApi(t, fixture.bareRemote, 'Deleted Vault', 'deleted-vault');
      const syncPromise = t.context.notesSync.syncVault(vault2.id, 'manual');
      // Queue a follow-up while first sync is active, then delete vault before follow-up completes.
      void t.context.notesSync.syncVault(vault2.id, 'interval').catch(() => undefined);
      t.context.docWorkspaces.delete(vault2.id);
      await syncPromise.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));

      expect(rejections).toEqual([]);
    });

    it('serializes editor saves and Pocket Agent turns against in-flight conflicting sync so rebase --abort never wipes edits (Must-Fix #2)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      let llmFetchCalled!: () => void;
      const llmFetchReady = new Promise<void>((r) => {
        llmFetchCalled = r;
      });
      const llmFetch = vi.fn().mockImplementation(async () => {
        llmFetchCalled();
        const next = toolCalls.shift();
        if (next) {
          return fakeToolCallResponse(next.name, next.args, `call_${Date.now()}`);
        }
        return fakeCompletionResponse('Done editing.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      // Set up a conflict on Welcome.md AND install a slow pre-fetch delay by making peer B push.
      fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nPeer B conflict line.\n');
      git(fixture.peerB, ['add', 'Welcome.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B edit']);
      git(fixture.peerB, ['push']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal conflict line.\n');

      // Spy on `runGit` to pause right before `git rebase --abort` while an editor PUT arrives.
      let releaseRebaseAbort!: () => void;
      let runGitSpy!: ReturnType<typeof vi.spyOn>;
      const rebaseAbortEntered = new Promise<void>((resolve) => {
        const origRunGit = (t.context.notesSync as unknown as {
          runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
        }).runGit.bind(t.context.notesSync);
        runGitSpy = vi.spyOn(
          t.context.notesSync as unknown as { runGit: typeof origRunGit },
          'runGit',
        ).mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'rebase' && argv[1] === '--abort') {
            resolve();
            await new Promise<void>((r) => {
              releaseRebaseAbort = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });
      });

      const syncPromise = t.context.notesSync.syncVault(vault.id, 'manual');
      await rebaseAbortEntered;

      // Read Daily.md version first so PUT passes optimistic concurrency check.
      const dailyBeforeRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Daily.md')}`,
        headers: authHeaders(t.cookie),
      });
      expect(dailyBeforeRes.statusCode).toBe(200);
      const dailyVersion = dailyBeforeRes.json<NoteDocumentResponse>().version;

      // Editor save arrives while sync is mid-rebase (holding vaultWriteLock).
      let editorSaveCompleted = false;
      const editorSavePromise = t.app
        .inject({
          method: 'PUT',
          url: `/api/notes/vaults/${vault.id}/note`,
          headers: authHeaders(t.cookie),
          payload: {
            path: 'Daily.md',
            content: '# Daily\n\n- saved during rebase\n',
            baseVersion: dailyVersion,
          },
        })
        .then((res) => {
          editorSaveCompleted = true;
          return res;
        });

      await new Promise((r) => setTimeout(r, 80));
      // Editor save MUST still be waiting for the lock while rebase --abort has not finished!
      expect(editorSaveCompleted).toBe(false);

      releaseRebaseAbort();
      const conflictStatus = await syncPromise;
      expect(conflictStatus.state).toBe('conflict');

      const saveRes = await editorSavePromise;
      expect(saveRes.statusCode).toBe(200);
      expect(fs.readFileSync(path.join(vault.path, 'Daily.md'), 'utf8')).toContain(
        'saved during rebase',
      );
      runGitSpy.mockRestore();

      // Resolve conflict cleanly so vault is idle again.
      const resolveRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
        headers: authHeaders(t.cookie),
        payload: {
          resolutions: [{ path: 'Welcome.md', choice: 'local' }],
          resumeSync: true,
        },
      });
      expect(resolveRes.statusCode).toBe(200);

      // Part (b): Pocket Agent turn starting *during* an in-flight sync waits on vaultWriteLock.
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Vault Sync Race Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      toolCalls.push({
        name: 'write_file',
        args: { path: 'AgentDuringSync.md', content: '# Written after sync lock\n' },
      });

      let releaseHold!: () => void;
      let holdEntered!: () => void;
      const holdStarted = new Promise<void>((r) => {
        holdEntered = r;
      });
      const lockHolder = t.context.notesSync.withVaultWriteLock(vault.id, async () => {
        holdEntered();
        await new Promise<void>((r) => {
          releaseHold = r;
        });
      });
      await holdStarted;

      const turnPromise = (async () => {
        for await (const _ev of t.context.plannerChats.sendMessage(chat.id, 'Create AgentDuringSync.md')) {
          // drain turn stream
        }
      })();
      await new Promise((r) => setTimeout(r, 80));
      // While the sync lock is held, the Pocket Agent turn has not even written the file yet.
      expect(fs.existsSync(path.join(vault.path, 'AgentDuringSync.md'))).toBe(false);

      releaseHold();
      await lockHolder;
      await llmFetchReady;
      await turnPromise;

      expect(fs.readFileSync(path.join(vault.path, 'AgentDuringSync.md'), 'utf8')).toContain(
        'Written after sync lock',
      );
      await waitForCondition(
        () => git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']).includes('AgentDuringSync.md'),
      );
    });

    it('never re-triggers a resolved conflict when remote advances before the resolution is pushed (Must-Fix #3)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // 1. Trigger a real conflict on Welcome.md.
      fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nPeer B R1.\n');
      git(fixture.peerB, ['add', 'Welcome.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B R1']);
      git(fixture.peerB, ['push']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal L1.\n');
      const conflictRes = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(conflictRes.state).toBe('conflict');

      // 2. Resolve with a custom combined text, keeping sync paused (`resumeSync: false`)
      //    so the 2-parent merge commit is NOT pushed yet.
      const resolveRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
        headers: authHeaders(t.cookie),
        payload: {
          resolutions: [
            { path: 'Welcome.md', choice: 'custom', content: '# Welcome\n\nCombined L1 + R1.\n' },
          ],
          resumeSync: false,
        },
      });
      expect(resolveRes.statusCode).toBe(200);
      expect(resolveRes.json<TriggerVaultSyncResponse>().syncStatus.state).toBe('paused');

      // 3. Before local pushes, Peer B pushes a NEW unrelated commit R2 touching Daily.md!
      fs.writeFileSync(path.join(fixture.peerB, 'Daily.md'), '# Daily\n\n- item 1\n- R2 item\n');
      git(fixture.peerB, ['add', 'Daily.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B R2']);
      git(fixture.peerB, ['push']);

      // 4. Resume and sync: MUST NOT re-conflict on Welcome.md!
      await t.context.notesSync.updateSettings(vault.id, { paused: false });
      const resync = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(resync.state).toBe('idle');
      expect(resync.conflict).toBeNull();
      expect(resync.ahead).toBe(0);
      expect(resync.behind).toBe(0);

      expect(fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8')).toContain(
        'Combined L1 + R1.',
      );
      expect(fs.readFileSync(path.join(vault.path, 'Daily.md'), 'utf8')).toContain('- R2 item');

      // Peer B pulls cleanly and sees the combined resolution too.
      git(fixture.peerB, ['pull', '--rebase']);
      expect(fs.readFileSync(path.join(fixture.peerB, 'Welcome.md'), 'utf8')).toContain(
        'Combined L1 + R1.',
      );
    });

    it('flushes syncs deferred behind RunQueue via sweepDueVaults and after runExclusiveOnMainVault (Must-Fix #4)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      const treeKey = treeRootOf(fs.realpathSync(vault.path));

      // Acquire RunQueue externally (simulating another exclusive op that does not emit onTreeIdle).
      const grant = t.context.webhooks.runQueue.tryAcquire(treeKey, 'external-op-1');
      expect(grant.granted).toBe(true);

      fs.writeFileSync(path.join(vault.path, 'Deferred.md'), '# Deferred edit\n');
      const deferred = await t.context.notesSync.syncVault(vault.id, 'interval');
      expect(deferred.waitingForTurn).toBe(true);

      // Release RunQueue WITHOUT emitting onTreeIdle; sweepDueVaults must flush it!
      t.context.webhooks.runQueue.release(treeKey, 'external-op-1');
      await t.context.notesSync.sweepDueVaults();

      const afterSweep = await t.context.notesSync.getSyncStatus(vault.id, true);
      expect(afterSweep.waitingForTurn).toBe(false);
      expect(afterSweep.state).toBe('idle');
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).toContain(
        'Deferred.md',
      );
    });

    it('handles created-then-renamed, created-then-deleted, and deleted-tracked paths in Pocket Agent changedFiles (Must-Fix #5)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Simulate a Pocket Agent turn that:
      // 1. created Temp.md then renamed it to Final.md (Temp.md no longer exists and was never tracked),
      // 2. created Scratch.md then deleted it (Scratch.md no longer exists and was never tracked),
      // 3. deleted tracked Daily.md (Daily.md missing from disk, still in git index).
      fs.writeFileSync(path.join(vault.path, 'Final.md'), '# Final note\n');
      fs.rmSync(path.join(vault.path, 'Daily.md'));

      const status = await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: 'Pocket Agent',
        chatId: 'chat-rename-del',
        turnId: 'turn-rename-del',
        changedFiles: ['Temp.md', 'Final.md', 'Scratch.md', 'Daily.md'],
      });
      expect(status.state).toBe('idle');
      expect(status.lastError).toBeNull();

      const logLine = git(vault.path, ['log', '-1', '--format=%an|%s']);
      expect(logLine).toContain('Pocket Agent');
      expect(logLine).toContain('chat-rename-del');

      const remoteTree = git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']);
      expect(remoteTree).toContain('Final.md');
      expect(remoteTree).not.toContain('Daily.md');
    });

    it('falls back to default PocketAgent git identity when user.name/user.email are unset (Must-Fix #6)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          notesSyncGitEnv: {
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
          },
        },
      );
      cleanups.push(t.cleanup);

      // Clone directly WITHOUT calling configureGitIdentity().
      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'clone',
          remoteUrl: fixture.bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'docker-no-identity',
          name: 'Docker Vault',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();

      // 1. Human sync commit succeeds with fallback identity.
      fs.writeFileSync(path.join(vault.path, 'DockerNote.md'), '# No gitconfig\n');
      const sync1 = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(sync1.state).toBe('idle');
      expect(git(vault.path, ['log', '-1', '--format=%an <%ae>'])).toBe(
        'PocketAgent <pocketagent@localhost>',
      );

      // 2. Conflict resolution merge succeeds without configured identity.
      git(fixture.peerB, ['pull', '--rebase']);
      fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nRemote Docker.\n');
      git(fixture.peerB, ['add', 'Welcome.md']);
      git(fixture.peerB, ['commit', '-m', 'Remote Docker']);
      git(fixture.peerB, ['push']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal Docker.\n');
      const conflict = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(conflict.state).toBe('conflict');

      const resolved = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
        headers: authHeaders(t.cookie),
        payload: {
          resolutions: [{ path: 'Welcome.md', choice: 'local' }],
          resumeSync: true,
        },
      });
      expect(resolved.statusCode).toBe(200);
      expect(resolved.json<TriggerVaultSyncResponse>().syncStatus.state).toBe('idle');

      // 3. Worktree merge with commitDirty succeeds without configured identity.
      const wtRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/worktrees`,
        headers: authHeaders(t.cookie),
        payload: { branchName: 'reorg/docker-id' },
      });
      expect(wtRes.statusCode).toBe(201);
      const wt = wtRes.json<VaultWorktreeInfo>();
      fs.writeFileSync(path.join(wt.cwd, 'WorktreeDocker.md'), '# From worktree\n');

      const mergeRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/worktrees/merge`,
        headers: authHeaders(t.cookie),
        payload: { branch: 'reorg/docker-id', commitDirty: true, removeWorktree: true },
      });
      expect(mergeRes.statusCode).toBe(200);
      expect(mergeRes.json<MergeVaultWorktreeResponse>().syncStatus.state).toBe('idle');
    });

    it('never executes repo-local git hooks (core.hooksPath=/dev/null hardening) (Must-Fix #7)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      const marker = path.join(fixture.tmpRoot, 'hook-ran.marker');
      const hooksDir = path.join(vault.path, '.evil-hooks');
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(
        path.join(hooksDir, 'pre-commit'),
        `#!/bin/sh\ntouch "${marker}"\nexit 1\n`,
        { mode: 0o755 },
      );
      git(vault.path, ['config', 'core.hooksPath', '.evil-hooks']);

      fs.writeFileSync(path.join(vault.path, 'SafeNote.md'), '# Hook must not execute\n');
      const status = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(status.state).toBe('idle');
      expect(fs.existsSync(marker)).toBe(false);
    });

    it('detects parent-dir coding session occupancy while keeping linked worktrees independent, and syncs unattached Pocket Agent vault edits (Should-Fix #1)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const llmFetch = vi.fn().mockImplementation(async () => {
        const next = toolCalls.shift();
        if (next) return fakeToolCallResponse(next.name, next.args, `call_${Date.now()}`);
        return fakeCompletionResponse('Edited vault file.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      // 1. Coding session in parent directory blocks vault sync.
      const parentDir = path.dirname(fs.realpathSync(vault.path));
      const busySpy = vi.spyOn(t.context.sessions, 'busyTreeRoots').mockReturnValue(new Set([parentDir]));
      fs.writeFileSync(path.join(vault.path, 'ParentBusy.md'), '# Wait for parent\n');
      const blocked = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(blocked.waitingForTurn).toBe(true);

      // 2. Coding session inside `.worktrees/<branch>` does NOT block main vault sync!
      const wtDir = path.join(fs.realpathSync(vault.path), '.worktrees', 'reorg-1');
      fs.mkdirSync(wtDir, { recursive: true });
      busySpy.mockReturnValue(new Set([wtDir]));
      const allowed = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(allowed.waitingForTurn).toBe(false);
      expect(allowed.state).toBe('idle');
      busySpy.mockRestore();

      // 3. Unattached Pocket Agent chat (no docWorkspaceId) writing into the vault triggers post-turn sync!
      const unattachedRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'General Chat', modelId: 'gpt-4o' },
      });
      expect(unattachedRes.statusCode).toBe(201);
      const unattached = unattachedRes.json<PlannerChat>();

      toolCalls.push({
        name: 'write_file',
        args: {
          path: path.join(vault.path, 'UnattachedEdit.md'),
          content: '# Written by unattached Pocket Agent\n',
        },
      });
      const unattachedTurn = (async () => {
        for await (const ev of t.context.plannerChats.sendMessage(
          unattached.id,
          'Write UnattachedEdit.md into vault',
        )) {
          if (ev.kind === 'permission_request') {
            const approveRes = await t.app.inject({
              method: 'POST',
              url: `/api/planner/chats/${encodeURIComponent(unattached.id)}/approvals/${encodeURIComponent(ev.id)}`,
              headers: authHeaders(t.cookie),
              payload: { decision: 'allow_once' },
            });
            expect(approveRes.statusCode).toBe(200);
          }
        }
      })();
      await unattachedTurn;

      await waitForCondition(
        () => git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']).includes('UnattachedEdit.md'),
      );
      const lastAuthor = git(vault.path, ['log', '-1', '--format=%an|%s']);
      expect(lastAuthor).toContain('Pocket Agent');
      expect(lastAuthor).toContain(unattached.id);
    });

    it('detects interrupted git operations without staging conflict markers and awaits in-flight sync on stop() (Should-Fix #2)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Simulate a server crash that left `.git/rebase-merge` behind + a dirty file.
      fs.mkdirSync(path.join(vault.path, '.git', 'rebase-merge'), { recursive: true });
      fs.writeFileSync(path.join(vault.path, 'UntrackedDirty.md'), '<<<<<<< conflict\n');

      const syncRes = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(syncRes.state).toBe('error');
      expect(syncRes.lastError).toMatch(/Interrupted git rebase/i);
      // MUST NOT have staged or committed the dirty file!
      expect(git(vault.path, ['status', '--porcelain'])).toContain('?? UntrackedDirty.md');

      // Status refresh also surfaces the interrupted git op as error.
      const statusRes = await t.context.notesSync.getSyncStatus(vault.id, true);
      expect(statusRes.state).toBe('error');
      expect(statusRes.lastError).toMatch(/Interrupted git rebase/i);

      // Clean up simulated state and verify `await stop()` waits for an active sync.
      fs.rmSync(path.join(vault.path, '.git', 'rebase-merge'), { recursive: true, force: true });
      fs.rmSync(path.join(vault.path, 'UntrackedDirty.md'));

      let releaseFetch!: () => void;
      const fetchEntered = new Promise<void>((resolve) => {
        const origRunGit = (t.context.notesSync as unknown as {
          runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
        }).runGit.bind(t.context.notesSync);
        vi.spyOn(
          t.context.notesSync as unknown as { runGit: typeof origRunGit },
          'runGit',
        ).mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'fetch') {
            resolve();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });
      });

      const activeSync = t.context.notesSync.syncVault(vault.id, 'manual');
      await fetchEntered;

      let stopResolved = false;
      const stopPromise = t.context.notesSync.stop(5000).then(() => {
        stopResolved = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(stopResolved).toBe(false);

      releaseFetch();
      await activeSync;
      await stopPromise;
      expect(stopResolved).toBe(true);
    });

    it('separates human UI edits from coding-agent commits and preserves multiple deferred agent attributions (Should-Fix #3)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // 1. Human saves a note via the UI API (records `actor='user'` in doc_file_versions).
      const uiSave = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: { path: 'HumanUi.md', content: '# Written by human in UI\n' },
      });
      expect(uiSave.statusCode).toBe(201);

      // Coding agent creates a separate note on disk.
      fs.writeFileSync(path.join(vault.path, 'AgentWork.md'), '# Written by Claude\n');

      const sync1 = await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'coding_agent',
        agentId: 'claude',
        agentDisplayName: 'claude',
        sessionId: 'sess-sep-1',
      });
      expect(sync1.state).toBe('idle');

      // AgentWork.md must be committed under `claude via PocketAgent`, HumanUi.md under `Stone Human`!
      const agentCommitAuthor = git(vault.path, ['log', '-1', '--format=%an', '--', 'AgentWork.md']);
      const humanCommitAuthor = git(vault.path, ['log', '-1', '--format=%an', '--', 'HumanUi.md']);
      expect(agentCommitAuthor).toBe('claude via PocketAgent');
      expect(humanCommitAuthor).toBe('Stone Human');

      // 2. Two coding agents defer behind an occupied vault; both are named when idle!
      const treeKey = treeRootOf(fs.realpathSync(vault.path));
      t.context.webhooks.runQueue.tryAcquire(treeKey, 'blocker-multi');
      fs.writeFileSync(path.join(vault.path, 'MultiAgent.md'), '# Combined agent work\n');

      await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'coding_agent',
        agentId: 'claude',
        agentDisplayName: 'claude',
        sessionId: 'sess-a1',
      });
      await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'coding_agent',
        agentId: 'codex',
        agentDisplayName: 'codex',
        sessionId: 'sess-b2',
      });

      t.context.webhooks.runQueue.release(treeKey, 'blocker-multi');
      await t.context.notesSync.sweepDueVaults();

      const multiMsg = git(vault.path, ['log', '-1', '--format=%s']);
      expect(multiMsg).toContain('claude');
      expect(multiMsg).toContain('codex');
      expect(multiMsg).toContain('sess-a1');
      expect(multiMsg).toContain('sess-b2');
    });

    it('reports non-zero ahead count when first push -u fails with no tracking upstream yet (Should-Fix #4)', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketagent-empty-remote-'));
      cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
      const emptyBare = path.join(tmpRoot, 'empty-remote.git');
      fs.mkdirSync(emptyBare, { recursive: true });
      git(emptyBare, ['init', '--bare', '--initial-branch=main']);

      // Reject the very first push so no upstream tracking branch is created.
      fs.writeFileSync(
        path.join(emptyBare, 'hooks', 'pre-receive'),
        '#!/bin/sh\necho "first push denied" >&2\nexit 1\n',
        { mode: 0o755 },
      );

      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const createRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'new',
          name: 'Brand New Remote Vault',
          parentDir: t.workspaceRoot,
          folderName: 'brand-new-vault',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const vault = createRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path);
      git(vault.path, ['remote', 'add', 'origin', emptyBare]);

      fs.writeFileSync(path.join(vault.path, 'FirstNote.md'), '# First\n');
      const status = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(status.state).toBe('error');
      expect(status.lastError).toContain('first push denied');
      expect(status.ahead).toBeGreaterThanOrEqual(1);
    });

    it('wakes deferred sync automatically via real plannerChats idle callback and attributes post-turn commit (Untested AC)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      let releaseSecondLlmCall!: () => void;
      let secondCallEntered!: () => void;
      const secondCallStarted = new Promise<void>((r) => {
        secondCallEntered = r;
      });
      let step = 0;

      const llmFetch = vi.fn().mockImplementation(async () => {
        step += 1;
        if (step === 1) {
          return fakeToolCallResponse(
            'write_file',
            { path: 'RealIdleWake.md', content: '# Created during real Pocket Agent turn\n' },
            'call_real_1',
          );
        }
        secondCallEntered();
        await new Promise<void>((r) => {
          releaseSecondLlmCall = r;
        });
        return fakeCompletionResponse('All done.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Real Idle Wake Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      // Start a real Pocket Agent turn (NO mocked busy sets!).
      const turnPromise = (async () => {
        for await (const _ev of t.context.plannerChats.sendMessage(chat.id, 'Create RealIdleWake.md')) {
          // drain turn stream
        }
      })();
      await secondCallStarted;

      // While the real turn is mid-flight, a manual sync MUST defer (`waitingForTurn: true`).
      const duringTurn = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(duringTurn.waitingForTurn).toBe(true);

      // Let the turn finish -> real `onTurnComplete` + `onAnyChatIdle` wake sync automatically!
      releaseSecondLlmCall();
      await turnPromise;

      await waitForCondition(async () => {
        if (!git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']).includes('RealIdleWake.md')) {
          return false;
        }
        const st = await t.context.notesSync.getSyncStatus(vault.id, false);
        return !st.waitingForTurn && st.state === 'idle';
      });
      const statusAfter = await t.context.notesSync.getSyncStatus(vault.id, true);
      expect(statusAfter.waitingForTurn).toBe(false);
      expect(statusAfter.state).toBe('idle');

      const logLine = git(vault.path, ['log', '-1', '--format=%an|%s']);
      expect(logLine).toContain('Pocket Agent');
      expect(logLine).toContain(chat.id);
    });
  });

  describe('re-review regressions (lock token, network unlock, gitignore, unattached occupancy, SSH & git hardening)', () => {
    it('prevents fire-and-forget work and stale tokens from bypassing withVaultWriteLock (Re-review Must-Fix #1)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Part (a): Direct interleaving proof — fire-and-forget spawned inside a locked callback
      // MUST NOT inherit "lock held", and a stale captured token MUST NOT bypass a subsequent holder.
      const events: string[] = [];
      let bgPromise!: Promise<void>;
      let staleToken!: VaultWriteLockToken;

      await t.context.notesSync.withVaultWriteLock(vault.id, async (token) => {
        staleToken = token;
        events.push('outer:start');
        // Explicit live token is re-entrant while outer holds the lock.
        await t.context.notesSync.withVaultWriteLock(
          vault.id,
          async () => {
            events.push('reentrant:inside');
          },
          token,
        );
        // Fire-and-forget WITHOUT token must wait until outer releases.
        bgPromise = t.context.notesSync.withVaultWriteLock(vault.id, async () => {
          events.push('bg:start');
          await new Promise((r) => setTimeout(r, 40));
          events.push('bg:end');
        });
        await new Promise((r) => setTimeout(r, 25));
        events.push('outer:end');
      });

      // Editor save arriving while `bg` holds the lock (and even a caller passing `staleToken`)
      // MUST wait until `bg` releases!
      const editorAfter = t.context.notesSync.withVaultWriteLock(
        vault.id,
        async () => {
          events.push('editor:save');
        },
        staleToken,
      );
      await Promise.all([bgPromise, editorAfter]);
      expect(events).toEqual([
        'outer:start',
        'reentrant:inside',
        'outer:end',
        'bg:start',
        'bg:end',
        'editor:save',
      ]);

      // Part (b): Exact rename -> commitScopedPaths -> deferred flushDeferredForVault -> rebase --abort
      // interleaving from re-review #1: editor save MUST wait for background rebase --abort.
      fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nPeer B rename race.\n');
      git(fixture.peerB, ['add', 'Welcome.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B conflict']);
      git(fixture.peerB, ['push']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal rename race.\n');
      git(vault.path, ['add', 'Welcome.md']);
      git(vault.path, ['commit', '-m', 'Local conflict']);

      let releaseRebaseAbort!: () => void;
      let deferredTriggered = false;
      const rebaseAbortEntered = new Promise<void>((resolve) => {
        const origRunGit = (t.context.notesSync as unknown as {
          runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
        }).runGit.bind(t.context.notesSync);
        vi.spyOn(
          t.context.notesSync as unknown as { runGit: typeof origRunGit },
          'runGit',
        ).mockImplementation(async (cwd, argv, opts) => {
          // While `commitScopedPaths` is inside `runExclusiveOnMainVault` holding RunQueue,
          // trigger an interval sync so it defers and gets flushed fire-and-forget in `finally`!
          if (!deferredTriggered && argv[0] === 'add' && argv.includes('Journal.md')) {
            deferredTriggered = true;
            await t.context.notesSync.syncVault(vault.id, 'interval');
          }
          if (argv[0] === 'rebase' && argv[1] === '--abort') {
            resolve();
            await new Promise<void>((r) => {
              releaseRebaseAbort = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });
      });

      // Capture Daily.md's current version hash before rename (content is preserved in Journal.md).
      const dailyVersionBefore = (
        await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Daily.md')}`,
          headers: authHeaders(t.cookie),
        })
      ).json<NoteDocumentResponse>().version;

      const renameRes = await t.context.notesLinks.executeRename(vault.id, 'Daily.md', 'Journal.md', {
        updateLinks: true,
      });
      expect(renameRes.ok).toBe(true);
      await rebaseAbortEntered;

      let editorSaveFinished = false;
      const editorSavePromise = t.app
        .inject({
          method: 'PUT',
          url: `/api/notes/vaults/${vault.id}/note`,
          headers: authHeaders(t.cookie),
          payload: {
            path: 'Journal.md',
            content: '# Journal\n\n- preserved across background flush rebase abort\n',
            baseVersion: dailyVersionBefore,
          },
        })
        .then((res) => {
          editorSaveFinished = true;
          return res;
        });

      await new Promise((r) => setTimeout(r, 80));
      // Background flushed sync MUST genuinely hold the lock — editor save MUST wait!
      expect(editorSaveFinished).toBe(false);

      releaseRebaseAbort();
      const saveRes = await editorSavePromise;
      expect(saveRes.statusCode).toBe(200);
      expect(fs.readFileSync(path.join(vault.path, 'Journal.md'), 'utf8')).toContain(
        'preserved across background flush rebase abort',
      );
    });

    it('serializes doc-workspace file upload and PlannerChatService.undoTurn behind withVaultWriteLock (Re-review Must-Fix #2)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const llmFetch = vi.fn().mockImplementation(async () => {
        const next = toolCalls.shift();
        if (next) return fakeToolCallResponse(next.name, next.args, `call_${Date.now()}`);
        return fakeCompletionResponse('Done.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      // Part (a): `POST /api/doc-workspaces/:id/files/upload` waits for `withVaultWriteLock`.
      let releaseUploadHold!: () => void;
      let uploadHoldReady!: () => void;
      const uploadHoldEntered = new Promise<void>((r) => {
        uploadHoldReady = r;
      });
      const uploadHolder = t.context.notesSync.withVaultWriteLock(vault.id, async () => {
        uploadHoldReady();
        await new Promise<void>((r) => {
          releaseUploadHold = r;
        });
      });
      await uploadHoldEntered;

      let uploadCompleted = false;
      const uploadPromise = t.app
        .inject({
          method: 'POST',
          url: `/api/doc-workspaces/${vault.id}/files/upload?name=Uploaded.md`,
          headers: {
            cookie: t.cookie,
            'content-type': 'text/markdown',
          },
          payload: '# Uploaded while locked\n',
        })
        .then((res) => {
          uploadCompleted = true;
          return res;
        });

      await new Promise((r) => setTimeout(r, 80));
      expect(uploadCompleted).toBe(false);

      releaseUploadHold();
      await uploadHolder;
      const uploadRes = await uploadPromise;
      expect(uploadRes.statusCode).toBe(201);
      expect(fs.readFileSync(path.join(vault.path, 'Uploaded.md'), 'utf8')).toContain(
        'Uploaded while locked',
      );

      // Part (b): `PlannerChatService.undoTurn` waits for `withVaultWriteLock`.
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Undo Lock Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      toolCalls.push({
        name: 'write_file',
        args: { path: 'UndoTarget.md', content: '# Created by agent\n' },
      });
      let recordedTurnId = '';
      for await (const ev of t.context.plannerChats.sendMessage(chat.id, 'Create UndoTarget.md')) {
        if (ev.kind === 'turn_complete' && ev.turnId) {
          recordedTurnId = ev.turnId;
        }
      }
      expect(recordedTurnId).toBeTruthy();
      await waitForCondition(async () => {
        const st = await t.context.notesSync.getSyncStatus(vault.id, false);
        return st.state === 'idle' && !st.waitingForTurn;
      });

      let releaseUndoHold!: () => void;
      let undoHoldReady!: () => void;
      const undoHoldEntered = new Promise<void>((r) => {
        undoHoldReady = r;
      });
      const undoHolder = t.context.notesSync.withVaultWriteLock(vault.id, async () => {
        undoHoldReady();
        await new Promise<void>((r) => {
          releaseUndoHold = r;
        });
      });
      await undoHoldEntered;

      let undoCompleted = false;
      const undoPromise = t.context.plannerChats.undoTurn(chat.id, recordedTurnId).then((res) => {
        undoCompleted = true;
        return res;
      });

      await new Promise((r) => setTimeout(r, 80));
      expect(undoCompleted).toBe(false);

      releaseUndoHold();
      await undoHolder;
      const undoOutcome = await undoPromise;
      expect(undoOutcome.ok).toBe(true);
      expect(fs.existsSync(path.join(vault.path, 'UndoTarget.md'))).toBe(false);
    });

    it('releases vault write lock across git fetch/push and Pocket Agent bash commands (Re-review Must-Fix #3)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const llmFetch = vi.fn().mockImplementation(async () => {
        const next = toolCalls.shift();
        if (next) return fakeToolCallResponse(next.name, next.args, `call_${Date.now()}`);
        return fakeCompletionResponse('Bash done.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      fs.writeFileSync(path.join(vault.path, 'LocalChange.md'), '# Local\n');

      // Pause inside `git fetch` AND `git push` and verify editor PUT completes IMMEDIATELY during both!
      let releaseFetch!: () => void;
      let releasePush!: () => void;
      let fetchReady!: () => void;
      let pushReady!: () => void;
      const fetchEntered = new Promise<void>((r) => {
        fetchReady = r;
      });
      const pushEntered = new Promise<void>((r) => {
        pushReady = r;
      });

      const origRunGit = (t.context.notesSync as unknown as {
        runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
      }).runGit.bind(t.context.notesSync);
      const runGitSpy = vi
        .spyOn(t.context.notesSync as unknown as { runGit: typeof origRunGit }, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'fetch') {
            fetchReady();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          } else if (argv[0] === 'push') {
            pushReady();
            await new Promise<void>((r) => {
              releasePush = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });

      const dailyRes1 = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/note?path=Daily.md`,
        headers: authHeaders(t.cookie),
      });
      const v1 = dailyRes1.json<NoteDocumentResponse>().version;

      const syncPromise = t.context.notesSync.syncVault(vault.id, 'manual');
      await fetchEntered;

      // Editor save MUST complete immediately while `git fetch` is still blocked!
      const saveDuringFetch = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: {
          path: 'Daily.md',
          content: '# Daily\n\n- saved during fetch\n',
          baseVersion: v1,
        },
      });
      expect(saveDuringFetch.statusCode).toBe(200);
      const v2 = saveDuringFetch.json<{ version: string }>().version;

      releaseFetch();
      await pushEntered;

      // Editor save MUST also complete immediately while `git push` is still blocked!
      const saveDuringPush = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: {
          path: 'Daily.md',
          content: '# Daily\n\n- saved during push\n',
          baseVersion: v2,
        },
      });
      expect(saveDuringPush.statusCode).toBe(200);

      releasePush();
      const finalStatus = await syncPromise;
      runGitSpy.mockRestore();

      expect(finalStatus.state).toBe('idle');
      // The save made during `fetch` was committed in Phase 3 and pushed to remote!
      expect(git(fixture.bareRemote, ['show', 'main:Daily.md'])).toContain('saved during fetch');
      // The save made during `push` survived cleanly on disk and is reflected in dirtyCount!
      expect(fs.readFileSync(path.join(vault.path, 'Daily.md'), 'utf8')).toContain(
        'saved during push',
      );
      expect(finalStatus.dirtyCount).toBe(1);

      // Part (b): Pocket Agent `bash` running in the vault does NOT stall editor saves,
      // while still preventing sync from running mid-turn!
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Bash Vault Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      // Approve `bash` globally so the turn executes immediately without blocking on approval.
      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/tools/bash',
        headers: authHeaders(t.cookie),
        payload: { globalRule: 'allow' },
      });

      const markerStart = path.join(fixture.tmpRoot, 'bash-started.marker');
      const markerRelease = path.join(fixture.tmpRoot, 'bash-release.marker');
      toolCalls.push({
        name: 'bash',
        args: {
          cwd: vault.path,
          command: `touch "${markerStart}" && while [ ! -f "${markerRelease}" ]; do sleep 0.02; done`,
        },
      });

      const bashTurn = (async () => {
        for await (const ev of t.context.plannerChats.sendMessage(chat.id, 'Run shell in vault')) {
          if (ev.kind === 'permission_request') {
            await t.app.inject({
              method: 'POST',
              url: `/api/planner/chats/${encodeURIComponent(chat.id)}/approvals/${encodeURIComponent(ev.id)}`,
              headers: authHeaders(t.cookie),
              payload: { decision: 'allow_once' },
            });
          }
        }
      })();

      await waitForCondition(() => fs.existsSync(markerStart));

      // While `bash` is still running, sync MUST defer, yet an editor PUT MUST complete immediately!
      const syncDuringBash = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(syncDuringBash.waitingForTurn).toBe(true);

      const v3 = (
        await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/note?path=Daily.md`,
          headers: authHeaders(t.cookie),
        })
      ).json<NoteDocumentResponse>().version;
      const saveDuringBash = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: {
          path: 'Daily.md',
          content: '# Daily\n\n- saved during bash\n',
          baseVersion: v3,
        },
      });
      expect(saveDuringBash.statusCode).toBe(200);

      fs.writeFileSync(markerRelease, 'go');
      await bashTurn;
    });

    it('drops gitignored untracked paths in changedFiles and commitScopedPaths without failing git add (Re-review Must-Fix #4)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      fs.writeFileSync(path.join(vault.path, '.gitignore'), 'Assets/\n*.tmp\n');
      git(vault.path, ['add', '.gitignore']);
      git(vault.path, ['commit', '-m', 'Add gitignore']);
      git(vault.path, ['push']);

      fs.mkdirSync(path.join(vault.path, 'Assets'), { recursive: true });
      fs.writeFileSync(path.join(vault.path, 'Assets', 'a.png'), Buffer.from([137, 80, 78, 71]));
      fs.writeFileSync(path.join(vault.path, 'AgentNote.md'), '# Tracked note\n');

      const status = await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: 'Pocket Agent',
        chatId: 'chat-ignored',
        turnId: 'turn-ignored',
        changedFiles: ['AgentNote.md', 'Assets/a.png'],
      });
      expect(status.state).toBe('idle');
      expect(status.lastError).toBeNull();

      const lastLog = git(vault.path, ['log', '-1', '--format=%an|%s']);
      expect(lastLog).toContain('Pocket Agent');
      expect(lastLog).toContain('chat-ignored');
      const remoteTree = git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']);
      expect(remoteTree).toContain('AgentNote.md');
      expect(remoteTree).not.toContain('Assets/a.png');

      // `commitScopedPaths` with a mix of normal + ignored paths also succeeds cleanly.
      fs.writeFileSync(path.join(vault.path, 'ScopedOk.md'), '# Scoped\n');
      fs.writeFileSync(path.join(vault.path, 'scratch.tmp'), 'ignored');
      const sha = await t.context.notesSync.commitScopedPaths(
        vault.id,
        ['ScopedOk.md', 'scratch.tmp'],
        'Scoped commit with ignored path',
      );
      expect(sha).toBeTruthy();
      expect(git(vault.path, ['ls-tree', '-r', '--name-only', 'HEAD'])).toContain('ScopedOk.md');
      expect(git(vault.path, ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain('scratch.tmp');
    });

    it('keeps an unattached Pocket Agent chat occupying a vault between tool calls for the whole turn (Re-review Must-Fix #5)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      let betweenToolsEntered!: () => void;
      const betweenToolsReady = new Promise<void>((r) => {
        betweenToolsEntered = r;
      });
      let releaseBetweenTools!: () => void;
      let llmStep = 0;
      let targetVaultPath = '';

      const llmFetch = vi.fn().mockImplementation(async () => {
        llmStep += 1;
        if (llmStep === 1) {
          return fakeToolCallResponse(
            'write_file',
            { path: path.join(targetVaultPath, 'Step1.md'), content: '# Step 1\n' },
            'call_step1',
          );
        }
        if (llmStep === 2) {
          // Tool call #1 finished, tool call #2 has NOT started yet — zero tools currently running!
          betweenToolsEntered();
          await new Promise<void>((r) => {
            releaseBetweenTools = r;
          });
          return fakeToolCallResponse(
            'write_file',
            { path: path.join(targetVaultPath, 'Step2.md'), content: '# Step 2\n' },
            'call_step2',
          );
        }
        return fakeCompletionResponse('Both steps finished.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });
      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/tools/write_file',
        headers: authHeaders(t.cookie),
        payload: { globalRule: 'allow' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      targetVaultPath = vault.path;

      // Unattached chat (no docWorkspaceId).
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Unattached Multi-Tool Chat', modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      // Approve `write_file` for this test turn via `resolveApproval` as each tool call arrives.
      const runWithApprovals = async (
        stream: AsyncGenerator<{ kind: string; id?: string }>,
      ): Promise<void> => {
        for await (const ev of stream) {
          if (ev.kind === 'permission_request' && ev.id) {
            await runWithApprovals(
              t.context.plannerChats.resolveApproval(chat.id, ev.id, 'allow_once'),
            );
          }
        }
      };

      const turnPromise = runWithApprovals(
        t.context.plannerChats.sendMessage(chat.id, 'Write Step1 and Step2'),
      );

      await betweenToolsReady;

      // Between tool calls (no tool executing right now!), the vault MUST STILL be occupied!
      expect(t.context.plannerChats.busyDocWorkspaceIds().has(vault.id)).toBe(true);
      const midTurnSync = await t.context.notesSync.syncVault(vault.id, 'interval');
      expect(midTurnSync.waitingForTurn).toBe(true);
      // Step1.md must NOT have been pushed mid-turn under human identity!
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).not.toContain(
        'Step1.md',
      );

      releaseBetweenTools();
      await turnPromise;

      await waitForCondition(async () => {
        const tree = git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']);
        if (!tree.includes('Step1.md') || !tree.includes('Step2.md')) return false;
        const st = await t.context.notesSync.getSyncStatus(vault.id, false);
        return st.state === 'idle' && !st.waitingForTurn;
      });
      expect(t.context.plannerChats.busyDocWorkspaceIds().has(vault.id)).toBe(false);
      const commitAuthor = git(vault.path, ['log', '-1', '--format=%an|%s', '--', 'Step1.md']);
      expect(commitAuthor).toContain('Pocket Agent');
      expect(commitAuthor).toContain(chat.id);
    });

    it('preserves user GIT_SSH_COMMAND, core.sshCommand, and GIT_SSH while enforcing BatchMode=yes (Re-review Must-Fix #6)', async () => {
      expect(buildBatchModeGitSshCommand({})).toBe('ssh -o BatchMode=yes');
      expect(
        buildBatchModeGitSshCommand({ GIT_SSH_COMMAND: 'ssh -i ~/.ssh/obsidian -F ~/.ssh/alt' }),
      ).toBe('ssh -i ~/.ssh/obsidian -F ~/.ssh/alt -o BatchMode=yes');
      expect(
        buildBatchModeGitSshCommand({ GIT_SSH_COMMAND: 'ssh -o BatchMode=no -i ~/.ssh/obsidian' }),
      ).toBe('ssh -o BatchMode=no -i ~/.ssh/obsidian');
      expect(buildBatchModeGitSshCommand({}, 'ssh -i /custom/vault_ed25519')).toBe(
        'ssh -i /custom/vault_ed25519 -o BatchMode=yes',
      );
      expect(buildBatchModeGitSshCommand({ GIT_SSH: "/opt/my ssh/bin's" })).toBe(
        "'/opt/my ssh/bin'\\''s' -o BatchMode=yes",
      );

      // Integration check: repo `core.sshCommand` is preserved and gets `-o BatchMode=yes` on push.
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      git(vault.path, ['config', 'core.sshCommand', 'ssh -i /tmp/custom-vault-key']);

      const dumpFile = path.join(fixture.tmpRoot, 'ssh-env.txt');
      fs.writeFileSync(
        path.join(fixture.bareRemote, 'hooks', 'pre-receive'),
        `#!/bin/sh\necho "$GIT_SSH_COMMAND" > "${dumpFile}"\nexit 0\n`,
        { mode: 0o755 },
      );

      fs.writeFileSync(path.join(vault.path, 'SshPreserve.md'), '# SSH check\n');
      const res = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(res.state).toBe('idle');
      const captured = fs.readFileSync(dumpFile, 'utf8').trim();
      expect(captured).toContain('ssh -i /tmp/custom-vault-key');
      expect(captured).toContain('-o BatchMode=yes');
    });

    it('handles merge.ff=only, commit.gpgsign=true, REVERT_HEAD/BISECT_LOG/gitdir files, parent-dir non-attribution, and empty changedFiles (Re-review Should-Fix)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // 1. `merge.ff=only` + `commit.gpgsign=true` must NOT break commits or post-resolution merges.
      git(vault.path, ['config', 'merge.ff', 'only']);
      git(vault.path, ['config', 'commit.gpgsign', 'true']);
      git(vault.path, ['config', 'gpg.program', '/nonexistent/gpg-must-not-run']);

      fs.writeFileSync(path.join(fixture.peerB, 'Welcome.md'), '# Welcome\n\nPeer B ff-only.\n');
      git(fixture.peerB, ['add', 'Welcome.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B ff-only']);
      git(fixture.peerB, ['push']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nLocal ff-only.\n');
      const conflictRes = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(conflictRes.state).toBe('conflict');

      const resolved = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/sync/conflicts/resolve`,
        headers: authHeaders(t.cookie),
        payload: {
          resolutions: [{ path: 'Welcome.md', choice: 'custom', content: '# Welcome\n\nResolved ff-only.\n' }],
          resumeSync: false,
        },
      });
      expect(resolved.statusCode).toBe(200);

      // Peer B advances again -> next sync uses `git merge --no-ff --no-edit` (succeeds despite merge.ff=only!).
      fs.writeFileSync(path.join(fixture.peerB, 'Daily.md'), '# Daily\n\n- ff-only delta\n');
      git(fixture.peerB, ['add', 'Daily.md']);
      git(fixture.peerB, ['commit', '-m', 'Peer B delta']);
      git(fixture.peerB, ['push']);

      await t.context.notesSync.updateSettings(vault.id, { paused: false });
      const resync = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(resync.state).toBe('idle');
      expect(fs.readFileSync(path.join(vault.path, 'Welcome.md'), 'utf8')).toContain('Resolved ff-only.');
      expect(fs.readFileSync(path.join(vault.path, 'Daily.md'), 'utf8')).toContain('ff-only delta');

      // 2. REVERT_HEAD, BISECT_LOG, and `.git` file (`gitdir:`) detection + commitScopedPaths & worktree merge guard.
      fs.writeFileSync(path.join(vault.path, '.git', 'REVERT_HEAD'), 'deadbeef\n');
      expect(await t.context.notesSync.detectInterruptedGitOp(vault.path)).toContain('REVERT_HEAD');
      fs.writeFileSync(path.join(vault.path, 'BlockedScoped.md'), '# Should not commit\n');
      expect(
        await t.context.notesSync.commitScopedPaths(vault.id, ['BlockedScoped.md'], 'Should skip'),
      ).toBeNull();
      fs.rmSync(path.join(vault.path, '.git', 'REVERT_HEAD'));

      fs.writeFileSync(path.join(vault.path, '.git', 'BISECT_LOG'), '# bisect\n');
      expect(await t.context.notesSync.detectInterruptedGitOp(vault.path)).toContain('BISECT_LOG');
      fs.rmSync(path.join(vault.path, '.git', 'BISECT_LOG'));
      fs.rmSync(path.join(vault.path, 'BlockedScoped.md'));

      // `.git` file layout (linked worktree uses `.git` file pointing to `<main>/.git/worktrees/<name>`).
      const wtRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/worktrees`,
        headers: authHeaders(t.cookie),
        payload: { branchName: 'reorg/gitdir-check' },
      });
      expect(wtRes.statusCode).toBe(201);
      const wt = wtRes.json<VaultWorktreeInfo>();
      const wtGitDir = await resolveGitDir(wt.cwd);
      expect(wtGitDir).toBeTruthy();
      fs.writeFileSync(path.join(wtGitDir!, 'REVERT_HEAD'), 'deadbeef\n');
      expect(await t.context.notesSync.detectInterruptedGitOp(wt.cwd)).toContain('REVERT_HEAD');
      const blockedMerge = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/worktrees/merge`,
        headers: authHeaders(t.cookie),
        payload: { branch: 'reorg/gitdir-check' },
      });
      expect(blockedMerge.statusCode).toBe(422);
      expect(blockedMerge.json<{ error: { message: string } }>().error.message).toMatch(
        /REVERT_HEAD/,
      );
      fs.rmSync(path.join(wtGitDir!, 'REVERT_HEAD'));
      await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/worktrees/discard`,
        headers: authHeaders(t.cookie),
        payload: { branch: 'reorg/gitdir-check' },
      });

      // 3. Parent-dir coding session completing its turn MUST NOT attribute dirty child-vault files to it.
      fs.writeFileSync(path.join(vault.path, 'UnrelatedHuman.md'), '# Human dirty note\n');
      const parentDir = path.dirname(fs.realpathSync(vault.path));
      const getSessionSpy = vi.spyOn(t.context.sessions, 'get').mockReturnValue({
        id: 'parent-sess-1',
        spec: { agent: 'claude', agentDisplayName: 'Claude', cwd: parentDir },
      } as unknown as ReturnType<typeof t.context.sessions.get>);

      await (
        t.context.notesSync as unknown as { handleCodingSessionTurnComplete: (id: string) => Promise<void> }
      ).handleCodingSessionTurnComplete('parent-sess-1');
      getSessionSpy.mockRestore();

      // UnrelatedHuman.md must remain uncommitted (NOT committed under `claude via PocketAgent`)!
      expect(git(vault.path, ['status', '--porcelain'])).toContain('UnrelatedHuman.md');

      // 4. Pocket Agent attribution with empty `changedFiles: []` or undefined does NOT steal human UI edits.
      const uiSave = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: { path: 'UiOwned.md', content: '# UI owned\n' },
      });
      expect(uiSave.statusCode).toBe(201);
      fs.rmSync(path.join(vault.path, 'UnrelatedHuman.md'));

      const syncEmpty = await t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: 'Pocket Agent',
        chatId: 'chat-no-edits',
        changedFiles: [],
      });
      expect(syncEmpty.state).toBe('idle');
      expect(git(vault.path, ['log', '-1', '--format=%an', '--', 'UiOwned.md'])).toBe('Stone Human');
    });
  });

  describe('round-3 review regressions (explicit push refspec, fetch-phase agent attribution, slow non-shell tool barrier & coalesced fetch)', () => {
    it('pushes an explicit <headSha>:refs/heads/<branch> refspec rather than bare HEAD and never pushes a concurrently checked-out branch (Round-3 Must-Fix #1)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      fs.writeFileSync(path.join(vault.path, 'ExplicitRef.md'), '# Explicit refspec\n');

      const capturedPushArgvs: string[][] = [];
      let expectedHeadSha = '';
      const origPush = t.context.notesSync.runSafeGitPush.bind(t.context.notesSync);
      const pushSpy = vi
        .spyOn(t.context.notesSync, 'runSafeGitPush')
        .mockImplementation(async (cwd, argv) => {
          capturedPushArgvs.push([...argv]);
          expectedHeadSha = git(vault.path, ['rev-parse', 'main']);
          // Simulate a coding session starting right before unlocked Phase 4 push
          // and checking out a completely different branch!
          git(vault.path, ['checkout', '-b', 'sneaky-other-branch']);
          fs.writeFileSync(path.join(vault.path, 'Sneaky.md'), '# Must never be pushed\n');
          git(vault.path, ['add', 'Sneaky.md']);
          git(vault.path, ['commit', '-m', 'Commit on sneaky branch']);
          return origPush(cwd, argv);
        });

      const status = await t.context.notesSync.syncVault(vault.id, 'manual');
      pushSpy.mockRestore();

      expect(status.state).toBe('idle');
      expect(capturedPushArgvs).toHaveLength(1);
      expect(capturedPushArgvs[0]).toEqual(['push', 'origin', `${expectedHeadSha}:refs/heads/main`]);
      expect(capturedPushArgvs[0]).not.toContain('HEAD');

      // Remote MUST have `main` at `expectedHeadSha`, and MUST NOT have `sneaky-other-branch` or `Sneaky.md`!
      const remoteHeads = git(fixture.bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
      expect(remoteHeads.split('\n')).toEqual(['refs/heads/main']);
      expect(git(fixture.bareRemote, ['rev-parse', 'refs/heads/main'])).toBe(expectedHeadSha);
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).not.toContain(
        'Sneaky.md',
      );

      // Also verify first push to an empty bare remote (`needsUpstream: true`) uses explicit refspec
      // AND sets upstream tracking on `main`!
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pocketagent-r3-empty-'));
      cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
      const emptyBare = path.join(tmpRoot, 'empty.git');
      fs.mkdirSync(emptyBare, { recursive: true });
      git(emptyBare, ['init', '--bare', '--initial-branch=main']);

      const newVaultRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'new',
          name: 'First Push Explicit',
          parentDir: t.workspaceRoot,
          folderName: 'first-push-explicit',
        },
      });
      expect(newVaultRes.statusCode).toBe(201);
      const v2 = newVaultRes.json<NoteVaultInfo>();
      configureGitIdentity(v2.path);
      git(v2.path, ['remote', 'add', 'origin', emptyBare]);
      fs.writeFileSync(path.join(v2.path, 'Init.md'), '# First\n');

      const firstPushArgvs: string[][] = [];
      const origPush2 = t.context.notesSync.runSafeGitPush.bind(t.context.notesSync);
      const pushSpy2 = vi
        .spyOn(t.context.notesSync, 'runSafeGitPush')
        .mockImplementation(async (cwd, argv) => {
          firstPushArgvs.push([...argv]);
          return origPush2(cwd, argv);
        });

      const status2 = await t.context.notesSync.syncVault(v2.id, 'manual');
      pushSpy2.mockRestore();

      const v2Branch = git(v2.path, ['symbolic-ref', '--short', 'HEAD']);
      expect(status2.state).toBe('idle');
      expect(firstPushArgvs).toHaveLength(1);
      expect(firstPushArgvs[0]?.[0]).toBe('push');
      expect(firstPushArgvs[0]?.[1]).toBe('origin');
      expect(firstPushArgvs[0]?.[2]).toMatch(new RegExp(`^[0-9a-f]{40}:refs/heads/${v2Branch}$`));
      expect(firstPushArgvs[0]).not.toContain('HEAD');
      expect(git(v2.path, ['config', '--get', `branch.${v2Branch}.remote`])).toBe('origin');
      expect(git(v2.path, ['config', '--get', `branch.${v2Branch}.merge`])).toBe(
        `refs/heads/${v2Branch}`,
      );
    });

    it('preserves agent attribution when a Pocket Agent or coding-agent turn finishes during unlocked git fetch (Round-3 Must-Fix #2)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Part (a): Pocket Agent turn completes while `git fetch` is in flight.
      let fetchReady!: () => void;
      const fetchEntered = new Promise<void>((r) => {
        fetchReady = r;
      });
      let releaseFetch!: () => void;

      const origRunGit = (t.context.notesSync as unknown as {
        runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
      }).runGit.bind(t.context.notesSync);
      let pauseNextFetch = true;
      const runGitSpy = vi
        .spyOn(t.context.notesSync as unknown as { runGit: typeof origRunGit }, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (pauseNextFetch && argv[0] === 'fetch') {
            pauseNextFetch = false;
            fetchReady();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });

      const sync1 = t.context.notesSync.syncVault(vault.id, 'interval');
      await fetchEntered;

      // Pocket Agent writes a note and finishes its turn during unlocked `fetch`,
      // triggering post-turn `syncVault` which coalesces into `queuedFollowUp`.
      fs.writeFileSync(path.join(vault.path, 'AgentDuringFetch.md'), '# Written during fetch\n');
      void t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: 'Notes Assistant',
        chatId: 'chat-fetch-race',
        turnId: 'turn-fetch-race',
        changedFiles: ['AgentDuringFetch.md'],
      });

      releaseFetch();
      const status1 = await sync1;
      expect(status1.state).toBe('idle');

      // AgentDuringFetch.md MUST be committed under Pocket Agent attribution (NOT Stone Human)!
      const paCommit = git(vault.path, ['log', '-1', '--format=%an|%s', '--', 'AgentDuringFetch.md']);
      expect(paCommit).toBe(
        'Pocket Agent (Notes Assistant)|Notes update by Pocket Agent (Notes Assistant) (chat chat-fetch-race)',
      );
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).toContain(
        'AgentDuringFetch.md',
      );

      // Part (b): Coding-agent turn completes while `git fetch` is in flight.
      let fetch2Ready!: () => void;
      const fetch2Entered = new Promise<void>((r) => {
        fetch2Ready = r;
      });
      let releaseFetch2!: () => void;
      runGitSpy.mockImplementation(async (cwd, argv, opts) => {
        if (argv[0] === 'fetch') {
          fetch2Ready();
          await new Promise<void>((r) => {
            releaseFetch2 = r;
          });
        }
        return origRunGit(cwd, argv, opts);
      });

      const sync2 = t.context.notesSync.syncVault(vault.id, 'interval');
      await fetch2Entered;

      fs.writeFileSync(path.join(vault.path, 'CodingDuringFetch.md'), '# Claude during fetch\n');
      void t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'coding_agent',
        agentId: 'claude',
        agentDisplayName: 'Claude',
        sessionId: 'sess-fetch-race',
      });

      releaseFetch2();
      const status2 = await sync2;
      runGitSpy.mockRestore();
      expect(status2.state).toBe('idle');

      const codingCommit = git(vault.path, ['log', '-1', '--format=%an|%s', '--', 'CodingDuringFetch.md']);
      expect(codingCommit).toBe('claude via PocketAgent|Notes update by Claude (session sess-fetch-race)');
    });

    it('does not hold vaultWriteLock across slow non-shell tools in a vault-attached chat (Round-3 Must-Fix #3)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const llmFetch = vi.fn().mockImplementation(async () => {
        const next = toolCalls.shift();
        if (next) return fakeToolCallResponse(next.name, next.args, `call_${Date.now()}`);
        return fakeCompletionResponse('Slow non-shell tool done.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      // Wrap `export_pdf` (a slow non-shell mutating tool) in `plannerChats.tools` so we can
      // deterministically pause mid-execution and prove editor saves + quick captures are NOT stalled!
      const plannerTools = (
        t.context.plannerChats as unknown as {
          tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
        }
      ).tools;
      const exportPdfTool = plannerTools.find((tool) => tool.name === 'export_pdf');
      expect(exportPdfTool).toBeTruthy();

      let slowToolStarted!: () => void;
      const slowToolEntered = new Promise<void>((r) => {
        slowToolStarted = r;
      });
      let releaseSlowTool!: () => void;
      const origExecute = exportPdfTool!.execute;
      exportPdfTool!.execute = async () => {
        slowToolStarted();
        await new Promise<void>((r) => {
          releaseSlowTool = r;
        });
        return 'Exported mock PDF.';
      };
      cleanups.push(() => {
        exportPdfTool!.execute = origExecute;
      });

      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Slow Tool Vault Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      fs.writeFileSync(path.join(vault.path, 'report.docx'), 'placeholder');
      toolCalls.push({
        name: 'export_pdf',
        args: { source: 'report.docx', output: 'outputs/report.pdf' },
      });

      const runWithApprovals = async (
        stream: AsyncGenerator<{ kind: string; id?: string }>,
      ): Promise<void> => {
        for await (const ev of stream) {
          if (ev.kind === 'permission_request' && ev.id) {
            await runWithApprovals(
              t.context.plannerChats.resolveApproval(chat.id, ev.id, 'allow_once'),
            );
          }
        }
      };

      const turnPromise = runWithApprovals(
        t.context.plannerChats.sendMessage(chat.id, 'Export Welcome.md to PDF'),
      );

      await slowToolEntered;

      // While `export_pdf` is blocked in flight:
      // 1. Sync MUST still defer because the vault-attached turn is active.
      const syncDuringTool = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(syncDuringTool.waitingForTurn).toBe(true);

      // 2. Editor `PUT /note` MUST complete immediately (lock NOT held across `export_pdf`!).
      const dailyRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/note?path=Daily.md`,
        headers: authHeaders(t.cookie),
      });
      const saveRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${vault.id}/note`,
        headers: authHeaders(t.cookie),
        payload: {
          path: 'Daily.md',
          content: '# Daily\n\n- saved during slow export_pdf\n',
          baseVersion: dailyRes.json<NoteDocumentResponse>().version,
        },
      });
      expect(saveRes.statusCode).toBe(200);

      // 3. PA-195 quick capture MUST also succeed immediately without `503 lock_timeout`!
      const captureRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/capture`,
        headers: authHeaders(t.cookie),
        payload: {
          target: 'inbox',
          text: 'Captured while export_pdf is running',
        },
      });
      expect(captureRes.statusCode).toBe(201);

      releaseSlowTool();
      await turnPromise;
    });

    it('coalesces concurrent unlocked git fetch calls between pullBeforeCapture and executeSync (Round-3 Should-Fix #1)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      // Push a new remote commit on Peer B so both pullBeforeCapture and syncVault have something to fetch.
      fs.writeFileSync(path.join(fixture.peerB, 'RemoteNew.md'), '# From remote\n');
      git(fixture.peerB, ['add', 'RemoteNew.md']);
      git(fixture.peerB, ['commit', '-m', 'Remote note']);
      git(fixture.peerB, ['push']);

      let fetchCount = 0;
      let fetchReady!: () => void;
      const fetchEntered = new Promise<void>((r) => {
        fetchReady = r;
      });
      let releaseFetch!: () => void;

      const origRunGit = (t.context.notesSync as unknown as {
        runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
      }).runGit.bind(t.context.notesSync);
      const runGitSpy = vi
        .spyOn(t.context.notesSync as unknown as { runGit: typeof origRunGit }, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'fetch') {
            fetchCount += 1;
            if (fetchCount === 1) {
              fetchReady();
              await new Promise<void>((r) => {
                releaseFetch = r;
              });
            }
          }
          return origRunGit(cwd, argv, opts);
        });

      // Start `pullBeforeCapture` first (enters unlocked `git fetch`), then start `syncVault` concurrently!
      const pullPromise = t.context.notesSync.pullBeforeCapture(vault.id, { timeoutMs: 5_000 });
      await fetchEntered;

      const syncPromise = t.context.notesSync.syncVault(vault.id, 'manual');
      await new Promise((r) => setTimeout(r, 60));

      releaseFetch();
      const [pulled, syncStatus] = await Promise.all([pullPromise, syncPromise]);
      runGitSpy.mockRestore();

      expect(fetchCount).toBe(1);
      expect(syncStatus.state).toBe('idle');
      expect(typeof pulled).toBe('boolean');
      expect(fs.existsSync(path.join(vault.path, 'RemoteNew.md'))).toBe(true);
    });
  });

  describe('round-4 review regressions (synchronous coding-turn attribution, upstream merge-ref push target & preserved manual follow-up)', () => {
    it('queues coding-agent attribution synchronously inside handleCodingSessionTurnComplete before fetch returns (Round-4 Should-Fix #1)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      let fetchReady!: () => void;
      const fetchEntered = new Promise<void>((r) => {
        fetchReady = r;
      });
      let releaseFetch!: () => void;

      const origRunGit = (t.context.notesSync as unknown as {
        runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
      }).runGit.bind(t.context.notesSync);
      let pauseFirstFetch = true;
      const runGitSpy = vi
        .spyOn(t.context.notesSync as unknown as { runGit: typeof origRunGit }, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (pauseFirstFetch && argv[0] === 'fetch') {
            pauseFirstFetch = false;
            fetchReady();
            await new Promise<void>((r) => {
              releaseFetch = r;
            });
          }
          return origRunGit(cwd, argv, opts);
        });

      const syncPromise = t.context.notesSync.syncVault(vault.id, 'interval');
      await fetchEntered;

      // Coding session finishes its turn during unlocked `fetch`: invoke the real
      // `handleCodingSessionTurnComplete` callback AND immediately release `fetch`
      // on the exact same tick (before any async `git status` could complete!).
      fs.writeFileSync(path.join(vault.path, 'CodingCallbackRace.md'), '# Written by Claude\n');
      const getSessionSpy = vi.spyOn(t.context.sessions, 'get').mockReturnValue({
        id: 'sess-r4-callback',
        spec: { agent: 'claude', agentDisplayName: 'Claude', cwd: vault.path },
      } as unknown as ReturnType<typeof t.context.sessions.get>);

      const turnCompletePromise = (
        t.context.notesSync as unknown as { handleCodingSessionTurnComplete: (id: string) => Promise<void> }
      ).handleCodingSessionTurnComplete('sess-r4-callback');

      // Release fetch immediately on the same synchronous turn!
      releaseFetch();

      const [syncStatus] = await Promise.all([syncPromise, turnCompletePromise]);
      getSessionSpy.mockRestore();
      runGitSpy.mockRestore();

      expect(syncStatus.state).toBe('idle');
      const logLine = git(vault.path, ['log', '-1', '--format=%an|%s', '--', 'CodingCallbackRace.md']);
      expect(logLine).toBe(
        'claude via PocketAgent|Notes update by Claude (session sess-r4-callback)',
      );
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).toContain(
        'CodingCallbackRace.md',
      );
    });

    it('pushes to the configured upstream merge ref when local and remote branch names differ (Round-4 Nit #3)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      // Rename local branch to `local-notes` while tracking `origin/main` (`branch.local-notes.merge = refs/heads/main`).
      git(vault.path, ['branch', '-m', 'main', 'local-notes']);
      expect(git(vault.path, ['config', '--get', 'branch.local-notes.merge'])).toBe('refs/heads/main');

      const capturedPushArgvs: string[][] = [];
      const origPush = t.context.notesSync.runSafeGitPush.bind(t.context.notesSync);
      const pushSpy = vi
        .spyOn(t.context.notesSync, 'runSafeGitPush')
        .mockImplementation(async (cwd, argv) => {
          capturedPushArgvs.push([...argv]);
          return origPush(cwd, argv);
        });

      fs.writeFileSync(path.join(vault.path, 'RenamedBranchNote.md'), '# Upstream merge ref\n');
      const status = await t.context.notesSync.syncVault(vault.id, 'manual');
      pushSpy.mockRestore();

      expect(status.state).toBe('idle');
      expect(capturedPushArgvs).toHaveLength(1);
      expect(capturedPushArgvs[0]?.[2]).toMatch(/^[0-9a-f]{40}:refs\/heads\/main$/);

      // Remote MUST STILL have ONLY `refs/heads/main` (no stray `refs/heads/local-notes` created)!
      const remoteHeads = git(fixture.bareRemote, ['for-each-ref', '--format=%(refname)', 'refs/heads']);
      expect(remoteHeads.split('\n')).toEqual(['refs/heads/main']);
      expect(git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main'])).toContain(
        'RenamedBranchNote.md',
      );
    });

    it('preserves a queued manual Sync now follow-up fetch even when Phase 3 consumes agent attributions (Round-4 Nit #4)', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);
      const t = await createTestApp();
      cleanups.push(t.cleanup);

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);

      let fetchCalls = 0;
      let firstFetchReady!: () => void;
      const firstFetchEntered = new Promise<void>((r) => {
        firstFetchReady = r;
      });
      let releaseFirstFetch!: () => void;

      const origRunGit = (t.context.notesSync as unknown as {
        runGit: (cwd: string, argv: string[], opts?: unknown) => Promise<unknown>;
      }).runGit.bind(t.context.notesSync);
      const runGitSpy = vi
        .spyOn(t.context.notesSync as unknown as { runGit: typeof origRunGit }, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'fetch') {
            fetchCalls += 1;
            if (fetchCalls === 1) {
              // Run the real first fetch first, THEN pause before returning so a remote commit
              // pushed while paused is NOT seen by fetch #1 and requires fetch #2!
              const res = await origRunGit(cwd, argv, opts);
              firstFetchReady();
              await new Promise<void>((r) => {
                releaseFirstFetch = r;
              });
              return res;
            }
          }
          return origRunGit(cwd, argv, opts);
        });

      const sync1 = t.context.notesSync.syncVault(vault.id, 'interval');
      await firstFetchEntered;

      // During fetch #1:
      // 1. Agent writes a file and queues a post_turn attribution.
      // 2. Human ALSO clicks manual "Sync now" (merged into queuedFollowUp with trigger: 'manual').
      // 3. Peer B pushes a brand-new remote commit `AfterFetch1.md` after fetch #1 already ran!
      fs.writeFileSync(path.join(vault.path, 'AgentWithManual.md'), '# Agent file\n');
      void t.context.notesSync.syncVault(vault.id, 'post_turn', {
        kind: 'pocket_agent',
        agentName: 'Notes Helper',
        chatId: 'chat-manual-preserve',
        changedFiles: ['AgentWithManual.md'],
      });
      void t.context.notesSync.syncVault(vault.id, 'manual');

      fs.writeFileSync(path.join(fixture.peerB, 'AfterFetch1.md'), '# Arrived after fetch 1\n');
      git(fixture.peerB, ['add', 'AfterFetch1.md']);
      git(fixture.peerB, ['commit', '-m', 'After fetch 1']);
      git(fixture.peerB, ['push']);

      releaseFirstFetch();
      await sync1;

      // The preserved manual follow-up MUST execute a second fetch and pull `AfterFetch1.md`!
      await waitForCondition(
        () => fetchCalls >= 2 && fs.existsSync(path.join(vault.path, 'AfterFetch1.md')),
      );
      runGitSpy.mockRestore();

      expect(fetchCalls).toBeGreaterThanOrEqual(2);
      const agentCommit = git(vault.path, ['log', '-1', '--format=%an|%s', '--', 'AgentWithManual.md']);
      expect(agentCommit).toContain('Pocket Agent (Notes Helper)');
      expect(agentCommit).toContain('chat-manual-preserve');
      expect(fs.readFileSync(path.join(vault.path, 'AfterFetch1.md'), 'utf8')).toContain(
        'Arrived after fetch 1',
      );
    });

    it('does not queue a redundant follow-up sync when onAnyChatIdle races a post-turn sync resolving the vault dir', async () => {
      const fixture = createBareAndPeerFixture();
      cleanups.push(fixture.cleanup);

      let releaseSecondLlmCall!: () => void;
      let secondCallEntered!: () => void;
      const secondCallStarted = new Promise<void>((r) => {
        secondCallEntered = r;
      });
      let step = 0;

      const llmFetch = vi.fn().mockImplementation(async () => {
        step += 1;
        if (step === 1) {
          return fakeToolCallResponse(
            'write_file',
            { path: 'IdleRaceNote.md', content: '# Created during idle race test\n' },
            'call_idle_race_1',
          );
        }
        secondCallEntered();
        await new Promise<void>((r) => {
          releaseSecondLlmCall = r;
        });
        return fakeCompletionResponse('Done.');
      });

      const t = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        llmFetch as unknown as typeof fetch,
      );
      cleanups.push(t.cleanup);

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://api.example.com' },
      });

      const vault = await cloneVaultViaApi(t, fixture.bareRemote);
      await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });

      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Idle Race Chat', docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chat = chatRes.json<PlannerChat>();

      const turnPromise = (async () => {
        for await (const _ev of t.context.plannerChats.sendMessage(chat.id, 'Write IdleRaceNote.md')) {
          // drain turn stream
        }
      })();
      await secondCallStarted;

      // Defer a manual sync while the Pocket Agent turn is in flight.
      const duringTurn = await t.context.notesSync.syncVault(vault.id, 'manual');
      expect(duringTurn.waitingForTurn).toBe(true);

      // Force the exact CI race: pause `handlePlannerTurnComplete`'s post-turn
      // sync inside `resolveValidatedVaultDir` until `onAnyChatIdle`'s
      // `flushDeferredForVault` has also entered and resolved the directory.
      let resolveCalls = 0;
      let releasePostTurnResolve!: () => void;
      const postTurnPaused = new Promise<void>((r) => {
        releasePostTurnResolve = r;
      });
      let flushEntered!: () => void;
      const flushReached = new Promise<void>((r) => {
        flushEntered = r;
      });

      const origResolve = t.context.notesSync.resolveValidatedVaultDir.bind(t.context.notesSync);
      const resolveSpy = vi
        .spyOn(t.context.notesSync, 'resolveValidatedVaultDir')
        .mockImplementation(async (ws) => {
          resolveCalls += 1;
          const callNum = resolveCalls;
          const realPath = await origResolve(ws);
          if (callNum === 1) {
            // Post-turn sync started on `turn_complete` before `onAnyChatIdle`.
            await postTurnPaused;
          } else if (callNum === 2) {
            // `flushDeferredForVault` from `onAnyChatIdle` resolved while op1 is still active.
            flushEntered();
          }
          return realPath;
        });

      let fetchCalls = 0;
      const origRunGit = t.context.notesSync.runGit.bind(t.context.notesSync);
      const runGitSpy = vi
        .spyOn(t.context.notesSync, 'runGit')
        .mockImplementation(async (cwd, argv, opts) => {
          if (argv[0] === 'fetch') fetchCalls += 1;
          return origRunGit(cwd, argv, opts);
        });

      releaseSecondLlmCall();
      await turnPromise;
      await flushReached;
      // Let `flushDeferredForVault` hit the `activeOps` wait before releasing op1.
      await new Promise((r) => setTimeout(r, 20));
      releasePostTurnResolve();

      await waitForCondition(async () => {
        if (!git(fixture.bareRemote, ['ls-tree', '-r', '--name-only', 'main']).includes('IdleRaceNote.md')) {
          return false;
        }
        const st = await t.context.notesSync.getSyncStatus(vault.id, false);
        return !st.waitingForTurn && st.state === 'idle';
      });
      // Give any hypothetical spurious follow-up sync a chance to start.
      await new Promise((r) => setTimeout(r, 80));

      const statusAfter = await t.context.notesSync.getSyncStatus(vault.id, true);
      resolveSpy.mockRestore();
      runGitSpy.mockRestore();

      expect(statusAfter.waitingForTurn).toBe(false);
      expect(statusAfter.state).toBe('idle');
      expect(fetchCalls).toBe(1);

      const logLine = git(vault.path, ['log', '-1', '--format=%an|%s']);
      expect(logLine).toContain('Pocket Agent');
      expect(logLine).toContain(chat.id);
    });
  });
});
