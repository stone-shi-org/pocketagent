import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  DocTrashListResponse,
  NoteDocumentResponse,
  NoteVaultInfo,
  NoteVaultListResponse,
  NoteVaultTreeResponse,
  ProjectListResponse,
  SaveNoteResponse,
} from '@pocketagent/protocol';
import {
  PLANNER_TOOLS,
  TOOL_INTEGRATION_DISABLED,
  findPlannerTool,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

/**
 * Builds a local bare git repository containing a realistic Obsidian vault
 * (with `.obsidian/app.json`, `.obsidian/daily-notes.json`, nested folders,
 * markdown notes, and a binary PNG attachment) so clone tests work offline.
 */
function createBareObsidianFixture(parentDir: string): string {
  const workDir = path.join(parentDir, 'obsidian-src');
  const bareDir = path.join(parentDir, 'obsidian-vault.git');
  fs.mkdirSync(workDir, { recursive: true });
  git(workDir, ['init', '-b', 'main']);

  fs.mkdirSync(path.join(workDir, '.obsidian'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, '.obsidian', 'app.json'),
    JSON.stringify(
      {
        newFileLocation: 'folder',
        newFileFolderPath: 'Inbox',
        attachmentFolderPath: 'Assets',
        useMarkdownLinks: false,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(workDir, '.obsidian', 'daily-notes.json'),
    JSON.stringify({
      folder: 'Daily',
      format: 'YYYY-MM-DD',
      template: 'Templates/Daily',
    }),
  );

  fs.mkdirSync(path.join(workDir, 'Inbox'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'Topics'), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'Assets'), { recursive: true });

  fs.writeFileSync(
    path.join(workDir, 'Welcome.md'),
    '---\ntitle: Welcome\ntags:\n  - home\n---\n\n# Welcome\n\nSee [[Architecture]] and ![[diagram.png]].\n',
  );
  fs.writeFileSync(
    path.join(workDir, 'Topics', 'Architecture.md'),
    '# Architecture\n\n## Overview\n\nBack to [[Welcome]]. #design\n',
  );
  // Minimal 1x1 transparent PNG.
  fs.writeFileSync(
    path.join(workDir, 'Assets', 'diagram.png'),
    Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  );

  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'Initial Obsidian vault']);
  git(parentDir, ['clone', '--bare', workDir, bareDir]);
  return bareDir;
}

interface DirSnapshotEntry {
  relPath: string;
  size: number;
  mtimeMs: number;
  content: string;
}

function snapshotDir(root: string): DirSnapshotEntry[] {
  const entries: DirSnapshotEntry[] = [];
  const walk = (dir: string, prefix: string): void => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full, rel);
      } else {
        entries.push({
          relPath: rel,
          size: st.size,
          mtimeMs: st.mtimeMs,
          content: fs.readFileSync(full, 'base64'),
        });
      }
    }
  };
  walk(root, '');
  return entries;
}

function depsForVault(
  t: TestApp,
  vault: { id: string; path: string },
  extra: Partial<PlannerToolDeps> = {},
): PlannerToolDeps {
  const {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    conversations,
    agyTranscripts,
    piTranscripts,
    agents,
    db,
    config,
    customClaudeProviders,
    telegramBots,
    webhooks,
    cron,
    docWorkspaces,
  } = t.context;
  return {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    workspaceId: plannerWorkspaces.getDefault()?.id ?? null,
    webSearch: TOOL_INTEGRATION_DISABLED,
    urlFetch: TOOL_INTEGRATION_DISABLED,
    agents,
    subagents: {
      startPocketAgentChat: async () => {
        throw new Error('unused');
      },
      pocketAgentChatStatus: async () => ({ status: 'gone', summary: 'unused' }),
      pocketAgentEnabledTools: () => [],
      findLiveCodingSubagent: () => null,
      recordCodingSubagent: () => {},
      spawnsThisTurn: () => 0,
      recordSpawn: () => {},
    },
    spawnDepth: 0,
    telegram: {
      links: [],
      send: async () => ({ ok: false, error: 'unused' }),
    },
    db,
    config,
    customClaudeProviders,
    telegramBots,
    webhooks,
    cron,
    docWorkspaces,
    docWorkspaceId: vault.id,
    docWorkspacePath: vault.path,
    ...extra,
  };
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  deps: PlannerToolDeps,
): Promise<{ output: string; isError: boolean }> {
  const tool = findPlannerTool(name);
  if (!tool) throw new Error(`Tool ${name} not found`);
  const res = await tool.execute(deps, args);
  if (typeof res === 'string') return { output: res, isError: false };
  return { output: res.content, isError: Boolean(res.isError) };
}

describe('Notes Vaults (PA-188)', () => {
  let t: TestApp;
  let rootsDir: string;
  let fixtureDir: string;

  beforeEach(async () => {
    rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes-root-')));
    fixtureDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes-fixture-')));
    t = await createTestApp({ workspaceRoots: [rootsDir] });
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(rootsDir, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const post = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
  const put = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'PUT',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({
      method: 'PATCH',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  const del = (url: string) => t.app.inject({ method: 'DELETE', url, headers: authHeaders(t.cookie) });

  it('creates a new vault (mkdir + git init), registers project folder + doc workspace, and excludes it from Projects', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Personal Knowledge',
      parentDir: rootsDir,
      folderName: 'personal-kb',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();
    expect(vault.name).toBe('Personal Knowledge');
    expect(vault.path).toBe(path.join(rootsDir, 'personal-kb'));
    expect(vault.isGitRepo).toBe(true);
    expect(vault.defaultWorktreeMode).toBe('none');
    expect(vault.obsidianConfig.linkStyle).toBe('wikilink');
    expect(fs.existsSync(path.join(vault.path, '.git'))).toBe(true);
    // Never creates .obsidian/ on new vault creation.
    expect(fs.existsSync(path.join(vault.path, '.obsidian'))).toBe(false);

    // Appears in GET /api/notes/vaults.
    const listRes = await get('/api/notes/vaults');
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<NoteVaultListResponse>().vaults.map((v) => v.id)).toEqual([vault.id]);

    // Registered in WorkspaceRegistry (containment passes for sessions/agents).
    expect((await t.context.workspaces.list()).some((w) => w.path === vault.path)).toBe(true);

    // Excluded from GET /api/projects so vaults stay in the Notes section only.
    const projectsRes = await get('/api/projects');
    expect(projectsRes.statusCode).toBe(200);
    const projectPaths = projectsRes.json<ProjectListResponse>().projects.map((p) => p.path);
    expect(projectPaths).not.toContain(vault.path);

    // Doc workspace exists with kind === 'notes' and autoApproveEdits === false.
    const docWs = t.context.docWorkspaces.get(vault.id);
    expect(docWs?.kind).toBe('notes');
    expect(docWs?.autoApproveEdits).toBe(false);
  });

  it('clones an existing Obsidian vault, reads .obsidian/ config, hides .obsidian/ from tree, and never writes under .obsidian/', async () => {
    const bareRepo = createBareObsidianFixture(fixtureDir);

    const cloneRes = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: bareRepo,
      parentDir: rootsDir,
      folderName: 'cloned-obsidian',
      name: 'Work Vault',
    });
    expect(cloneRes.statusCode).toBe(201);
    const vault = cloneRes.json<NoteVaultInfo>();
    expect(vault.name).toBe('Work Vault');
    expect(vault.isGitRepo).toBe(true);
    expect(vault.obsidianConfig).toEqual({
      newFileLocation: 'folder',
      newFileFolderPath: 'Inbox',
      attachmentFolderPath: 'Assets',
      linkStyle: 'wikilink',
      dailyNotes: {
        folder: 'Daily',
        format: 'YYYY-MM-DD',
        template: 'Templates/Daily',
      },
    });

    const obsidianDir = path.join(vault.path, '.obsidian');
    const beforeSnapshot = snapshotDir(obsidianDir);
    expect(beforeSnapshot.length).toBeGreaterThanOrEqual(2);

    // Tree hides .obsidian/ and lists folders, .md files, and attachments.
    const treeRes = await get(`/api/notes/vaults/${vault.id}/tree`);
    expect(treeRes.statusCode).toBe(200);
    const tree = treeRes.json<NoteVaultTreeResponse>();
    const paths = tree.entries.map((e) => e.path);
    expect(paths).toContain('Welcome.md');
    expect(paths).toContain('Topics/Architecture.md');
    expect(paths).toContain('Assets/diagram.png');
    expect(paths.some((p) => p.toLowerCase().includes('.obsidian'))).toBe(false);

    // Perform normal note lifecycle operations (read, create, save, mkdir, rename, delete, restore).
    const readRes = await get(`/api/notes/vaults/${vault.id}/note?path=Welcome.md`);
    expect(readRes.statusCode).toBe(200);
    const welcome = readRes.json<NoteDocumentResponse>();
    expect(welcome.content).toContain('[[Architecture]]');

    const createNoteRes = await post(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Inbox/Quick Note.md',
      content: '# Quick Note\n',
    });
    expect(createNoteRes.statusCode).toBe(201);
    const createdNote = createNoteRes.json<NoteDocumentResponse>();

    const saveRes = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Inbox/Quick Note.md',
      content: '# Quick Note\n\nUpdated body.\n',
      baseVersion: createdNote.version,
    });
    expect(saveRes.statusCode).toBe(200);

    // Attempt every forbidden operation targeting .obsidian/ via HTTP and Pocket Agent tools.
    expect((await get(`/api/notes/vaults/${vault.id}/note?path=.obsidian/app.json`)).statusCode).toBe(400);
    expect(
      (
        await post(`/api/notes/vaults/${vault.id}/note`, {
          path: '.obsidian/injected.md',
          content: 'nope',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await put(`/api/notes/vaults/${vault.id}/note`, {
          path: '.obsidian/app.json',
          content: '{}',
          baseVersion: 'v0',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post(`/api/doc-workspaces/${vault.id}/files/mkdir`, {
          path: '.obsidian/sub',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post(`/api/doc-workspaces/${vault.id}/files/rename`, {
          fromPath: 'Inbox/Quick Note.md',
          toPath: '.obsidian/stolen.md',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await del(`/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('.obsidian/app.json')}`)
      ).statusCode,
    ).toBe(400);

    // Also verify Pocket Agent doc tools refuse .obsidian/ (write_file, edit_file, mkdir, rmdir, delete_file, rename_file).
    const toolDeps = depsForVault(t, vault);
    expect((await runTool('write_file', { path: '.obsidian/hack.md', content: 'x' }, toolDeps)).isError).toBe(true);
    expect(
      (
        await runTool(
          'edit_file',
          { path: '.obsidian/app.json', edits: [{ oldText: 'Inbox', newText: 'Bad' }] },
          toolDeps,
        )
      ).isError,
    ).toBe(true);
    expect((await runTool('mkdir', { path: '.obsidian/newdir' }, toolDeps)).isError).toBe(true);
    expect((await runTool('rmdir', { path: '.obsidian' }, toolDeps)).isError).toBe(true);
    expect((await runTool('delete_file', { path: '.obsidian/app.json' }, toolDeps)).isError).toBe(true);
    expect(
      (await runTool('rename_file', { from_path: '.obsidian/app.json', to_path: 'app.json' }, toolDeps)).isError,
    ).toBe(true);

    // Assert .obsidian/ is 100% untouched (files, contents, sizes, and mtimes).
    const afterSnapshot = snapshotDir(obsidianDir);
    expect(afterSnapshot).toEqual(beforeSnapshot);
  });

  it('rejects git flag injection, path traversal, and invalid folder names on vault creation', async () => {
    const flagInject = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: '--upload-pack=touch /tmp/pwned',
      parentDir: rootsDir,
    });
    expect(flagInject.statusCode).toBe(400);

    const traversal = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Evil',
      parentDir: rootsDir,
      folderName: '../escape',
    });
    expect(traversal.statusCode).toBe(400);

    const reserved = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Obsidian',
      parentDir: rootsDir,
      folderName: '.obsidian',
    });
    expect(reserved.statusCode).toBe(400);
  });

  it('renames a vault label-only without moving the directory and refuses path mutations', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Old Label',
      parentDir: rootsDir,
      folderName: 'immutable-dir',
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<NoteVaultInfo>();

    const renameRes = await patch(`/api/notes/vaults/${created.id}`, { name: 'New Label' });
    expect(renameRes.statusCode).toBe(200);
    const renamed = renameRes.json<NoteVaultInfo>();
    expect(renamed.name).toBe('New Label');
    expect(renamed.path).toBe(created.path);
    expect(fs.existsSync(created.path)).toBe(true);

    // Trying to pass `path` to PATCH /api/notes/vaults/:id is refused.
    const badVaultPatch = await patch(`/api/notes/vaults/${created.id}`, {
      name: 'Sneaky',
      path: path.join(rootsDir, 'moved-dir'),
    });
    expect(badVaultPatch.statusCode).toBe(400);

    // Trying to change `path` through the underlying /api/doc-workspaces/:id route is also refused.
    const otherDir = path.join(rootsDir, 'other-dir');
    fs.mkdirSync(otherDir);
    const badDocPatch = await patch(`/api/doc-workspaces/${created.id}`, { path: otherDir });
    expect(badDocPatch.statusCode).toBe(400);
  });

  it('refuses stale baseVersion saves with 409 version_conflict naming the actor and preserves newer content', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Conflict Vault',
      parentDir: rootsDir,
      folderName: 'conflict-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    const created = (
      await post(`/api/notes/vaults/${vault.id}/note`, {
        path: 'Design.md',
        content: '# Design v1\n',
      })
    ).json<NoteDocumentResponse>();

    // Scenario A: External edit on disk (e.g. Obsidian / text editor / git pull).
    const fullPath = path.join(vault.path, 'Design.md');
    fs.writeFileSync(fullPath, '# Design v2 from external editor\n', 'utf8');

    const staleExternal = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Design.md',
      content: '# Stale browser edit\n',
      baseVersion: created.version,
    });
    expect(staleExternal.statusCode).toBe(409);
    const extBody = staleExternal.json<{
      error: { code: string; message: string; conflict?: { actor: string; actorLabel: string; currentVersion: string } };
    }>();
    expect(extBody.error.code).toBe('version_conflict');
    expect(extBody.error.conflict?.actor).toBe('external');
    expect(extBody.error.conflict?.actorLabel).toBeTruthy();
    expect(fs.readFileSync(fullPath, 'utf8')).toBe('# Design v2 from external editor\n');

    // Scenario B: Newer edit made by a Pocket Agent chat; browser still holds stale baseVersion.
    const latest = (await get(`/api/notes/vaults/${vault.id}/note?path=Design.md`)).json<NoteDocumentResponse>();
    const agent = await t.context.plannerWorkspaces.create(
      path.join(t.context.config.dataDir, 'planner-workspaces'),
      'Notes Editor Agent',
    );
    const chat = t.context.plannerChats.create({
      workspaceId: agent.id,
      title: 'Vault Chat',
      docWorkspaceId: vault.id,
    });
    const agentDeps = depsForVault(t, vault, {
      workspaceId: agent.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-1',
    });
    // Doc-workspace edit_file requires reading the file first to record its base version.
    const readToolRes = await runTool('read_file', { path: 'Design.md' }, agentDeps);
    expect(readToolRes.isError).toBe(false);
    const editToolRes = await runTool(
      'edit_file',
      { path: 'Design.md', edits: [{ oldText: 'external editor', newText: 'Pocket Agent' }] },
      agentDeps,
    );
    expect(editToolRes.isError).toBe(false);

    const staleAfterAgent = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Design.md',
      content: '# Stale overwrite attempt\n',
      baseVersion: latest.version,
    });
    expect(staleAfterAgent.statusCode).toBe(409);
    const agentConflict = staleAfterAgent.json<{
      error: { code: string; conflict?: { actor: string; actorLabel: string; currentVersion: string } };
    }>();
    expect(agentConflict.error.code).toBe('version_conflict');
    expect(agentConflict.error.conflict?.actor).toBe(`agent:${chat.id}`);
    expect(agentConflict.error.conflict?.actorLabel).toContain('Notes Editor Agent');
    expect(fs.readFileSync(fullPath, 'utf8')).toBe('# Design v2 from Pocket Agent\n');

    // Reloading and saving with the current version succeeds.
    const reloaded = (await get(`/api/notes/vaults/${vault.id}/note?path=Design.md`)).json<NoteDocumentResponse>();
    const freshSave = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Design.md',
      content: '# Design v3 merged\n',
      baseVersion: reloaded.version,
    });
    expect(freshSave.statusCode).toBe(200);
    const saved = freshSave.json<SaveNoteResponse>();
    expect(saved.version).not.toBe(reloaded.version);
    expect(fs.readFileSync(fullPath, 'utf8')).toBe('# Design v3 merged\n');
  });

  it('deletes notes and folders via tombstones and restores them from Trash', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Trash Vault',
      parentDir: rootsDir,
      folderName: 'trash-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    await post(`/api/doc-workspaces/${vault.id}/files/mkdir`, { path: 'Archive' });
    await post(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Archive/Old.md',
      content: '# Old Note\nImportant memory.\n',
    });

    const delRes = await del(`/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('Archive/Old.md')}`);
    expect(delRes.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, 'Archive', 'Old.md'))).toBe(false);

    const trashRes = await get(`/api/doc-workspaces/${vault.id}/trash`);
    expect(trashRes.statusCode).toBe(200);
    const trash = trashRes.json<DocTrashListResponse>();
    const tombstone = trash.entries.find((e) => e.relPath === 'Archive/Old.md');
    expect(tombstone).toBeDefined();

    const restoreRes = await post(`/api/doc-workspaces/${vault.id}/trash/${tombstone!.versionId}/restore`, {});
    expect(restoreRes.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(vault.path, 'Archive', 'Old.md'), 'utf8')).toBe('# Old Note\nImportant memory.\n');
  });

  it('supports starting a coding-agent session in the vault cwd and exposes doc-workspace tools to attached Pocket Agent chats', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Agent Vault',
      parentDir: rootsDir,
      folderName: 'agent-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    // Coding session (shell) starts cleanly inside the vault's registered workspace cwd.
    const sessRes = await post('/api/sessions', {
      agent: 'shell',
      cwd: vault.path,
    });
    expect(sessRes.statusCode).toBe(201);
    const sess = sessRes.json<{ id: string; cwd: string }>();
    expect(sess.cwd).toBe(vault.path);
    await del(`/api/sessions/${sess.id}`);

    // Pocket Agent chat attached to the vault gets the full doc-workspace toolset
    // and can execute doc-workspace tools against the vault.
    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Vault Helper',
      docWorkspaceId: vault.id,
    });
    expect(chat.docWorkspaceId).toBe(vault.id);
    const toolNames = PLANNER_TOOLS.map((tool) => tool.name);
    expect(toolNames).toContain('read_file');
    expect(toolNames).toContain('edit_file');
    expect(toolNames).toContain('write_file');
    expect(toolNames).toContain('search_documents');

    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-write-1',
    });
    const writeRes = await runTool(
      'write_file',
      { path: 'FromAgent.md', content: '# Created by Pocket Agent\n' },
      toolDeps,
    );
    expect(writeRes.isError).toBe(false);
    const readRes = await runTool('read_file', { path: 'FromAgent.md' }, toolDeps);
    expect(readRes.isError).toBe(false);
    expect(readRes.output).toContain('Created by Pocket Agent');
  });

  it('refuses .git/, .worktrees/, and .pocketagent* across REST routes and planner file tools, and disables core.fsmonitor on git calls', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Secure Vault',
      parentDir: rootsDir,
      folderName: 'secure-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();

    // Plant credential-bearing remote URL & a malicious core.fsmonitor hook in .git/config,
    // plus files under .worktrees/ and .pocketagent-meta/.
    const markerFile = path.join(fixtureDir, 'fsmonitor-executed-marker');
    const gitConfigPath = path.join(vault.path, '.git', 'config');
    fs.appendFileSync(
      gitConfigPath,
      `\n[remote "origin"]\n\turl = https://user:supersecret@example.com/vault.git\n[core]\n\tfsmonitor = touch ${markerFile}\n`,
    );
    fs.mkdirSync(path.join(vault.path, '.worktrees', 'wt1'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, '.worktrees', 'wt1', 'Draft.md'), 'worktree draft');
    fs.mkdirSync(path.join(vault.path, '.pocketagent-meta'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, '.pocketagent-meta', 'token.txt'), 'secret');

    // Trigger git status via GET /api/notes/vaults and verify core.fsmonitor NEVER executed.
    const vaultsRes = await get('/api/notes/vaults');
    expect(vaultsRes.statusCode).toBe(200);
    expect(fs.existsSync(markerFile)).toBe(false);

    // REST note routes refuse .git/, .worktrees/, .pocketagent* for read, create, save.
    for (const blocked of ['.git/config', '.GIT/config', '.worktrees/wt1/Draft.md', '.pocketagent-meta/token.txt']) {
      expect((await get(`/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent(blocked)}`)).statusCode).toBe(400);
      expect((await post(`/api/notes/vaults/${vault.id}/note`, { path: blocked, content: 'x' })).statusCode).toBe(400);
      expect(
        (await put(`/api/notes/vaults/${vault.id}/note`, { path: blocked, content: 'x', baseVersion: 'deadbeef' }))
          .statusCode,
      ).toBe(400);
    }

    // Planner file tools refuse .git/, .worktrees/, .pocketagent* inside the vault.
    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Security Check Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-sec-1',
    });

    expect((await runTool('read_file', { path: '.git/config' }, toolDeps)).isError).toBe(true);
    expect((await runTool('read_file', { path: '.worktrees/wt1/Draft.md' }, toolDeps)).isError).toBe(true);
    expect((await runTool('read_file', { path: '.pocketagent-meta/token.txt' }, toolDeps)).isError).toBe(true);
    expect((await runTool('write_file', { path: '.git/config', content: 'pwn' }, toolDeps)).isError).toBe(true);
    expect(
      (await runTool('edit_file', { path: '.git/config', edits: [{ oldText: 'origin', newText: 'bad' }] }, toolDeps))
        .isError,
    ).toBe(true);
    expect((await runTool('mkdir', { path: '.git/injected' }, toolDeps)).isError).toBe(true);
    expect((await runTool('rmdir', { path: '.git' }, toolDeps)).isError).toBe(true);
    expect((await runTool('delete_file', { path: '.git/config' }, toolDeps)).isError).toBe(true);
    expect((await runTool('rename_file', { path: '.git/config', newPath: 'leaked.txt' }, toolDeps)).isError).toBe(true);
    expect(fs.readFileSync(gitConfigPath, 'utf8')).toContain('supersecret');
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('refuses folder deletion when the folder contains unsnapshotted items (gitignored files, nested .obsidian/, or symlinks)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Folder Safety Vault',
      parentDir: rootsDir,
      folderName: 'folder-safety',
    });
    const vault = createRes.json<NoteVaultInfo>();

    fs.writeFileSync(path.join(vault.path, '.gitignore'), 'Private/secret.txt\n');
    fs.mkdirSync(path.join(vault.path, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'Private', 'visible.md'), '# Visible\n');
    fs.writeFileSync(path.join(vault.path, 'Private', 'secret.txt'), 'do not lose me');

    // Deleting folder with a gitignored file is refused and leaves all files intact.
    const delGitignored = await del(`/api/doc-workspaces/${vault.id}/files?path=Private`);
    expect(delGitignored.statusCode).toBe(400);
    expect(fs.existsSync(path.join(vault.path, 'Private', 'secret.txt'))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Private', 'visible.md'))).toBe(true);

    // Deleting folder containing a nested `.obsidian/` directory is refused.
    fs.mkdirSync(path.join(vault.path, 'NestedVault', '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'NestedVault', '.obsidian', 'app.json'), '{}');
    const delNestedObs = await del(`/api/doc-workspaces/${vault.id}/files?path=NestedVault`);
    expect(delNestedObs.statusCode).toBe(400);
    expect(fs.existsSync(path.join(vault.path, 'NestedVault', '.obsidian', 'app.json'))).toBe(true);

    // Deleting folder containing a symlink is refused.
    fs.mkdirSync(path.join(vault.path, 'WithLink'), { recursive: true });
    fs.symlinkSync(path.join(vault.path, 'Private', 'visible.md'), path.join(vault.path, 'WithLink', 'link.md'));
    const delSymlink = await del(`/api/doc-workspaces/${vault.id}/files?path=WithLink`);
    expect(delSymlink.statusCode).toBe(400);
    expect(fs.existsSync(path.join(vault.path, 'WithLink', 'link.md'))).toBe(true);

    // Deleting a clean folder moves all files to Trash and restores cleanly.
    fs.mkdirSync(path.join(vault.path, 'CleanFolder', 'Sub'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'CleanFolder', 'Sub', 'ok.md'), '# OK\n');
    const delClean = await del(`/api/doc-workspaces/${vault.id}/files?path=CleanFolder`);
    expect(delClean.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, 'CleanFolder'))).toBe(false);
    const trash = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
    expect(trash.entries.some((e) => e.relPath === 'CleanFolder/Sub/ok.md')).toBe(true);
  });

  it('handles vaults over 5,000 entries without truncation and never prunes or tombstones when truncated', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Large Vault',
      parentDir: rootsDir,
      folderName: 'large-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    // Populate 5,050 notes across 51 buckets (~100 per folder) to exceed the old 5,000 cap.
    const totalNotes = 5_050;
    for (let b = 0; b < 51; b++) {
      fs.mkdirSync(path.join(vault.path, `b${String(b).padStart(2, '0')}`), { recursive: true });
    }
    for (let i = 0; i < totalNotes; i++) {
      const bucket = `b${String(i % 51).padStart(2, '0')}`;
      fs.writeFileSync(path.join(vault.path, bucket, `n${i}.md`), `# Note ${i}\n`);
    }

    const treeRes = await get(`/api/notes/vaults/${vault.id}/tree`);
    expect(treeRes.statusCode).toBe(200);
    const tree = treeRes.json<NoteVaultTreeResponse>();
    expect(tree.truncated).toBeFalsy();
    const fileEntries = tree.entries.filter((e) => !e.isDir);
    expect(fileEntries.length).toBe(totalNotes);

    // Now test truncation safety: lower cap below entry count and ensure truncated=true
    // is reported and reconcile creates ZERO false external tombstones.
    await post(`/api/notes/vaults/${vault.id}/note`, { path: 'Tracked.md', content: '# Tracked\n' });
    await t.context.docWorkspaces.ensureFileFresh(vault.id, 'b50/n5049.md');
    t.context.docWorkspaces.setWalkLimitsForTest({ maxNotesWalkEntries: 10 });

    const truncTreeRes = await get(`/api/notes/vaults/${vault.id}/tree`);
    expect(truncTreeRes.statusCode).toBe(200);
    const truncTree = truncTreeRes.json<NoteVaultTreeResponse>();
    expect(truncTree.truncated).toBe(true);
    expect(truncTree.maxEntries).toBe(10);

    const events: unknown[] = [];
    const unsub = t.context.docWorkspaces.subscribeWorkspaceEvents(vault.id, (ev) => events.push(ev));
    await t.context.docWorkspaces.rescanAndRetryWatcher(vault.id);
    unsub();

    const trashAfter = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
    expect(trashAfter.entries).toHaveLength(0);
    expect(events.some((e) => (e as { type?: string }).type === 'file_deleted')).toBe(false);
  });

  it('serializes concurrent saves with per-file mutex, preserves 0600 mode and hard links, and respects the sync lock', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Concurrency Vault',
      parentDir: rootsDir,
      folderName: 'concurrency-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    const created = (
      await post(`/api/notes/vaults/${vault.id}/note`, {
        path: 'Shared.md',
        content: '# Shared v1\n',
      })
    ).json<NoteDocumentResponse>();

    const notePath = path.join(vault.path, 'Shared.md');
    const hardlinkPath = path.join(fixtureDir, 'shared-hardlink.md');
    fs.chmodSync(notePath, 0o600);
    fs.linkSync(notePath, hardlinkPath);
    const inoBefore = fs.statSync(notePath).ino;

    // Fire two concurrent saves with the exact same baseVersion: exactly one succeeds, one gets 409.
    const [resA, resB] = await Promise.all([
      put(`/api/notes/vaults/${vault.id}/note`, {
        path: 'Shared.md',
        content: '# Tab A edit\n',
        baseVersion: created.version,
      }),
      put(`/api/notes/vaults/${vault.id}/note`, {
        path: 'Shared.md',
        content: '# Tab B edit\n',
        baseVersion: created.version,
      }),
    ]);
    const codes = [resA.statusCode, resB.statusCode].sort();
    expect(codes).toEqual([200, 409]);

    // Verify 0600 mode preserved, hard link inode preserved, and zero *.save.* files left behind.
    const stAfter = fs.statSync(notePath);
    expect(stAfter.mode & 0o777).toBe(0o600);
    expect(stAfter.ino).toBe(inoBefore);
    expect(fs.readFileSync(hardlinkPath, 'utf8')).toBe(fs.readFileSync(notePath, 'utf8'));
    expect(fs.readdirSync(vault.path).some((f) => f.includes('.save.'))).toBe(false);

    // Sync lock coordination: a save initiated while sync holds the vault write lock
    // must wait until the lock releases (so it cannot write mid-rebase).
    const latest = (await get(`/api/notes/vaults/${vault.id}/note?path=Shared.md`)).json<NoteDocumentResponse>();
    let releaseLock!: () => void;
    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>((r) => {
      lockAcquired = r;
    });
    const lockPromise = t.context.notesSync.withVaultWriteLock(vault.id, async () => {
      lockAcquired();
      await new Promise<void>((r) => {
        releaseLock = r;
      });
      // Simulate rebase updating the file on disk before releasing the lock.
      fs.writeFileSync(notePath, '# Rebased content from remote\n', 'utf8');
    });
    await lockHeld;

    let saveResolved = false;
    const saveDuringSync = put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Shared.md',
      content: '# Save during rebase\n',
      baseVersion: latest.version,
    }).then((r) => {
      saveResolved = true;
      return r;
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(saveResolved).toBe(false);

    releaseLock();
    await lockPromise;
    const syncSaveRes = await saveDuringSync;
    // Because rebase changed the file while the save waited, baseVersion catches it with 409
    // instead of silently overwriting or being wiped by rebase --abort.
    expect(syncSaveRes.statusCode).toBe(409);
    expect(fs.readFileSync(notePath, 'utf8')).toBe('# Rebased content from remote\n');
  });

  it('excludes vault subfolders from Projects list and never removes a pre-existing directory on clone collision', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Subfolder Vault',
      parentDir: rootsDir,
      folderName: 'sub-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();
    const subDir = path.join(vault.path, 'Topics');
    fs.mkdirSync(subDir, { recursive: true });

    // Start a coding session inside `<vault>/Topics` and verify Projects excludes it.
    const sessRes = await post('/api/sessions', { agent: 'shell', cwd: subDir });
    expect(sessRes.statusCode).toBe(201);
    const sess = sessRes.json<{ id: string }>();

    const projectsRes = await get('/api/projects');
    expect(projectsRes.statusCode).toBe(200);
    const projectPaths = projectsRes.json<ProjectListResponse>().projects.map((p) => p.path);
    expect(projectPaths).not.toContain(vault.path);
    expect(projectPaths).not.toContain(subDir);
    await del(`/api/sessions/${sess.id}`);

    // Clone into an already-existing folder must return 409 without deleting its contents.
    const existingDir = path.join(rootsDir, 'existing-dir');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'keep.txt'), 'important');
    const bareRepo = createBareObsidianFixture(fixtureDir);
    const collideRes = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: bareRepo,
      parentDir: rootsDir,
      folderName: 'existing-dir',
    });
    expect(collideRes.statusCode).toBe(409);
    expect(fs.readFileSync(path.join(existingDir, 'keep.txt'), 'utf8')).toBe('important');
  });
});
