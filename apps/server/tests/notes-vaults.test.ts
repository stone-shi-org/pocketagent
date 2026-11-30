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
});
