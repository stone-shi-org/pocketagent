import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  resetExecutableCacheForTests,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

function hasExecutableOnPath(names: readonly string[]): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return true;
      } catch {
        // Not present or not executable in this PATH entry.
      }
    }
  }
  return false;
}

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

    // PA-203: Exercise vault.json config API and task index APIs (including refusal on .obsidian/ paths)
    // and assert .obsidian/ remains untouched.
    const cfgBefore = await get(`/api/notes/vaults/${vault.id}/config`);
    expect(cfgBefore.statusCode).toBe(200);
    const cfgPatched = await patch(`/api/notes/vaults/${vault.id}/config`, {
      baseVersion: null,
      patch: { folderIcons: { Topics: 'book' } },
    });
    expect(cfgPatched.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, '.pocketagent-notes', 'vault.json'))).toBe(true);

    const tasksRes = await get(`/api/notes/vaults/${vault.id}/tasks`);
    expect(tasksRes.statusCode).toBe(200);
    expect(
      (
        await post(`/api/notes/vaults/${vault.id}/tasks/toggle`, {
          path: '.obsidian/app.json',
          line: 1,
          baseVersion: '000000000000',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post(`/api/notes/vaults/${vault.id}/tasks/update`, {
          path: '.obsidian/app.json',
          line: 1,
          baseVersion: '000000000000',
          patch: { text: 'hacked' },
        })
      ).statusCode,
    ).toBe(400);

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

  it('defaults parentDir to configured notesVaultsDir (auto-creating it on first use) for new and cloned vaults', async () => {
    const defaultVaultsRoot = path.join(rootsDir, 'uncreated-notes-root');
    expect(fs.existsSync(defaultVaultsRoot)).toBe(false);

    const settingsPatch = await patch('/api/settings', { notesVaultsDir: defaultVaultsRoot });
    expect(settingsPatch.statusCode).toBe(200);

    // 1. New vault with parentDir omitted auto-creates defaultVaultsRoot and derives folder name.
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Default Root Vault',
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<NoteVaultInfo>();
    expect(created.path).toBe(path.join(defaultVaultsRoot, 'Default-Root-Vault'));
    expect(fs.existsSync(path.join(created.path, '.git'))).toBe(true);

    // 2. Cloned vault with parentDir omitted also lands under defaultVaultsRoot.
    const bareRepo = createBareObsidianFixture(fixtureDir);
    const cloneRes = await post('/api/notes/vaults', {
      mode: 'clone',
      remoteUrl: bareRepo,
    });
    expect(cloneRes.statusCode).toBe(201);
    const cloned = cloneRes.json<NoteVaultInfo>();
    expect(cloned.path).toBe(path.join(defaultVaultsRoot, 'obsidian-vault'));

    // 3. A nested subfolder under defaultVaultsRoot is also auto-created.
    const nestedParent = path.join(defaultVaultsRoot, 'team', 'sub');
    const nestedRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Nested Vault',
      parentDir: nestedParent,
    });
    expect(nestedRes.statusCode).toBe(201);
    expect(nestedRes.json<NoteVaultInfo>().path).toBe(path.join(nestedParent, 'Nested-Vault'));

    // 4. An arbitrary non-existent parentDir outside defaultVaultsRoot still fails with 404.
    const missingOutside = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Typo Vault',
      parentDir: path.join(rootsDir, 'does-not-exist-anywhere'),
    });
    expect(missingOutside.statusCode).toBe(404);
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
    expect(truncTree.truncationReason).toBe('max_entries');
    expect(truncTree.maxEntries).toBe(10);

    const events: unknown[] = [];
    const unsub = t.context.docWorkspaces.subscribeWorkspaceEvents(vault.id, (ev) => events.push(ev));
    await t.context.docWorkspaces.rescanAndRetryWatcher(vault.id);
    unsub();

    const trashAfter = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
    expect(trashAfter.entries).toHaveLength(0);
    expect(events.some((e) => (e as { type?: string }).type === 'file_deleted')).toBe(false);

    // Regression guard: chunk reuse by sha256 during large vault scans must stay indexed
    // (avoiding an O(N^2) full table scan over doc_chunks).
    const plan = t.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT ordinal, location, content
         FROM doc_chunks
         WHERE sha256 = ?
         GROUP BY ordinal
         ORDER BY ordinal ASC`,
      )
      .all('0'.repeat(64)) as Array<{ detail: string }>;
    expect(plan.some((p) => p.detail.includes('idx_doc_chunks_sha256'))).toBe(true);
  }, 60_000);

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

  it('enforces cross-workspace protection when a chat attached to Workspace A targets Vault B via WorkspaceRegistry', async () => {
    // Workspace A (plain document workspace)
    const wsADir = path.join(rootsDir, 'workspace-a');
    fs.mkdirSync(wsADir, { recursive: true });
    fs.writeFileSync(path.join(wsADir, 'readme.md'), '# Workspace A\n');
    const wsA = t.context.docWorkspaces.create({ name: 'Workspace A', path: wsADir });

    // Vault B (Notes vault — also registered in WorkspaceRegistry!)
    const vaultBRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Vault B',
      parentDir: rootsDir,
      folderName: 'vault-b',
    });
    expect(vaultBRes.statusCode).toBe(201);
    const vaultB = vaultBRes.json<NoteVaultInfo>();

    const vaultBGitCfg = path.join(vaultB.path, '.git', 'config');
    fs.appendFileSync(vaultBGitCfg, '\n# CROSS_WS_SECRET_GIT_TOKEN\n');
    fs.mkdirSync(path.join(vaultB.path, '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(vaultB.path, '.obsidian', 'app.json'), '{"token":"CROSS_WS_SECRET_OBSIDIAN"}');
    fs.mkdirSync(path.join(vaultB.path, '.worktrees', 'wt1'), { recursive: true });
    fs.writeFileSync(path.join(vaultB.path, '.worktrees', 'wt1', 'draft.md'), 'CROSS_WS_SECRET_WORKTREE');
    fs.mkdirSync(path.join(vaultB.path, '.pocketagent-internal'), { recursive: true });
    fs.writeFileSync(path.join(vaultB.path, '.pocketagent-internal', 'state.txt'), 'CROSS_WS_SECRET_INTERNAL');
    fs.writeFileSync(path.join(vaultB.path, '.gitignore'), 'IgnoredDir/\nIgnored-2024-x/\nIgnoredNoSlash\n');
    fs.mkdirSync(path.join(vaultB.path, 'IgnoredDir'), { recursive: true });
    fs.writeFileSync(path.join(vaultB.path, 'IgnoredDir', 'ignored.md'), 'CROSS_WS_SECRET_IGNORED');
    // Round-5 Nit #1: filenames containing literal newlines inside gitignored dirs
    // (including one whose suffix collides with a real top-level file `./ok.md` and
    // a `.gitignore` rule without a trailing slash) must never bypass `grep_files` or `find_files`.
    fs.writeFileSync(path.join(vaultB.path, 'ok.md'), '# Top-level public ok\n');
    fs.writeFileSync(path.join(vaultB.path, 'IgnoredDir', 'x\nok.md'), 'CROSS_WS_SECRET_NEWLINE_FILENAME\n');
    fs.mkdirSync(path.join(vaultB.path, 'IgnoredDir', 'a\n.'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultB.path, 'IgnoredDir', 'a\n.', 'ok.md'),
      'CROSS_WS_SECRET_NEWLINE_COLLISION\n',
    );
    fs.mkdirSync(path.join(vaultB.path, 'IgnoredNoSlash'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultB.path, 'IgnoredNoSlash', 'y\nz.md'),
      'CROSS_WS_SECRET_NOSLASH_NL\n',
    );
    // Round-4 Should Fix #1: folder containing `-<digits>-` must never misparse in `grep_files`.
    fs.mkdirSync(path.join(vaultB.path, 'Ignored-2024-x'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultB.path, 'Ignored-2024-x', 'secret.md'),
      'line1\nCROSS_WS_SECRET_DASH_DIGITS\nline3\n',
    );
    fs.mkdirSync(path.join(vaultB.path, 'Notes-2024-x'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultB.path, 'Notes-2024-x', 'visible.md'),
      'before context\nCROSS_WS_PUBLIC_DASH_DIGITS\nafter context\n',
    );
    fs.mkdirSync(path.join(vaultB.path, 'NotesFolder'), { recursive: true });
    fs.writeFileSync(path.join(vaultB.path, 'NotesFolder', 'public.md'), '# Public CROSS_WS_PUBLIC_MARKER\n');

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chatA = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Attached To A',
      docWorkspaceId: wsA.id,
    });
    const depsAttachedToA: PlannerToolDeps = {
      sessions: t.context.sessions,
      agents: t.context.agents,
      workspaces: t.context.workspaces,
      plannerWorkspaces: t.context.plannerWorkspaces,
      docWorkspaces: t.context.docWorkspaces,
      memory: t.context.memory,
      historyDeps: t.context.historyDeps,
      workspaceId: plannerWs.id,
      workspacePath: plannerWs.path,
      docWorkspaceId: wsA.id,
      docWorkspacePath: wsA.path,
      plannerChatId: chatA.id,
      plannerTurnId: 'turn-cross-ws-1',
      searchIntegration: TOOL_INTEGRATION_DISABLED,
      fetchIntegration: TOOL_INTEGRATION_DISABLED,
      jiraIntegration: TOOL_INTEGRATION_DISABLED,
      confluenceIntegration: TOOL_INTEGRATION_DISABLED,
    };

    // Protected paths in Vault B must be blocked for read, write, edit, mkdir, delete, rmdir.
    for (const rel of [
      '.git/config',
      '.obsidian/app.json',
      '.worktrees/wt1/draft.md',
      '.pocketagent-internal/state.txt',
    ]) {
      const abs = path.join(vaultB.path, rel);
      expect((await runTool('read_file', { path: abs }, depsAttachedToA)).isError).toBe(true);
      expect((await runTool('write_file', { path: abs, content: 'pwned' }, depsAttachedToA)).isError).toBe(true);
      expect(
        (await runTool('edit_file', { path: abs, edits: [{ oldText: 'CROSS_WS', newText: 'HACKED' }] }, depsAttachedToA))
          .isError,
      ).toBe(true);
      expect((await runTool('delete_file', { path: abs }, depsAttachedToA)).isError).toBe(true);
    }
    expect((await runTool('mkdir', { path: path.join(vaultB.path, '.obsidian', 'plugins') }, depsAttachedToA)).isError).toBe(
      true,
    );
    expect((await runTool('mkdir', { path: path.join(vaultB.path, '.git', 'evil') }, depsAttachedToA)).isError).toBe(true);
    expect(
      (await runTool('rmdir', { path: path.join(vaultB.path, '.obsidian'), recursive: true }, depsAttachedToA)).isError,
    ).toBe(true);
    expect((await runTool('rmdir', { path: vaultB.path, recursive: true }, depsAttachedToA)).isError).toBe(true);

    // list_dir, find_files, and grep_files (both default and grep -r fallback) must hide Vault B metadata & gitignored files.
    const listRes = await runTool('list_dir', { path: vaultB.path }, depsAttachedToA);
    expect(listRes.isError).toBe(false);
    const listLines = listRes.output.split('\n');
    expect(listLines).toContain('NotesFolder/');
    expect(listLines).not.toContain('.git/');
    expect(listLines).not.toContain('.obsidian/');
    expect(listLines).not.toContain('.worktrees/');
    expect(listLines).not.toContain('.pocketagent-internal/');
    expect(listLines).not.toContain('IgnoredDir/');

    const findRes = await runTool('find_files', { path: vaultB.path, namePattern: '*' }, depsAttachedToA);
    expect(findRes.isError).toBe(false);
    expect(findRes.output).toContain('public.md');
    expect(findRes.output).not.toContain('/.git/');
    expect(findRes.output).not.toContain('/.obsidian');
    expect(findRes.output).not.toContain('/.worktrees');
    expect(findRes.output).not.toContain('/IgnoredDir');
    expect(findRes.output).not.toContain('/IgnoredNoSlash');

    const grepRes = await runTool('grep_files', { path: vaultB.path, pattern: 'CROSS_WS_', context: 1 }, depsAttachedToA);
    expect(grepRes.isError).toBe(false);
    expect(grepRes.output).toContain('CROSS_WS_PUBLIC_MARKER');
    expect(grepRes.output).toContain('CROSS_WS_PUBLIC_DASH_DIGITS');
    expect(grepRes.output).toContain('Notes-2024-x/visible.md:2:CROSS_WS_PUBLIC_DASH_DIGITS');
    expect(grepRes.output).toContain('Notes-2024-x/visible.md-1-before context');
    expect(grepRes.output).not.toContain('\0');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_GIT_TOKEN');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_OBSIDIAN');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_WORKTREE');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_INTERNAL');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_IGNORED');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_DASH_DIGITS');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_NEWLINE_FILENAME');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_NEWLINE_COLLISION');
    expect(grepRes.output).not.toContain('CROSS_WS_SECRET_NOSLASH_NL');
    expect(grepRes.output).not.toContain('IgnoredDir/x');

    // Regression (Round-3 Must Fix #1): register the parent folder (`rootsDir`) as a project
    // workspace; running `grep_files` or `find_files` from that parent folder with
    // `filePattern: '*'` (or `filePattern: 'config'`) must NEVER leak Vault B's `.git/config`,
    // `.obsidian/`, `.worktrees/`, `.pocketagent*`, or gitignored files — for BOTH attached
    // and unattached chats!
    await t.context.workspaces.add(rootsDir);
    const unattachedDeps: PlannerToolDeps = {
      ...depsAttachedToA,
      docWorkspaceId: null,
      docWorkspacePath: null,
    };
    for (const activeDeps of [depsAttachedToA, unattachedDeps]) {
      for (const filePattern of ['*', 'config']) {
        const parentGrep = await runTool(
          'grep_files',
          { path: rootsDir, pattern: 'CROSS_WS_', filePattern },
          activeDeps,
        );
        expect(parentGrep.isError).toBe(false);
        if (filePattern === '*') {
          expect(parentGrep.output).toContain('CROSS_WS_PUBLIC_MARKER');
          expect(parentGrep.output).toContain('CROSS_WS_PUBLIC_DASH_DIGITS');
        }
        expect(parentGrep.output).not.toContain('\0');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_GIT_TOKEN');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_OBSIDIAN');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_WORKTREE');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_INTERNAL');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_IGNORED');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_DASH_DIGITS');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_NEWLINE_FILENAME');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_NEWLINE_COLLISION');
        expect(parentGrep.output).not.toContain('CROSS_WS_SECRET_NOSLASH_NL');
        expect(parentGrep.output).not.toContain('IgnoredDir/x');
      }
      const parentFind = await runTool('find_files', { path: rootsDir, namePattern: '*' }, activeDeps);
      expect(parentFind.isError).toBe(false);
      expect(parentFind.output).toContain('public.md');
      expect(parentFind.output).not.toContain('/.git/');
      expect(parentFind.output).not.toContain('/.obsidian');
      expect(parentFind.output).not.toContain('/.worktrees');
      expect(parentFind.output).not.toContain('/.pocketagent-internal');
      expect(parentFind.output).not.toContain('/IgnoredDir');
      expect(parentFind.output).not.toContain('/IgnoredNoSlash');
    }

    // Exercise the REAL `grep -r` fallback when `rg` is absent from PATH (resetting
    // `executableCache` so cached `rg` is not reused, and asserting the `grep` wrapper
    // actually executed!).
    const binWithoutRg = path.join(fixtureDir, 'bin-no-rg');
    fs.mkdirSync(binWithoutRg, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin) {
      const grepRanMarker = path.join(fixtureDir, 'grep-fallback-ran.txt');
      fs.writeFileSync(
        path.join(binWithoutRg, 'grep'),
        `#!/bin/sh\necho ran >> '${grepRanMarker}'\nexec '${grepBin}' "$@"\n`,
        { mode: 0o755 },
      );
      if (findBin) {
        fs.symlinkSync(findBin, path.join(binWithoutRg, 'find'));
      }
      const origPath = process.env.PATH;
      process.env.PATH = binWithoutRg;
      resetExecutableCacheForTests();
      try {
        for (const searchRoot of [vaultB.path, rootsDir]) {
          const fallbackGrep = await runTool(
            'grep_files',
            { path: searchRoot, pattern: 'CROSS_WS_', filePattern: '*', context: 1 },
            depsAttachedToA,
          );
          expect(fallbackGrep.isError).toBe(false);
          expect(fallbackGrep.output).toContain('CROSS_WS_PUBLIC_MARKER');
          expect(fallbackGrep.output).toContain('CROSS_WS_PUBLIC_DASH_DIGITS');
          expect(fallbackGrep.output).not.toContain('\0');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_GIT_TOKEN');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_OBSIDIAN');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_WORKTREE');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_INTERNAL');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_IGNORED');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_DASH_DIGITS');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_NEWLINE_FILENAME');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_NEWLINE_COLLISION');
          expect(fallbackGrep.output).not.toContain('CROSS_WS_SECRET_NOSLASH_NL');
          expect(fallbackGrep.output).not.toContain('IgnoredDir/x');
          if (findBin) {
            const fallbackFind = await runTool('find_files', { path: searchRoot, namePattern: '*' }, depsAttachedToA);
            expect(fallbackFind.isError).toBe(false);
            expect(fallbackFind.output).toContain('public.md');
            expect(fallbackFind.output).not.toContain('/IgnoredDir');
            expect(fallbackFind.output).not.toContain('/IgnoredNoSlash');
            expect(fallbackFind.output).not.toContain('\0');
          }
        }
        expect(fs.existsSync(grepRanMarker)).toBe(true);
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }

    // Regression (Round-3 Should Fix #2): non-metadata files (`draft.md~`, `node_modules/n.md`)
    // in a doc workspace must NOT be falsely refused by `isProtectedWorkspacePath`.
    fs.writeFileSync(path.join(wsADir, 'draft.md~'), 'backup note\n');
    fs.mkdirSync(path.join(wsADir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(wsADir, 'node_modules', 'n.md'), 'pkg note\n');
    expect((await runTool('read_file', { path: path.join(wsADir, 'draft.md~') }, depsAttachedToA)).isError).toBe(false);
    expect((await runTool('read_file', { path: path.join(wsADir, 'node_modules', 'n.md') }, depsAttachedToA)).isError).toBe(
      false,
    );
    expect(
      (await runTool('write_file', { path: path.join(wsADir, 'draft.md~'), content: 'updated backup\n' }, depsAttachedToA))
        .isError,
    ).toBe(false);

    // rmdir({ recursive: true }) on a normal subfolder of Vault B from a chat attached to Workspace A
    // must route through Vault B's trash-safe deleteFile rather than raw fs.rm.
    const rmdirRes = await runTool(
      'rmdir',
      { path: path.join(vaultB.path, 'NotesFolder'), recursive: true },
      depsAttachedToA,
    );
    expect(rmdirRes.isError).toBe(false);
    expect(rmdirRes.output).toContain('workspace trash');
    expect(fs.existsSync(path.join(vaultB.path, 'NotesFolder'))).toBe(false);
    const trashB = (await get(`/api/doc-workspaces/${vaultB.id}/trash`)).json<DocTrashListResponse>();
    expect(trashB.entries.some((e) => e.relPath === 'NotesFolder/public.md')).toBe(true);
  });

  it('marks unreadable subfolders as truncated (read_error) without false tombstones and distinguishes max_depth', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Unreadable Vault',
      parentDir: rootsDir,
      folderName: 'unreadable-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    await post(`/api/notes/vaults/${vault.id}/note`, { path: 'Visible.md', content: '# Visible\n' });
    await post(`/api/notes/vaults/${vault.id}/note`, { path: 'Locked/Secret.md', content: '# Secret\n' });
    await t.context.docWorkspaces.ensureFileFresh(vault.id, 'Locked/Secret.md');

    // Only run chmod 0o000 assertion when not running as root (root bypasses DAC read bits).
    if (process.getuid?.() !== 0) {
      const lockedDir = path.join(vault.path, 'Locked');
      fs.chmodSync(lockedDir, 0o000);
      try {
        const treeRes = await get(`/api/notes/vaults/${vault.id}/tree`);
        expect(treeRes.statusCode).toBe(200);
        const tree = treeRes.json<NoteVaultTreeResponse>();
        expect(tree.truncated).toBe(true);
        expect(tree.truncationReason).toBe('read_error');

        const events: unknown[] = [];
        const unsub = t.context.docWorkspaces.subscribeWorkspaceEvents(vault.id, (ev) => events.push(ev));
        await t.context.docWorkspaces.rescanAndRetryWatcher(vault.id);
        unsub();

        expect(events.some((e) => (e as { type?: string }).type === 'file_deleted')).toBe(false);
        const trash = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
        expect(trash.entries).toHaveLength(0);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }

      // After restoring permissions, the tree is no longer truncated and Locked/Secret.md is intact.
      const recoveredTree = (await get(`/api/notes/vaults/${vault.id}/tree`)).json<NoteVaultTreeResponse>();
      expect(recoveredTree.truncated).toBeFalsy();
      expect(recoveredTree.truncationReason).toBeUndefined();
      expect(recoveredTree.entries.some((e) => e.path === 'Locked/Secret.md')).toBe(true);
    }

    // Deep nesting (>32 levels) sets truncated: true with truncationReason: 'max_depth'.
    let cursor = vault.path;
    for (let d = 0; d < 35; d++) {
      cursor = path.join(cursor, `d${d}`);
    }
    fs.mkdirSync(cursor, { recursive: true });
    fs.writeFileSync(path.join(cursor, 'leaf.md'), '# Deep\n');
    const deepTree = (await get(`/api/notes/vaults/${vault.id}/tree`)).json<NoteVaultTreeResponse>();
    expect(deepTree.truncated).toBe(true);
    expect(deepTree.truncationReason).toBe('max_depth');
  });

  it('allows deleting folders containing disposable .DS_Store / Thumbs.db files while still refusing directories named .DS_Store', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Finder Meta Vault',
      parentDir: rootsDir,
      folderName: 'finder-meta-vault',
    });
    const vault = createRes.json<NoteVaultInfo>();

    // Even when .gitignore lists .DS_Store and Thumbs.db, regular OS metadata files
    // inside a normal folder must not block moving the folder to Trash.
    fs.writeFileSync(path.join(vault.path, '.gitignore'), '.DS_Store\nThumbs.db\n');
    fs.mkdirSync(path.join(vault.path, 'Archive', 'Sub'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'Archive', '.DS_Store'), 'finder-junk');
    fs.writeFileSync(path.join(vault.path, 'Archive', 'Sub', 'Thumbs.db'), 'explorer-junk');
    fs.writeFileSync(path.join(vault.path, 'Archive', 'Sub', 'kept.md'), '# Kept note\n');

    const delRes = await del(`/api/doc-workspaces/${vault.id}/files?path=Archive`);
    expect(delRes.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, 'Archive'))).toBe(false);
    const trash = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
    expect(trash.entries.some((e) => e.relPath === 'Archive/Sub/kept.md')).toBe(true);

    // A directory named `.DS_Store` (which could hold real files) is NOT disposable and must still be refused.
    fs.mkdirSync(path.join(vault.path, 'Tricky', '.DS_Store'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, 'Tricky', '.DS_Store', 'hidden.md'), 'important');
    const trickyRes = await del(`/api/doc-workspaces/${vault.id}/files?path=Tricky`);
    expect(trickyRes.statusCode).toBe(400);
    expect(fs.existsSync(path.join(vault.path, 'Tricky', '.DS_Store', 'hidden.md'))).toBe(true);

    // TOCTOU safety: if a concurrent writer drops an unsnapshotted file into the folder
    // after inspection and before rmdir, non-recursive rmdir fails with ENOTEMPTY instead
    // of silently destroying the concurrent file, while already-unlinked files stay in Trash.
    const raceDir = path.join(vault.path, 'RaceDir');
    fs.mkdirSync(raceDir, { recursive: true });
    fs.writeFileSync(path.join(raceDir, 'original.md'), '# Original\n');
    const concurrentFile = path.join(raceDir, 'created-mid-delete.md');
    const svcInternal = t.context.docWorkspaces as unknown as {
      storeBlobFromFile: (wsId: string, abs: string) => { sha256: string; size: number };
    };
    const origStore = svcInternal.storeBlobFromFile.bind(t.context.docWorkspaces);
    const spy = vi.spyOn(svcInternal, 'storeBlobFromFile').mockImplementation((wsId, abs) => {
      const res = origStore(wsId, abs);
      if (abs.endsWith('original.md')) {
        fs.writeFileSync(concurrentFile, '# Brand new concurrent edit\n');
      }
      return res;
    });
    try {
      const raceRes = await del(`/api/doc-workspaces/${vault.id}/files?path=RaceDir`);
      expect(raceRes.statusCode).toBe(400);
      expect(fs.readFileSync(concurrentFile, 'utf8')).toBe('# Brand new concurrent edit\n');
      const trashAfterRace = (await get(`/api/doc-workspaces/${vault.id}/trash`)).json<DocTrashListResponse>();
      expect(trashAfterRace.entries.some((e) => e.relPath === 'RaceDir/original.md')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves user GIT_SSH_COMMAND and core.sshCommand (appending -o BatchMode=yes) during vault clone', async () => {
    const bareRepo = createBareObsidianFixture(fixtureDir);
    const fakeSsh = path.join(fixtureDir, 'fake-ssh.sh');
    const captureEnvFile = path.join(fixtureDir, 'ssh-env-args.txt');
    const captureCfgFile = path.join(fixtureDir, 'ssh-cfg-args.txt');

    fs.writeFileSync(
      fakeSsh,
      [
        '#!/bin/sh',
        'printf "%s\\n" "$@" > "$PA_TEST_SSH_CAPTURE"',
        'for last; do :; done',
        'exec sh -c "$last"',
      ].join('\n'),
      { mode: 0o755 },
    );

    const origSshCmd = process.env.GIT_SSH_COMMAND;
    const origGitCfg = process.env.GIT_CONFIG_GLOBAL;
    const origCapture = process.env.PA_TEST_SSH_CAPTURE;
    try {
      // 1. Custom GIT_SSH_COMMAND preserved with `-o BatchMode=yes` appended.
      process.env.PA_TEST_SSH_CAPTURE = captureEnvFile;
      process.env.GIT_SSH_COMMAND = `sh '${fakeSsh}' -i /custom/env_key`;
      const envCloneRes = await post('/api/notes/vaults', {
        mode: 'clone',
        remoteUrl: `ssh://localhost${bareRepo}`,
        parentDir: rootsDir,
        folderName: 'cloned-env-ssh',
      });
      expect(envCloneRes.statusCode).toBe(201);
      const envArgs = fs.readFileSync(captureEnvFile, 'utf8').trim().split('\n');
      expect(envArgs).toContain('-i');
      expect(envArgs).toContain('/custom/env_key');
      expect(envArgs).toContain('-o');
      expect(envArgs).toContain('BatchMode=yes');

      // 2. When GIT_SSH_COMMAND is unset, global git `core.sshCommand` is preserved with `-o BatchMode=yes`.
      delete process.env.GIT_SSH_COMMAND;
      const customGitConfig = path.join(fixtureDir, 'custom.gitconfig');
      fs.writeFileSync(customGitConfig, `[core]\n\tsshCommand = sh '${fakeSsh}' -i /custom/cfg_key\n`);
      process.env.GIT_CONFIG_GLOBAL = customGitConfig;
      process.env.PA_TEST_SSH_CAPTURE = captureCfgFile;

      const cfgCloneRes = await post('/api/notes/vaults', {
        mode: 'clone',
        remoteUrl: `ssh://localhost${bareRepo}`,
        parentDir: rootsDir,
        folderName: 'cloned-cfg-ssh',
      });
      expect(cfgCloneRes.statusCode).toBe(201);
      const cfgArgs = fs.readFileSync(captureCfgFile, 'utf8').trim().split('\n');
      expect(cfgArgs).toContain('-i');
      expect(cfgArgs).toContain('/custom/cfg_key');
      expect(cfgArgs).toContain('-o');
      expect(cfgArgs).toContain('BatchMode=yes');
    } finally {
      if (origSshCmd === undefined) delete process.env.GIT_SSH_COMMAND;
      else process.env.GIT_SSH_COMMAND = origSshCmd;
      if (origGitCfg === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = origGitCfg;
      if (origCapture === undefined) delete process.env.PA_TEST_SSH_CAPTURE;
      else process.env.PA_TEST_SSH_CAPTURE = origCapture;
    }
  });

  it('allows creating and saving notes over 1 MiB (up to the 5 MiB editable cap) without hitting 413', async () => {
    const createVaultRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Large Note Vault',
      parentDir: rootsDir,
      folderName: 'large-note-vault',
    });
    expect(createVaultRes.statusCode).toBe(201);
    const vault = createVaultRes.json<NoteVaultInfo>();

    // Create a ~1.8 MiB note (exceeds Fastify's default 1 MiB bodyLimit).
    const initialBody = `# Huge Note\n\n${'A'.repeat(1_800_000)}\n`;
    const createdRes = await post(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Huge.md',
      content: initialBody,
    });
    expect(createdRes.statusCode).toBe(201);
    const created = createdRes.json<NoteDocumentResponse>();
    expect(created.size).toBe(Buffer.byteLength(initialBody, 'utf8'));

    // Edit and save a ~2.2 MiB version over PUT with baseVersion.
    const updatedBody = `# Huge Note Updated\n\n${'B'.repeat(2_200_000)}\n`;
    const savedRes = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Huge.md',
      content: updatedBody,
      baseVersion: created.version,
    });
    expect(savedRes.statusCode).toBe(200);
    const saved = savedRes.json<SaveNoteResponse>();
    expect(saved.size).toBe(Buffer.byteLength(updatedBody, 'utf8'));
    expect(fs.readFileSync(path.join(vault.path, 'Huge.md'), 'utf8')).toBe(updatedBody);

    // Round-4 Nit #1: A ~4.5 MiB note dense with `\n` expands to ~9 MiB in JSON escaping;
    // must still succeed under the 12 MiB Fastify bodyLimit.
    const escapedHeavyBody = '\n'.repeat(4_500_000);
    const escapedHeavyRes = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Huge.md',
      content: escapedHeavyBody,
      baseVersion: saved.version,
    });
    expect(escapedHeavyRes.statusCode).toBe(200);
    const savedHeavy = escapedHeavyRes.json<SaveNoteResponse>();
    expect(savedHeavy.size).toBe(Buffer.byteLength(escapedHeavyBody, 'utf8'));
    expect(fs.readFileSync(path.join(vault.path, 'Huge.md'), 'utf8')).toBe(escapedHeavyBody);

    // Notes exceeding the 5 MiB editable cap return a clean 400 validation error.
    const oversizedBody = 'X'.repeat(5 * 1024 * 1024 + 1024);
    const oversizedRes = await put(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Huge.md',
      content: oversizedBody,
      baseVersion: savedHeavy.version,
    });
    expect(oversizedRes.statusCode).toBe(400);
  });

  it('checks all containing workspaces in createSearchFilter when a vault is nested inside an earlier outer doc workspace (Round-4 Should Fix #2)', async () => {
    // Register the outer doc workspace FIRST so it precedes the inner vault in `list()`.
    const outerDir = path.join(rootsDir, 'outer-doc-ws');
    fs.mkdirSync(outerDir, { recursive: true });
    fs.writeFileSync(path.join(outerDir, 'outer.md'), '# Outer NESTED_OUTER_PUBLIC\n');
    const outerWs = t.context.docWorkspaces.create({ name: 'Outer Docs', path: outerDir });
    await t.context.workspaces.add(outerDir);

    // Create a Notes vault NESTED inside the outer doc workspace.
    const innerVaultRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Inner Nested Vault',
      parentDir: outerDir,
      folderName: 'inner-vault',
    });
    expect(innerVaultRes.statusCode).toBe(201);
    const innerVault = innerVaultRes.json<NoteVaultInfo>();

    fs.appendFileSync(path.join(innerVault.path, '.git', 'config'), '\n# NESTED_VAULT_SECRET_GIT\n');
    fs.writeFileSync(path.join(innerVault.path, '.gitignore'), 'Private-2024-1/\n');
    fs.mkdirSync(path.join(innerVault.path, 'Private-2024-1'), { recursive: true });
    fs.writeFileSync(
      path.join(innerVault.path, 'Private-2024-1', 'secret.md'),
      'NESTED_VAULT_SECRET_GITIGNORED\n',
    );
    fs.writeFileSync(path.join(innerVault.path, 'Public.md'), '# Public NESTED_VAULT_PUBLIC_OK\n');

    // `findContainingWorkspace` must resolve files inside `inner-vault` to the deepest workspace (`innerVault`).
    const contained = t.context.docWorkspaces.findContainingWorkspace(path.join(innerVault.path, 'Public.md'));
    expect(contained?.workspace.id).toBe(innerVault.id);

    // `createSearchFilter` from outerDir must check BOTH outerWs and innerVault (not short-circuit on outerWs).
    const filter = t.context.docWorkspaces.createSearchFilter(outerDir);
    expect(filter.containingWorkspace?.id).toBe(outerWs.id);
    expect(filter.shouldExclude(path.join(innerVault.path, 'Private-2024-1', 'secret.md'), false)).toBe(true);
    expect(filter.shouldExclude(path.join(innerVault.path, 'Public.md'), false)).toBe(false);

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Outer Chat',
      docWorkspaceId: outerWs.id,
    });
    const outerDeps: PlannerToolDeps = {
      sessions: t.context.sessions,
      agents: t.context.agents,
      workspaces: t.context.workspaces,
      plannerWorkspaces: t.context.plannerWorkspaces,
      docWorkspaces: t.context.docWorkspaces,
      memory: t.context.memory,
      historyDeps: t.context.historyDeps,
      workspaceId: plannerWs.id,
      workspacePath: plannerWs.path,
      docWorkspaceId: outerWs.id,
      docWorkspacePath: outerWs.path,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-nested-1',
      searchIntegration: TOOL_INTEGRATION_DISABLED,
      fetchIntegration: TOOL_INTEGRATION_DISABLED,
      jiraIntegration: TOOL_INTEGRATION_DISABLED,
      confluenceIntegration: TOOL_INTEGRATION_DISABLED,
    };

    for (const root of [outerDir, innerVault.path]) {
      const grepRes = await runTool(
        'grep_files',
        { path: root, pattern: 'NESTED_', filePattern: '*' },
        outerDeps,
      );
      expect(grepRes.isError).toBe(false);
      expect(grepRes.output).toContain('NESTED_VAULT_PUBLIC_OK');
      expect(grepRes.output).not.toContain('NESTED_VAULT_SECRET_GITIGNORED');
      expect(grepRes.output).not.toContain('NESTED_VAULT_SECRET_GIT');

      const findRes = await runTool('find_files', { path: root, namePattern: '*' }, outerDeps);
      expect(findRes.isError).toBe(false);
      expect(findRes.output).toContain('Public.md');
      expect(findRes.output).not.toContain('Private-2024-1');
    }
  });

  it('keeps all text hits alongside late-NUL binary files, preserves non-UTF-8 filenames, and escapes newline paths in find_files (Round-6)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round6 Search Vault',
      parentDir: rootsDir,
      folderName: 'round6-search-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();

    // 1. Round-6 Should Fix #1: 30 binary files that match BEFORE their first NUL
    // (past ripgrep's initial 64 KiB binary sniff window) plus 30 single-match text files.
    const lateBinSuffix = Buffer.concat([Buffer.alloc(130_000, 0x61), Buffer.from([0, 0, 0])]);
    for (let i = 0; i < 30; i++) {
      const idx = String(i).padStart(2, '0');
      fs.writeFileSync(
        path.join(vault.path, `late${idx}.bin`),
        Buffer.concat([Buffer.from(`BIN_MIX_NEEDLE in bin ${idx}\n`), lateBinSuffix]),
      );
      fs.writeFileSync(path.join(vault.path, `t${idx}.txt`), `BIN_MIX_NEEDLE in text ${idx}\n`);
    }

    // 2. Round-6 Nit #1: non-UTF-8 filename (`caf\xE9.md`) in public vs gitignored folder.
    fs.writeFileSync(path.join(vault.path, '.gitignore'), 'SecretNonUtf8/\n');
    fs.mkdirSync(path.join(vault.path, 'SecretNonUtf8'), { recursive: true });
    let nonUtf8Created = false;
    try {
      const pubNonUtf8 = Buffer.concat([Buffer.from(`${vault.path}/caf`), Buffer.from([0xe9]), Buffer.from('.md')]);
      const secNonUtf8 = Buffer.concat([
        Buffer.from(`${vault.path}/SecretNonUtf8/caf`),
        Buffer.from([0xe9]),
        Buffer.from('.md'),
      ]);
      fs.writeFileSync(pubNonUtf8, 'NON_UTF8_NEEDLE_PUBLIC\n');
      fs.writeFileSync(secNonUtf8, 'NON_UTF8_NEEDLE_SECRET\n');
      nonUtf8Created = true;
    } catch {
      // macOS APFS enforces UTF-8 filenames; Linux ext4/tmpfs allows arbitrary non-NUL bytes.
    }

    // 3. Round-6 Nit #2: visible filename containing a newline (`x\n/etc/passwd`) must be escaped on one line in `find_files`.
    const nlDir = path.join(vault.path, 'x\n', 'etc');
    fs.mkdirSync(nlDir, { recursive: true });
    fs.writeFileSync(path.join(nlDir, 'passwd'), 'not real passwd\n');

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round6 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r6-1',
    });

    const assertAll30TextHits = (output: string): void => {
      for (let i = 0; i < 30; i++) {
        const idx = String(i).padStart(2, '0');
        expect(output).toContain(`BIN_MIX_NEEDLE in text ${idx}`);
      }
    };

    // Default engine (`rg --json` / `fd --print0` when installed):
    const rgBinMix = await runTool(
      'grep_files',
      { path: vault.path, pattern: 'BIN_MIX_NEEDLE', maxResults: 100 },
      toolDeps,
    );
    expect(rgBinMix.isError).toBe(false);
    assertAll30TextHits(rgBinMix.output);

    if (nonUtf8Created) {
      const rgNonUtf8 = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'NON_UTF8_NEEDLE_', filePattern: '*' },
        toolDeps,
      );
      expect(rgNonUtf8.isError).toBe(false);
      expect(rgNonUtf8.output).toContain('NON_UTF8_NEEDLE_PUBLIC');
      expect(rgNonUtf8.output).not.toContain('NON_UTF8_NEEDLE_SECRET');
    }

    const fdFind = await runTool('find_files', { path: vault.path, namePattern: 'passwd' }, toolDeps);
    expect(fdFind.isError).toBe(false);
    const fdLines = fdFind.output.split('\n');
    expect(fdLines.some((l) => l.trim() === '/etc/passwd')).toBe(false);
    expect(fdFind.output).toContain('x\\n/etc/passwd');

    // Fallback engine (`grep --null` / `find -print0` with `rg` and `fd` absent from PATH):
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r6');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        const grepBinMix = await runTool(
          'grep_files',
          { path: vault.path, pattern: 'BIN_MIX_NEEDLE', maxResults: 100 },
          toolDeps,
        );
        expect(grepBinMix.isError).toBe(false);
        assertAll30TextHits(grepBinMix.output);

        if (nonUtf8Created) {
          const grepNonUtf8 = await runTool(
            'grep_files',
            { path: vault.path, pattern: 'NON_UTF8_NEEDLE_', filePattern: '*' },
            toolDeps,
          );
          expect(grepNonUtf8.isError).toBe(false);
          expect(grepNonUtf8.output).toContain('NON_UTF8_NEEDLE_PUBLIC');
          expect(grepNonUtf8.output).not.toContain('NON_UTF8_NEEDLE_SECRET');
        }

        const fallbackFind = await runTool('find_files', { path: vault.path, namePattern: 'passwd' }, toolDeps);
        expect(fallbackFind.isError).toBe(false);
        expect(fallbackFind.output.split('\n').some((l) => l.trim() === '/etc/passwd')).toBe(false);
        expect(fallbackFind.output).toContain('x\\n/etc/passwd');
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });

  it('reports >512 KB matching lines without dropping other hits and tolerates chmod 000 paths on both engines (Round-7)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round7 Search Vault',
      parentDir: rootsDir,
      folderName: 'round7-search-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();

    // 1. 700 KB single matching line (exceeds 256 KB stream line limit and old 512 KB cap)
    //    plus a gitignored 700 KB file, 5 small matching files, and a CRLF file.
    fs.writeFileSync(path.join(vault.path, '.gitignore'), 'IgnoredHuge/\n');
    fs.mkdirSync(path.join(vault.path, 'IgnoredHuge'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, 'IgnoredHuge', 'secret.min.js'),
      `${'z'.repeat(700_000)}HUGE_LINE_NEEDLE\n`,
    );
    fs.writeFileSync(
      path.join(vault.path, 'huge.min.js'),
      `${'x'.repeat(700_000)}HUGE_LINE_NEEDLE${'y'.repeat(20_000)}\n`,
    );
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(vault.path, `small${i}.txt`), `HUGE_LINE_NEEDLE in small${i}\n`);
    }
    fs.writeFileSync(path.join(vault.path, 'crlf.txt'), 'HUGE_LINE_NEEDLE crlf\r\n');

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round7 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r7-1',
    });

    const assertLongLineAndLimit = async (engine: 'rg' | 'grep'): Promise<void> => {
      const res = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'HUGE_LINE_NEEDLE', filePattern: '*' },
        toolDeps,
      );
      expect(res.isError).toBe(false);
      expect(res.output).toContain('huge.min.js:1:');
      if (engine === 'rg') {
        expect(res.output).toContain('huge.min.js:1:[line too long]');
      } else {
        expect(res.output).toContain('[line truncated]');
      }
      for (let i = 0; i < 5; i++) {
        expect(res.output).toContain(`HUGE_LINE_NEEDLE in small${i}`);
      }
      expect(res.output).not.toContain('IgnoredHuge');
      expect(res.output).toContain('HUGE_LINE_NEEDLE crlf');
      expect(res.output).not.toContain('\r');

      // Early stop at `maxResults: 2` resolves promptly and surfaces truncation note.
      const limited = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'HUGE_LINE_NEEDLE', maxResults: 2 },
        toolDeps,
      );
      expect(limited.isError).toBe(false);
      expect(limited.output).toContain('more lines');

      // Real regex syntax error still reports `${engine} failed:` cleanly.
      const badRegex = await runTool('grep_files', { path: vault.path, pattern: '[' }, toolDeps);
      expect(badRegex.output).toMatch(/failed:/);
    };

    const hasRg = hasExecutableOnPath(['rg']);
    const hasFd = hasExecutableOnPath(['fd', 'fdfind']);
    await assertLongLineAndLimit(hasRg ? 'rg' : 'grep');

    if (!hasRg && process.platform !== 'win32') {
      // Exercise `streamRgJsonCommand`'s >256 KiB JSON line recovery even on hosts
      // without `rg` installed (such as CI runners).
      const binFakeRg = path.join(fixtureDir, 'bin-fake-rg-r7');
      fs.mkdirSync(binFakeRg, { recursive: true });
      const fakeRgScript = path.join(binFakeRg, 'fake-rg.mjs');
      fs.writeFileSync(
        fakeRgScript,
        [
          'const big = "x".repeat(700_000) + "HUGE_LINE_NEEDLE" + "y".repeat(20_000) + "\\n";',
          'const emit = (p, l) => process.stdout.write(JSON.stringify({',
          '  type: "match",',
          '  data: { path: { text: p }, lines: { text: l }, line_number: 1, absolute_offset: 0 },',
          '}) + "\\n");',
          'emit("./IgnoredHuge/secret.min.js", big);',
          'emit("./huge.min.js", big);',
          'emit("./small0.txt", "HUGE_LINE_NEEDLE in small0\\n");',
          'emit("./crlf.txt", "HUGE_LINE_NEEDLE crlf\\r\\n");',
          'process.stdout.end();',
          '',
        ].join('\n'),
      );
      const shQuote = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
      fs.writeFileSync(
        path.join(binFakeRg, 'rg'),
        `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fakeRgScript)}\n`,
        { mode: 0o755 },
      );
      const origPath = process.env.PATH;
      process.env.PATH = binFakeRg;
      resetExecutableCacheForTests();
      try {
        const res = await runTool(
          'grep_files',
          { path: vault.path, pattern: 'HUGE_LINE_NEEDLE', filePattern: '*' },
          toolDeps,
        );
        expect(res.isError).toBe(false);
        expect(res.output).toContain('huge.min.js:1:[line too long]');
        expect(res.output).toContain('HUGE_LINE_NEEDLE in small0');
        expect(res.output).toContain('HUGE_LINE_NEEDLE crlf');
        expect(res.output).not.toContain('\r');
        expect(res.output).not.toContain('IgnoredHuge');
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }

    // 2. Unreadable file and directory (`chmod 000`) must NOT discard readable matches or fail `find_files`.
    const unreadableFile = path.join(vault.path, 'unreadable.md');
    const lockedDir = path.join(vault.path, 'locked-dir');
    fs.writeFileSync(unreadableFile, 'HUGE_LINE_NEEDLE unreadable\n');
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'inside.txt'), 'HUGE_LINE_NEEDLE inside\n');

    const runWithUnreadable = async (isFallback: boolean): Promise<void> => {
      if (process.getuid?.() === 0) return;
      fs.chmodSync(unreadableFile, 0o000);
      fs.chmodSync(lockedDir, 0o000);
      try {
        const grepRes = await runTool('grep_files', { path: vault.path, pattern: 'HUGE_LINE_NEEDLE' }, toolDeps);
        expect(grepRes.isError).toBe(false);
        expect(grepRes.output).not.toMatch(/^(?:ripgrep|grep) failed:/);
        for (let i = 0; i < 5; i++) {
          expect(grepRes.output).toContain(`HUGE_LINE_NEEDLE in small${i}`);
        }
        expect(grepRes.output).toContain('some paths could not be read:');

        const missRes = await runTool('grep_files', { path: vault.path, pattern: 'NO_SUCH_MATCH_R7' }, toolDeps);
        expect(missRes.output).toContain('No matches found.');
        expect(missRes.output).toContain('some paths could not be read:');

        const findRes = await runTool('find_files', { path: vault.path, namePattern: '*' }, toolDeps);
        expect(findRes.isError).toBe(false);
        expect(findRes.output).not.toMatch(/^(?:fd|find) failed:/);
        expect(findRes.output).toContain('small0.txt');
        // Search root itself must not appear as a bare line in either engine.
        expect(findRes.output.split('\n').some((l) => l === vault.path)).toBe(false);
        if (isFallback) {
          expect(findRes.output).toContain('some paths could not be read:');
        }
      } finally {
        fs.chmodSync(unreadableFile, 0o644);
        fs.chmodSync(lockedDir, 0o755);
      }
    };

    await runWithUnreadable(!hasFd);

    // Repeat all assertions under the `grep --null` / `find -print0` fallback!
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r7');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        await assertLongLineAndLimit('grep');
        await runWithUnreadable(true);
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });

  it('never leaks gitignored chmod 000 paths in stderr notes, stops early inside a large single file, and marks truncated CJK lines (Round-8)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round8 Search Vault',
      parentDir: rootsDir,
      folderName: 'round8-search-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();
    await t.context.workspaces.add(rootsDir);

    fs.writeFileSync(path.join(vault.path, '.gitignore'), 'Private-2024-x/\n');
    const privateDir = path.join(vault.path, 'Private-2024-x');
    const lockedSecretFile = path.join(privateDir, 'locked-secret-name');
    const lockedSecretDir = path.join(privateDir, 'locked-secret-dir');
    fs.mkdirSync(lockedSecretDir, { recursive: true });
    fs.writeFileSync(lockedSecretFile, 'R8_NEEDLE secret\n');
    fs.writeFileSync(path.join(vault.path, 'visible.txt'), 'R8_NEEDLE visible\n');
    // 200k matching lines in one file (~4.4 MB) to verify per-file `--max-count` / `-m`.
    fs.writeFileSync(path.join(vault.path, 'huge-matches.log'), 'FAST_STOP_R8 line\n'.repeat(200_000));
    // Long CJK line (600 3-byte chars) to verify `[line truncated]` & zero U+FFFD on both engines.
    fs.writeFileSync(path.join(vault.path, 'wide-cjk.txt'), `WIDE_CJK_R8 ${'中'.repeat(600)}\n`);

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round8 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r8-1',
    });

    const assertRound8 = async (): Promise<void> => {
      // 1. Single large file early stop (`maxResults: 3`).
      const t0 = Date.now();
      const fast = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'FAST_STOP_R8', maxResults: 3 },
        toolDeps,
      );
      const elapsedMs = Date.now() - t0;
      expect(fast.isError).toBe(false);
      expect(fast.output).toContain('more lines');
      expect(elapsedMs).toBeLessThan(3_000);

      // 2. Long CJK line always carries `[line truncated]` and never ends in a split-UTF8 U+FFFD.
      const wide = await runTool('grep_files', { path: vault.path, pattern: 'WIDE_CJK_R8' }, toolDeps);
      expect(wide.isError).toBe(false);
      expect(wide.output).toContain('wide-cjk.txt:1:');
      expect(wide.output).toContain('[line truncated]');
      expect(wide.output).toContain('long lines were cut to 500 characters');
      expect(wide.output).not.toContain('\uFFFD');

      // 3. Gitignored chmod 000 entries must NEVER leak into `[some paths could not be read: ...]`.
      if (process.getuid?.() !== 0) {
        fs.chmodSync(lockedSecretFile, 0o000);
        fs.chmodSync(lockedSecretDir, 0o000);
        try {
          for (const searchRoot of [vault.path, rootsDir]) {
            for (const filePattern of ['*', '**']) {
              const g = await runTool(
                'grep_files',
                { path: searchRoot, pattern: 'R8_NEEDLE', filePattern },
                toolDeps,
              );
              expect(g.isError).toBe(false);
              expect(g.output).toContain('R8_NEEDLE visible');
              expect(g.output).not.toContain('Private-2024-x');
              expect(g.output).not.toContain('locked-secret-name');
              expect(g.output).not.toContain('locked-secret-dir');
              expect(g.output).not.toContain('some paths could not be read');
            }
            const f = await runTool('find_files', { path: searchRoot, namePattern: '*' }, toolDeps);
            expect(f.isError).toBe(false);
            expect(f.output).toContain('visible.txt');
            expect(f.output).not.toContain('Private-2024-x');
            expect(f.output).not.toContain('locked-secret-name');
            expect(f.output).not.toContain('locked-secret-dir');
            expect(f.output).not.toContain('some paths could not be read');
          }
        } finally {
          fs.chmodSync(lockedSecretFile, 0o644);
          fs.chmodSync(lockedSecretDir, 0o755);
        }
      }
    };

    // Test with default `rg` / `fd`:
    await assertRound8();

    // Test with `grep` / `find` fallback:
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r8');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        await assertRound8();
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });

  it('fails closed on zero-match/newline/LC_ALL=C stderr, honors filePattern in grep fallback, and avoids lone surrogates at 500 chars (Round-9)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round9 Search Vault',
      parentDir: rootsDir,
      folderName: 'round9-search-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();
    await t.context.workspaces.add(rootsDir);

    fs.writeFileSync(
      path.join(vault.path, '.gitignore'),
      "Private-2024-x/\nPrivé-secret/\nQ'uote-secret/\n",
    );
    const privateDir = path.join(vault.path, 'Private-2024-x');
    const nlHidden = path.join(privateDir, 'dnl\nhidden-tail');
    const nlSpoofMissing = path.join(privateDir, 'nl\nrg: ./five.txt');
    const nlSpoofSub = path.join(privateDir, 'nl2\nrg: ./five.txt');
    const lockedSecret = path.join(privateDir, 'locked-secret-name');
    const utf8LockedDir = path.join(vault.path, 'Privé-secret', 'inner');
    const quoteLockedDir = path.join(vault.path, "Q'uote-secret", 'inner');
    fs.mkdirSync(path.dirname(nlSpoofMissing), { recursive: true });
    fs.mkdirSync(nlSpoofSub, { recursive: true });
    fs.mkdirSync(utf8LockedDir, { recursive: true });
    fs.mkdirSync(quoteLockedDir, { recursive: true });
    fs.writeFileSync(nlHidden, 'R9_SECRET\n');
    fs.writeFileSync(nlSpoofMissing, 'R9_SECRET\n');
    fs.writeFileSync(path.join(nlSpoofSub, 'f'), 'R9_SECRET\n');
    fs.writeFileSync(lockedSecret, 'R9_SECRET\n');

    // filePattern + `.pocketagent*` exclusion files:
    fs.writeFileSync(path.join(vault.path, 'five.txt'), 'FP_TEST_R9 five\n');
    fs.writeFileSync(path.join(vault.path, 'other.txt'), 'FP_TEST_R9 other\n');
    fs.writeFileSync(path.join(vault.path, '.pocketagent-hide'), 'FP_TEST_R9 pa\n');

    // Emoji lines with both even and odd prefix offsets so one guarantees straddling UTF-16 index 500:
    fs.writeFileSync(path.join(vault.path, 'emoji-a.txt'), `EMOJI_R9 ${'😀'.repeat(300)}\n`);
    fs.writeFileSync(path.join(vault.path, 'emoji-bb.txt'), `EMOJI_R9 x${'😀'.repeat(300)}\n`);

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round9 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r9-1',
    });

    const hasLoneSurrogate = (s: string): boolean => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const assertRound9 = async (): Promise<void> => {
      // 1. Should Fix #3: `filePattern` filters files accurately while still excluding `.pocketagent*`.
      const fpFive = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'FP_TEST_R9', filePattern: 'five.txt' },
        toolDeps,
      );
      expect(fpFive.isError).toBe(false);
      expect(fpFive.output).toContain('FP_TEST_R9 five');
      expect(fpFive.output).not.toContain('FP_TEST_R9 other');
      expect(fpFive.output).not.toContain('FP_TEST_R9 pa');

      const fpStar = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'FP_TEST_R9', filePattern: '*' },
        toolDeps,
      );
      expect(fpStar.isError).toBe(false);
      expect(fpStar.output).toContain('FP_TEST_R9 five');
      expect(fpStar.output).toContain('FP_TEST_R9 other');
      expect(fpStar.output).not.toContain('FP_TEST_R9 pa');

      // 2. Nit #1: Emoji straddling the 500-char boundary never produces a lone surrogate.
      const emojiRes = await runTool('grep_files', { path: vault.path, pattern: 'EMOJI_R9' }, toolDeps);
      expect(emojiRes.isError).toBe(false);
      expect(emojiRes.output).toContain('[line truncated]');
      expect(hasLoneSurrogate(emojiRes.output)).toBe(false);

      // 3. Should Fix #1 & #2: Zero-match + newline/spoofed + LC_ALL=C escaped gitignored unreadable entries never leak.
      if (process.getuid?.() !== 0) {
        fs.chmodSync(nlHidden, 0o000);
        fs.chmodSync(nlSpoofMissing, 0o000);
        fs.chmodSync(path.join(nlSpoofSub, 'f'), 0o000);
        fs.chmodSync(lockedSecret, 0o000);
        fs.chmodSync(utf8LockedDir, 0o000);
        fs.chmodSync(quoteLockedDir, 0o000);
        const origLcAll = process.env.LC_ALL;
        process.env.LC_ALL = 'C';
        try {
          for (const searchRoot of [vault.path, rootsDir]) {
            for (const filePattern of ['*', '**']) {
              const zeroGrep = await runTool(
                'grep_files',
                { path: searchRoot, pattern: 'ZERO_MATCH_PATTERN_R9', filePattern },
                toolDeps,
              );
              expect(zeroGrep.output).toBe('No matches found.');
              expect(zeroGrep.output).not.toContain('hidden-tail');
              expect(zeroGrep.output).not.toContain('locked-secret-name');
              expect(zeroGrep.output).not.toContain('Private-2024-x');
              expect(zeroGrep.output).not.toContain('five.txt');
            }
            const zeroFind = await runTool(
              'find_files',
              { path: searchRoot, namePattern: '*.never-exists-r9' },
              toolDeps,
            );
            expect(zeroFind.output).toBe('No files found.');

            const starFind = await runTool('find_files', { path: searchRoot, namePattern: '*' }, toolDeps);
            expect(starFind.isError).toBe(false);
            expect(starFind.output).toContain('five.txt');
            expect(starFind.output).not.toContain('Priv');
            expect(starFind.output).not.toContain('303');
            expect(starFind.output).not.toContain('uote-secret');
            expect(starFind.output).not.toContain('Private-2024-x');
            expect(starFind.output).not.toContain('some paths could not be read');
          }
        } finally {
          if (origLcAll === undefined) delete process.env.LC_ALL;
          else process.env.LC_ALL = origLcAll;
          fs.chmodSync(nlHidden, 0o644);
          fs.chmodSync(nlSpoofMissing, 0o644);
          fs.chmodSync(path.join(nlSpoofSub, 'f'), 0o644);
          fs.chmodSync(lockedSecret, 0o644);
          fs.chmodSync(utf8LockedDir, 0o755);
          fs.chmodSync(quoteLockedDir, 0o755);
        }
      }
    };

    // Test with default `rg` / `fd`:
    await assertRound9();

    // Test with `grep` / `find` fallback:
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r9');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        await assertRound9();
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });

  it('matches path globs (**/*.md, dir/**/*.md, dir/*.md), brace expansion ({a,b}.*), and negations consistently across rg/fd and grep/find fallbacks (Round-10)', async () => {
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round10 Glob Vault',
      parentDir: rootsDir,
      folderName: 'round10-glob-vault',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();

    fs.mkdirSync(path.join(vault.path, 'notes', 'daily'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'sub', 'notes'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'other'), { recursive: true });
    const fixtureFiles = [
      'a.md',
      'b.txt',
      'notes/a.md',
      'notes/d.md',
      'notes/daily/d.md',
      'sub/notes/nested.md',
      'other/b.txt',
      'other/d.md',
      '.pocketagent-secret.md',
    ];
    for (const rel of fixtureFiles) {
      fs.writeFileSync(path.join(vault.path, rel), `GLOB_R10_NEEDLE in ${rel}\n`);
    }

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round10 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r10-1',
    });

    const assertRound10 = async (): Promise<void> => {
      // 1. grep_files `**/*.md`
      const gAllMd = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: '**/*.md' },
        toolDeps,
      );
      expect(gAllMd.isError).toBe(false);
      expect(gAllMd.output).toContain('in a.md');
      expect(gAllMd.output).toContain('in notes/d.md');
      expect(gAllMd.output).toContain('in notes/daily/d.md');
      expect(gAllMd.output).not.toContain('in b.txt');
      expect(gAllMd.output).not.toContain('.pocketagent-secret.md');

      // 2. grep_files `notes/**/*.md`
      const gNotesTree = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: 'notes/**/*.md' },
        toolDeps,
      );
      expect(gNotesTree.isError).toBe(false);
      expect(gNotesTree.output).toContain('in notes/a.md');
      expect(gNotesTree.output).toContain('in notes/d.md');
      expect(gNotesTree.output).toContain('in notes/daily/d.md');
      expect(gNotesTree.output).not.toContain('in a.md');
      expect(gNotesTree.output).not.toContain('in sub/notes/nested.md');
      expect(gNotesTree.output).not.toContain('in other/d.md');

      // 3. grep_files `notes/*.md` (direct children only)
      const gNotesDirect = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: 'notes/*.md' },
        toolDeps,
      );
      expect(gNotesDirect.isError).toBe(false);
      expect(gNotesDirect.output).toContain('in notes/d.md');
      expect(gNotesDirect.output).not.toContain('in notes/daily/d.md');
      expect(gNotesDirect.output).not.toContain('in sub/notes/nested.md');

      // 4. grep_files `{a,b}.*` (brace expansion)
      const gBraces = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: '{a,b}.*' },
        toolDeps,
      );
      expect(gBraces.isError).toBe(false);
      expect(gBraces.output).toContain('in a.md');
      expect(gBraces.output).toContain('in b.txt');
      expect(gBraces.output).toContain('in notes/a.md');
      expect(gBraces.output).toContain('in other/b.txt');
      expect(gBraces.output).not.toContain('in notes/d.md');

      // 5. grep_files `!*.txt` (negated glob)
      const gNeg = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: '!*.txt' },
        toolDeps,
      );
      expect(gNeg.isError).toBe(false);
      expect(gNeg.output).toContain('in a.md');
      expect(gNeg.output).toContain('in notes/daily/d.md');
      expect(gNeg.output).not.toContain('in b.txt');
      expect(gNeg.output).not.toContain('in other/b.txt');

      // 6. Malformed globs fail clearly rather than returning a silent zero
      const badGrepGlob1 = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: '[' },
        toolDeps,
      );
      expect(badGrepGlob1.output).toMatch(/failed:/);
      const badGrepGlob2 = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'GLOB_R10_NEEDLE', filePattern: '{a' },
        toolDeps,
      );
      expect(badGrepGlob2.output).toMatch(/failed:/);

      // 7. find_files with `**/*.md`, `notes/**/*.md`, `notes/*.md`, `{a,b}.*`, and invalid glob `[`
      const fAllMd = await runTool('find_files', { path: vault.path, namePattern: '**/*.md' }, toolDeps);
      expect(fAllMd.isError).toBe(false);
      expect(fAllMd.output).toContain(path.join(vault.path, 'a.md'));
      expect(fAllMd.output).toContain(path.join(vault.path, 'notes', 'daily', 'd.md'));
      expect(fAllMd.output).not.toContain(path.join(vault.path, 'b.txt'));
      expect(fAllMd.output).not.toContain('.pocketagent-secret.md');

      const fNotesTree = await runTool('find_files', { path: vault.path, namePattern: 'notes/**/*.md' }, toolDeps);
      expect(fNotesTree.isError).toBe(false);
      expect(fNotesTree.output).toContain(path.join(vault.path, 'notes', 'd.md'));
      expect(fNotesTree.output).toContain(path.join(vault.path, 'notes', 'daily', 'd.md'));
      expect(fNotesTree.output).not.toContain(path.join(vault.path, 'a.md'));
      expect(fNotesTree.output).not.toContain(path.join(vault.path, 'sub', 'notes', 'nested.md'));

      const fNotesDirect = await runTool('find_files', { path: vault.path, namePattern: 'notes/*.md' }, toolDeps);
      expect(fNotesDirect.isError).toBe(false);
      expect(fNotesDirect.output).toContain(path.join(vault.path, 'notes', 'd.md'));
      expect(fNotesDirect.output).not.toContain(path.join(vault.path, 'notes', 'daily', 'd.md'));
      expect(fNotesDirect.output).not.toContain(path.join(vault.path, 'sub', 'notes', 'nested.md'));

      const fBraces = await runTool('find_files', { path: vault.path, namePattern: '{a,b}.*' }, toolDeps);
      expect(fBraces.isError).toBe(false);
      expect(fBraces.output).toContain(path.join(vault.path, 'a.md'));
      expect(fBraces.output).toContain(path.join(vault.path, 'b.txt'));
      expect(fBraces.output).toContain(path.join(vault.path, 'notes', 'a.md'));
      expect(fBraces.output).not.toContain(path.join(vault.path, 'notes', 'd.md'));

      const badFindGlob = await runTool('find_files', { path: vault.path, namePattern: '[' }, toolDeps);
      expect(badFindGlob.output).toMatch(/failed:/);
    };

    // Test with default engine (`rg` / `fd` when installed, otherwise `grep` / `find`):
    await assertRound10();
    // Nit #2: regex error on `./(` preserves indented pattern context line under `rg`
    // while redacting tool-prefixed `./` path lines. On hosts without `rg`, exercise
    // the exact `sanitizeFailureStderr` path with a stub `rg` binary.
    if (hasExecutableOnPath(['rg'])) {
      const rgPatErr = await runTool('grep_files', { path: vault.path, pattern: './(' }, toolDeps);
      expect(rgPatErr.output).toContain('./(');
    } else if (process.platform !== 'win32') {
      const binFakeRg = path.join(fixtureDir, 'bin-fake-rg-r10');
      fs.mkdirSync(binFakeRg, { recursive: true });
      fs.writeFileSync(
        path.join(binFakeRg, 'rg'),
        "#!/bin/sh\nprintf 'rg: regex parse error:\\n    (?:./()\\n    ^\\nerror: unclosed group\\nrg: ./Private/leak.md: unexpected error\\n' >&2\nexit 2\n",
        { mode: 0o755 },
      );
      const origPath = process.env.PATH;
      process.env.PATH = binFakeRg;
      resetExecutableCacheForTests();
      try {
        const rgPatErr = await runTool('grep_files', { path: vault.path, pattern: './(' }, toolDeps);
        expect(rgPatErr.output).toContain('ripgrep failed:');
        expect(rgPatErr.output).toContain('./(');
        expect(rgPatErr.output).not.toContain('Private/leak.md');
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }

    // Test with `grep` / `find` fallback (Docker production path!):
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r10');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        await assertRound10();
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });

  it('matches dotfiles/dotdirs, streams large 2,000+ note vaults in find_files without false zero, and guards against pathological globs (Round-11)', async () => {
    // Vault named `notes` to also exercise the `fd --full-path` parent-name repro!
    const createRes = await post('/api/notes/vaults', {
      mode: 'new',
      name: 'Round11 Large Vault',
      parentDir: rootsDir,
      folderName: 'notes',
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();
    await t.context.workspaces.add(rootsDir);

    // 1. Dotfiles & dot-directories (`.github/workflows/ci.yml`, `.hidden.md`, `notes/.draft.md`, `.github/z.md`)
    //    plus protected `.obsidian/app.json`, `./a.md` vs `sub/a.md` anchoring, and Unicode `é.md`.
    fs.mkdirSync(path.join(vault.path, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(vault.path, '.github', 'workflows', 'ci.yml'), 'R11_DOT ci.yml\n');
    fs.writeFileSync(path.join(vault.path, '.github', 'z.md'), 'R11_DOT github/z.md\n');
    fs.writeFileSync(path.join(vault.path, '.hidden.md'), 'R11_DOT hidden.md\n');
    fs.writeFileSync(path.join(vault.path, '.obsidian', 'app.json'), '{"R11_DOT":"SECRET_OBSIDIAN"}\n');
    fs.writeFileSync(path.join(vault.path, 'notes', '.draft.md'), 'R11_DOT notes/.draft.md\n');
    fs.writeFileSync(path.join(vault.path, 'notes', 'inner.md'), 'R11_DOT notes/inner.md\n');
    fs.writeFileSync(path.join(vault.path, 'a.md'), 'R11_ANCHOR root a.md\n');
    fs.writeFileSync(path.join(vault.path, 'sub', 'a.md'), 'R11_ANCHOR sub a.md\n');
    fs.writeFileSync(path.join(vault.path, 'é.md'), 'R11_UNICODE e-acute\n');
    fs.writeFileSync(path.join(vault.path, `${'a'.repeat(120)}.md`), 'R11_BACKTRACK\n');

    // 2. Realistic 2,030-note vault: 2,000 Archive notes (>40 KB raw paths!) + 30 Daily notes.
    fs.mkdirSync(path.join(vault.path, 'Archive'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'Daily'), { recursive: true });
    for (let i = 0; i < 2_000; i++) {
      fs.writeFileSync(path.join(vault.path, 'Archive', `archive-note-${String(i).padStart(4, '0')}.md`), 'archive\n');
    }
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(vault.path, 'Daily', `2026-01-${String(i + 1).padStart(2, '0')}.md`), 'daily\n');
    }

    const plannerWs = t.context.plannerWorkspaces.getDefault()!;
    const chat = t.context.plannerChats.create({
      workspaceId: plannerWs.id,
      title: 'Round11 Chat',
      docWorkspaceId: vault.id,
    });
    const toolDeps = depsForVault(t, vault, {
      workspaceId: plannerWs.id,
      plannerChatId: chat.id,
      plannerTurnId: 'turn-r11-1',
    });

    const assertRound11 = async (): Promise<void> => {
      // Should Fix #1: Dot-paths matched across every engine while metadata stays hidden!
      const findYml = await runTool('find_files', { path: vault.path, namePattern: '**/*.yml' }, toolDeps);
      expect(findYml.isError).toBe(false);
      expect(findYml.output).toContain(path.join(vault.path, '.github', 'workflows', 'ci.yml'));

      for (const fp of ['*.md', '*', '**']) {
        const gDot = await runTool(
          'grep_files',
          { path: vault.path, pattern: 'R11_DOT', filePattern: fp },
          toolDeps,
        );
        expect(gDot.isError).toBe(false);
        expect(gDot.output).toContain('R11_DOT hidden.md');
        expect(gDot.output).toContain('R11_DOT notes/.draft.md');
        expect(gDot.output).toContain('R11_DOT github/z.md');
        expect(gDot.output).not.toContain('SECRET_OBSIDIAN');
        expect(gDot.output).not.toContain('.obsidian');
      }

      const gNegMd = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'R11_DOT', filePattern: '!*.md' },
        toolDeps,
      );
      expect(gNegMd.isError).toBe(false);
      expect(gNegMd.output).toContain('R11_DOT ci.yml');
      expect(gNegMd.output).not.toContain('R11_DOT hidden.md');
      expect(gNegMd.output).not.toContain('R11_DOT notes/.draft.md');
      expect(gNegMd.output).not.toContain('SECRET_OBSIDIAN');

      const fMetaBlocked = await runTool(
        'find_files',
        { path: vault.path, namePattern: '{.git,.obsidian}/**' },
        toolDeps,
      );
      expect(fMetaBlocked.output).toBe('No files found.');

      // Should Fix #2: Large 2,030-note vault + vault folder named `notes` never returns false "No files found."
      for (const np of ['Daily/*.md', '**/Daily/*.md']) {
        const fDaily = await runTool('find_files', { path: vault.path, namePattern: np }, toolDeps);
        expect(fDaily.isError).toBe(false);
        expect(fDaily.output).toContain(path.join(vault.path, 'Daily', '2026-01-01.md'));
        expect(fDaily.output).toContain(path.join(vault.path, 'Daily', '2026-01-30.md'));
      }

      const fParentDaily = await runTool('find_files', { path: rootsDir, namePattern: 'notes/Daily/*.md' }, toolDeps);
      expect(fParentDaily.isError).toBe(false);
      expect(fParentDaily.output).toContain(path.join(vault.path, 'Daily', '2026-01-01.md'));
      expect(fParentDaily.output).toContain(path.join(vault.path, 'Daily', '2026-01-30.md'));

      const fNotesInsideNotesRoot = await runTool(
        'find_files',
        { path: vault.path, namePattern: 'notes/*.md' },
        toolDeps,
      );
      expect(fNotesInsideNotesRoot.isError).toBe(false);
      expect(fNotesInsideNotesRoot.output).toContain(path.join(vault.path, 'notes', 'inner.md'));
      expect(fNotesInsideNotesRoot.output).not.toContain(path.join(vault.path, 'a.md'));

      const fBraceSingle = await runTool('find_files', { path: vault.path, namePattern: '*.{md}' }, toolDeps);
      expect(fBraceSingle.isError).toBe(false);
      expect(fBraceSingle.output).not.toBe('No files found.');
      expect(fBraceSingle.output).toContain('more files');

      // Should Fix #3: Pathological globs fail fast with clear error or finish in linear time!
      const t0 = Date.now();
      const rangeBomb = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'R11_DOT', filePattern: '{1..100000}.md' },
        toolDeps,
      );
      expect(rangeBomb.output).toMatch(/failed:/);
      const braceBomb = await runTool(
        'find_files',
        { path: vault.path, namePattern: `${'{a,b}'.repeat(17)}.md` },
        toolDeps,
      );
      expect(braceBomb.output).toMatch(/failed:/);
      const longBomb = await runTool(
        'find_files',
        { path: vault.path, namePattern: `${'a'.repeat(600)}.md` },
        toolDeps,
      );
      expect(longBomb.output).toMatch(/failed:/);
      const backtrackPattern = `${'*a'.repeat(15)}b`;
      const backtrackFindRes = await runTool(
        'find_files',
        { path: vault.path, namePattern: backtrackPattern },
        toolDeps,
      );
      expect(backtrackFindRes.output).toBe('No files found.');
      const backtrackGrepRes = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'R11_BACKTRACK', filePattern: backtrackPattern },
        toolDeps,
      );
      expect(backtrackGrepRes.output).toBe('No matches found.');
      expect(Date.now() - t0).toBeLessThan(3_000);

      // Nits: `!` refused in `find_files`, `./a.md` anchored to root on all four engines!
      const negFind = await runTool('find_files', { path: vault.path, namePattern: '!*.md' }, toolDeps);
      expect(negFind.output).toContain('not supported');

      const anchoredFind = await runTool('find_files', { path: vault.path, namePattern: './a.md' }, toolDeps);
      expect(anchoredFind.output).toContain(path.join(vault.path, 'a.md'));
      expect(anchoredFind.output).not.toContain(path.join(vault.path, 'sub', 'a.md'));

      const anchoredGrep = await runTool(
        'grep_files',
        { path: vault.path, pattern: 'R11_ANCHOR', filePattern: './a.md' },
        toolDeps,
      );
      expect(anchoredGrep.output).toContain('R11_ANCHOR root a.md');
      expect(anchoredGrep.output).not.toContain('R11_ANCHOR sub a.md');

      const unicodeLiteral = await runTool('find_files', { path: vault.path, namePattern: 'é.md' }, toolDeps);
      expect(unicodeLiteral.output).toContain(path.join(vault.path, 'é.md'));
    };

    // Test with `rg` / `fd`:
    await assertRound11();

    // Test with `grep` / `find` fallback (Docker production path!):
    const binNoRgFd = path.join(fixtureDir, 'bin-no-rg-fd-r11');
    fs.mkdirSync(binNoRgFd, { recursive: true });
    const grepBin = ['/usr/bin/grep', '/bin/grep'].find((p) => fs.existsSync(p));
    const findBin = ['/usr/bin/find', '/bin/find'].find((p) => fs.existsSync(p));
    if (grepBin && findBin) {
      fs.symlinkSync(grepBin, path.join(binNoRgFd, 'grep'));
      fs.symlinkSync(findBin, path.join(binNoRgFd, 'find'));
      const origPath = process.env.PATH;
      process.env.PATH = binNoRgFd;
      resetExecutableCacheForTests();
      try {
        await assertRound11();
      } finally {
        process.env.PATH = origPath;
        resetExecutableCacheForTests();
      }
    }
  });
});
