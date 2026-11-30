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
  TriggerVaultSyncResponse,
  VaultSyncConflictsResponse,
  VaultSyncStatus,
  VaultWorktreeDiffResponse,
  VaultWorktreeInfo,
  VaultWorktreesResponse,
} from '@pocketagent/protocol';
import { assertNoForcePushArgv, parseDetailedGitStatus } from '../src/notes/sync.js';
import { createTestApp, type TestApp } from './helpers.js';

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
      expect(() => assertNoForcePushArgv(['push', 'origin', 'HEAD'])).not.toThrow();
      expect(() => assertNoForcePushArgv(['push', '-u', 'origin', 'HEAD'])).not.toThrow();

      for (const bad of [
        ['push', '-f', 'origin', 'HEAD'],
        ['push', '--force', 'origin', 'HEAD'],
        ['push', '--force-with-lease', 'origin', 'HEAD'],
        ['push', '--force-with-lease=main:abc', 'origin', 'HEAD'],
        ['push', '--force-if-includes', 'origin', 'HEAD'],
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
});
