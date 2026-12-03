import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from '@modelcontextprotocol/client';
import {
  MCP_MODERN_PROTOCOL_VERSIONS,
  NOTES_MCP_TOOL_NAMES,
  parseRepeatRule,
  parseTaskQuery,
  parseTasksFromMarkdown,
  type McpScope,
  type NoteDocumentResponse,
  type NoteTasksQueryResponse,
  type NoteVaultInfo,
  type ToggleNoteTaskResponse,
  type UpdateNoteTaskResponse,
} from '@pocketagent/protocol';
import { MCP_TOOLS } from '../src/mcp-server/tools.js';
import { PARALLEL_SAFE_TOOLS, findPlannerTool, type PlannerToolDeps } from '../src/planner/tools.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-203 (Notes v2 Foundation): Derived SQLite task index (`note_tasks`),
 * Dataview + emoji task parsing, Tasks query language & unsupported-line
 * reporting, single-line splice toggle/update with Dataview writes &
 * recurrence, and read-only `query_tasks` on Pocket Agent and `/mcp`.
 */

type Era = 'legacy' | 'modern';
const ERAS: readonly Era[] = ['legacy', 'modern'];

interface AnyMcpClient {
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<{ isError?: boolean; content: unknown }>;
  listTools(): Promise<{ tools: { name: string }[] }>;
  close(): Promise<void>;
}

function depsForVault(t: TestApp, vault: NoteVaultInfo): PlannerToolDeps {
  return {
    workspaces: t.context.workspaces,
    plannerWorkspaces: t.context.plannerWorkspaces,
    docWorkspaces: t.context.docWorkspaces,
    notesLinks: t.context.notesLinks,
    notesTasks: t.context.notesTasks,
    sessions: t.context.sessions,
    worktrees: t.context.worktrees,
    historyDeps: { sessions: t.context.sessions, conversations: t.context.conversations },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    workspaceId: t.context.plannerWorkspaces.getDefault()?.id ?? null,
    workspacePath: t.context.plannerWorkspaces.getDefault()?.path ?? t.tempDir,
    commandTimeoutSeconds: 30,
    webSearch: { enabled: false },
    urlFetch: { enabled: false },
    agents: t.context.agents,
    subagents: {
      spawn: async () => ({ status: 'error', message: 'unavailable' }),
      list: async () => [],
      getStatus: async () => ({ found: false }),
      cancel: async () => ({ ok: false, message: 'unavailable' }),
    },
    spawnDepth: 0,
    telegram: { enabled: false },
    db: t.context.db,
    config: t.context.config,
    customClaudeProviders: t.context.customClaudeProviders,
    telegramBots: t.context.telegramBots,
    webhooks: t.context.webhooks,
    cron: t.context.cron,
    docWorkspaceId: vault.id,
    docWorkspacePath: vault.path,
  };
}

async function mintMcpToken(t: TestApp, scopes: McpScope[], label = 'tasks-test'): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/mcp/tokens',
    headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
    payload: JSON.stringify({ label, scopes }),
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { token: string }).token;
}

async function connectMcp(
  url: string,
  headers: Record<string, string>,
  era: Era,
  openClients: AnyMcpClient[],
): Promise<AnyMcpClient> {
  if (era === 'legacy') {
    const client = new Client({ name: 'tasks-test-legacy', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
    await client.connect(transport);
    const wrapped: AnyMcpClient = {
      callTool: (p) => client.callTool(p) as Promise<{ isError?: boolean; content: unknown }>,
      listTools: () => client.listTools(),
      close: () => client.close(),
    };
    openClients.push(wrapped);
    return wrapped;
  }
  const client = new ModernClient(
    { name: 'tasks-test-modern', version: '2.0.0' },
    { versionNegotiation: { mode: { pin: MCP_MODERN_PROTOCOL_VERSIONS[0]! } } },
  );
  const transport = new ModernTransport(new URL(url), { requestInit: { headers } });
  await client.connect(transport);
  const wrapped: AnyMcpClient = {
    callTool: (p) => client.callTool(p) as Promise<{ isError?: boolean; content: unknown }>,
    listTools: () => client.listTools(),
    close: () => client.close(),
  };
  openClients.push(wrapped);
  return wrapped;
}

describe('Notes Task Index, Query Language, Single-Line Splicing & Tools (PA-203)', () => {
  let t: TestApp;
  let rootsDir: string;
  const openClients: AnyMcpClient[] = [];

  beforeEach(async () => {
    rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-tasks-root-')));
    t = await createTestApp({ workspaceRoots: [rootsDir] });
  });

  afterEach(async () => {
    for (const c of openClients.splice(0)) {
      await c.close().catch(() => undefined);
    }
    await t.cleanup();
    fs.rmSync(rootsDir, { recursive: true, force: true });
  });

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const post = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: { ...authHeaders(t.cookie), 'content-type': 'application/json' },
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });

  async function createVault(name = 'Tasks Vault', folderName = 'tasks-vault'): Promise<NoteVaultInfo> {
    const res = await post('/api/notes/vaults', {
      mode: 'new',
      name,
      parentDir: rootsDir,
      folderName,
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('parses both Dataview (square & round brackets) and emoji task formats while skipping frontmatter and fenced code', () => {
    const md = [
      '---',
      'title: Sprint',
      'notes: "- [ ] Not a task in frontmatter [due:: 2026-12-01]"',
      '---',
      '# Sprint Tasks',
      '',
      '- [ ] Ship API #work/backend [due:: 2026-12-05] (scheduled:: 2026-12-04) [start:: 2026-12-02] (created:: 2026-12-01) [priority:: high] (repeat:: every 2 weeks) ^task-dv',
      '- [/] Review PR #work ⏫ 🛫 2026-12-03 ⏳ 2026-12-04 📅 2026-12-06 🔁 every 3 days ^task-emoji',
      '- [x] Close incident ✅ 2026-12-02 🔺',
      '- [-] Drop legacy endpoint ❌ 2026-12-01 🔽',
      '- [?] Investigate flaky test [priority:: lowest]',
      '```markdown',
      '- [ ] Code block task should be ignored 📅 2026-12-05',
      '```',
      '~~~',
      '- [ ] Tilde fence task should also be ignored [due:: 2026-12-05]',
      '~~~',
      '- [ ] Keep inline code `[due:: 2099-01-01]` intact #ops',
    ].join('\n');

    const tasks = parseTasksFromMarkdown(md);
    expect(tasks).toHaveLength(6);

    // 1. Dataview square + round brackets
    expect(tasks[0]).toMatchObject({
      line: 7,
      statusChar: ' ',
      status: 'todo',
      text: 'Ship API #work/backend',
      due: '2026-12-05',
      scheduled: '2026-12-04',
      start: '2026-12-02',
      created: '2026-12-01',
      priority: 'high',
      repeat: 'every 2 weeks',
      tags: ['work/backend'],
      blockId: 'task-dv',
    });

    // 2. Emoji format
    expect(tasks[1]).toMatchObject({
      line: 8,
      statusChar: '/',
      status: 'in_progress',
      text: 'Review PR #work',
      due: '2026-12-06',
      scheduled: '2026-12-04',
      start: '2026-12-03',
      priority: 'high',
      repeat: 'every 3 days',
      tags: ['work'],
      blockId: 'task-emoji',
    });

    // 3. Done
    expect(tasks[2]).toMatchObject({
      line: 9,
      statusChar: 'x',
      status: 'done',
      completion: '2026-12-02',
      priority: 'highest',
    });

    // 4. Cancelled
    expect(tasks[3]).toMatchObject({
      line: 10,
      statusChar: '-',
      status: 'cancelled',
      cancelled: '2026-12-01',
      priority: 'low',
    });

    // 5. Custom status char kept verbatim
    expect(tasks[4]).toMatchObject({
      line: 11,
      statusChar: '?',
      status: 'other',
      priority: 'lowest',
    });

    // 6. Inline code inside task body is not parsed as metadata
    expect(tasks[5]).toMatchObject({
      line: 18,
      due: null,
      tags: ['ops'],
    });
    expect(tasks[5]!.text).toContain('`[due:: 2099-01-01]`');
  });

  it('indexes tasks in SQLite with SHA cache no-op on unchanged files and clears rows on vault delete', async () => {
    const vault = await createVault('Indexed Vault', 'indexed-vault');
    const contentA = [
      '# Work',
      '- [ ] Dataview task [due:: 2026-12-05] [priority:: high] #work/api',
      '- [ ] Emoji task 📅 2026-12-06 🔼 #personal',
    ].join('\n');

    fs.writeFileSync(path.join(vault.path, 'Work.md'), contentA, 'utf8');
    fs.writeFileSync(path.join(vault.path, 'Copy.md'), contentA, 'utf8');

    t.context.notesTasks.resetStats();
    t.context.notesTasks.ensureVaultIndexed(vault.id, { forceDiskWalk: true });
    // Identical content in Copy.md hits content-addressed parse cache!
    expect(t.context.notesTasks.stats.filesParsed).toBe(1);
    expect(t.context.notesTasks.stats.cacheHits).toBe(1);
    expect(t.context.notesTasks.stats.dbWrites).toBe(2);

    // Second pass on unchanged files performs ZERO parses and ZERO DB writes!
    t.context.notesTasks.resetStats();
    t.context.notesTasks.ensureVaultIndexed(vault.id, { forceDiskWalk: true });
    expect(t.context.notesTasks.stats.filesParsed).toBe(0);
    expect(t.context.notesTasks.stats.dbWrites).toBe(0);
    expect(t.context.notesTasks.stats.skippedUnchanged).toBe(2);

    const rowCountBefore = (
      t.context.db.prepare('SELECT COUNT(*) AS c FROM note_tasks WHERE workspace_id = ?').get(vault.id) as {
        c: number;
      }
    ).c;
    expect(rowCountBefore).toBe(4);
    expect(t.context.notesTasks.hasVaultCache(vault.id)).toBe(true);

    // Deleting the vault clears SQLite rows (CASCADE) and in-memory cache
    const delRes = await t.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}`,
      headers: authHeaders(t.cookie),
    });
    expect(delRes.statusCode).toBe(204);
    expect(t.context.notesTasks.hasVaultCache(vault.id)).toBe(false);
    const rowCountAfter = (
      t.context.db.prepare('SELECT COUNT(*) AS c FROM note_tasks WHERE workspace_id = ?').get(vault.id) as {
        c: number;
      }
    ).c;
    expect(rowCountAfter).toBe(0);
  });

  it('supports every Tasks query clause and explicitly reports unsupported lines', async () => {
    const vault = await createVault('Query Vault', 'query-vault');
    fs.mkdirSync(path.join(vault.path, 'Projects'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, 'Projects', 'Alpha.md'),
      [
        '- [ ] Overdue task [due:: 2026-12-01] [priority:: highest] #work/alpha',
        '- [ ] Today task 📅 2026-12-03 ⏫ #work',
        '- [ ] Tomorrow task [due:: 2026-12-04] [scheduled:: 2026-12-03] [start:: 2026-12-02] [priority:: medium] #work/beta',
        '- [ ] Next week task [due:: 2026-12-09] [priority:: low] #home',
        '- [ ] Undated task #work',
        '- [x] Completed task [due:: 2026-12-02] [completion:: 2026-12-02] #work',
        '- [-] Cancelled task [due:: 2026-12-03] [cancelled:: 2026-12-03]',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Inbox.md'),
      '- [ ] Yesterday inbox task 📅 2026-12-02 🔽 #inbox\n',
      'utf8',
    );

    const today = '2026-12-03'; // Thursday; next ISO week is 2026-12-07 .. 2026-12-13

    // 1. `not done` + `has due date` + `sort by due`
    const openDated = t.context.notesTasks.queryTasks(
      vault.id,
      'not done\nhas due date\nsort by due',
      { today },
    );
    expect(openDated.unsupportedLines).toEqual([]);
    expect(openDated.tasks.map((x) => x.text)).toEqual([
      'Overdue task #work/alpha',
      'Yesterday inbox task #inbox',
      'Today task #work',
      'Tomorrow task #work/beta',
      'Next week task #home',
    ]);

    // 2. `done`
    const doneRes = t.context.notesTasks.queryTasks(vault.id, 'done', { today });
    expect(doneRes.tasks.map((x) => x.text)).toEqual(['Completed task #work']);

    // 3. Relative dates: today, tomorrow, yesterday, next week, before/after/on
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\ndue on today', { today }).tasks.map((x) => x.text),
    ).toEqual(['Today task #work']);
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\ndue on tomorrow', { today }).tasks.map((x) => x.text),
    ).toEqual(['Tomorrow task #work/beta']);
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\ndue on yesterday', { today }).tasks.map((x) => x.text),
    ).toEqual(['Yesterday inbox task #inbox']);
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\ndue on next week', { today }).tasks.map((x) => x.text),
    ).toEqual(['Next week task #home']);
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\ndue before 2026-12-03', { today }).tasks.map((x) => x.due),
    ).toEqual(['2026-12-02', '2026-12-01']);
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\nscheduled on today\nstart after 2026-12-01', { today })
        .tasks.map((x) => x.text),
    ).toEqual(['Tomorrow task #work/beta']);

    // 4. `no due date`
    expect(
      t.context.notesTasks.queryTasks(vault.id, 'not done\nno due date', { today }).tasks.map((x) => x.text),
    ).toEqual(['Undated task #work']);

    // 5. `path includes`, `tag includes` (nested!), `priority is`, `sort by priority`, `limit`, `group by`
    const workTagged = t.context.notesTasks.queryTasks(
      vault.id,
      'not done\npath includes Projects\ntag includes #work\nsort by priority\nlimit 2',
      { today },
    );
    expect(workTagged.total).toBe(4);
    expect(workTagged.truncated).toBe(true);
    expect(workTagged.tasks.map((x) => x.priority)).toEqual(['highest', 'high']);

    const prioRes = t.context.notesTasks.queryTasks(vault.id, 'priority is low', { today });
    expect(prioRes.tasks.map((x) => x.text)).toEqual([
      'Yesterday inbox task #inbox',
      'Next week task #home',
    ]);

    const groupedByPath = t.context.notesTasks.queryTasks(vault.id, 'not done\ngroup by path', { today });
    expect(groupedByPath.groupBy).toBe('path');
    expect(groupedByPath.groups?.map((g) => g.key)).toEqual(['Inbox.md', 'Projects/Alpha.md']);

    const groupedByDue = t.context.notesTasks.queryTasks(vault.id, 'not done\ngroup by due', { today });
    expect(groupedByDue.groupBy).toBe('due');
    expect(groupedByDue.groups?.at(-1)?.label).toBe('No due date');

    // 6. Unsupported lines reported cleanly (not silently ignored!) while valid lines still execute
    const mixedRes = await get(
      `/api/notes/vaults/${vault.id}/tasks?query=${encodeURIComponent(
        'not done\nhide backlink\ndue on 2026-02-30\nsort by path',
      )}`,
    );
    expect(mixedRes.statusCode).toBe(200);
    const mixed = mixedRes.json<NoteTasksQueryResponse>();
    expect(mixed.tasks.length).toBeGreaterThan(0);
    expect(mixed.unsupportedLines).toEqual([
      { line: 2, text: 'hide backlink', reason: 'Unsupported task query clause.' },
      { line: 3, text: 'due on 2026-02-30', reason: 'Invalid calendar date "2026-02-30".' },
    ]);

    // Protocol parseTaskQuery agrees identically
    expect(parseTaskQuery('not done\nhide backlink').unsupportedLines).toHaveLength(1);
  });

  it('toggles a task changing ONLY that line (Dataview completion::), handles recurrence & unparseable repeat, and updates cleanly (PA-203 AC)', async () => {
    const vault = await createVault('Splice Vault', 'splice-vault');
    const noteContent = [
      '# Daily Plan',
      '',
      '- [ ] Plain emoji task 📅 2026-12-05 ⏫ ^blk1',
      '- [ ] Weekly standup [due:: 2026-12-05] [repeat:: every 2 weeks] #team ^blk-rep',
      '- [ ] Odd schedule [due:: 2026-12-05] [repeat:: every blue moon]',
      '- [ ] Untouched footer task [due:: 2026-12-10]',
      '',
    ].join('\r\n'); // Deliberately test CRLF preservation!

    const createRes = await post(`/api/notes/vaults/${vault.id}/note`, {
      path: 'Plan.md',
      content: noteContent,
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<NoteDocumentResponse>();

    // 1. Toggle line 3 (emoji task) -> ONLY line 3 changes, adds Dataview `[completion:: YYYY-MM-DD]` before `^blk1`!
    const toggle1 = await t.context.notesTasks.toggleTask(
      vault.id,
      { path: 'Plan.md', line: 3, baseVersion: created.version },
      { today: '2026-12-03' },
    );
    expect(toggle1.ok).toBe(true);
    expect(toggle1.statusChar).toBe('x');
    expect(toggle1.recurrenceCreated).toBe(false);
    expect(toggle1.warning).toBeNull();
    expect(toggle1.task.completion).toBe('2026-12-03');

    const diskAfter1 = fs.readFileSync(path.join(vault.path, 'Plan.md'), 'utf8');
    const beforeLines = noteContent.split('\r\n');
    const after1Lines = diskAfter1.split('\r\n');
    expect(after1Lines).toHaveLength(beforeLines.length);
    for (let i = 0; i < beforeLines.length; i++) {
      if (i === 2) {
        expect(after1Lines[i]).toBe('- [x] Plain emoji task 📅 2026-12-05 ⏫ [completion:: 2026-12-03] ^blk1');
      } else {
        expect(after1Lines[i]).toBe(beforeLines[i]);
      }
    }

    // Stale baseVersion on toggle returns 409
    const staleToggle = await post(`/api/notes/vaults/${vault.id}/tasks/toggle`, {
      path: 'Plan.md',
      line: 3,
      baseVersion: created.version, // stale!
    });
    expect(staleToggle.statusCode).toBe(409);

    // 2. Complete recurring task (line 4: every 2 weeks) -> inserts next occurrence ABOVE completed one!
    const toggle2 = await t.context.notesTasks.toggleTask(
      vault.id,
      { path: 'Plan.md', line: 4, baseVersion: toggle1.version },
      { today: '2026-12-03' },
    );
    expect(toggle2.recurrenceCreated).toBe(true);
    expect(toggle2.warning).toBeNull();
    expect(toggle2.line).toBe(5); // completed line shifted down by 1
    expect(toggle2.nextTask).toMatchObject({
      line: 4,
      statusChar: ' ',
      due: '2026-12-19', // 2026-12-05 + 14 days
      repeat: 'every 2 weeks',
      tags: ['team'],
      blockId: null, // block id not duplicated
    });
    const after2Lines = fs.readFileSync(path.join(vault.path, 'Plan.md'), 'utf8').split('\r\n');
    expect(after2Lines[3]).toBe('- [ ] Weekly standup #team [repeat:: every 2 weeks] [due:: 2026-12-19]');
    expect(after2Lines[4]).toBe(
      '- [x] Weekly standup [due:: 2026-12-05] [repeat:: every 2 weeks] #team [completion:: 2026-12-03] ^blk-rep',
    );
    // All other lines untouched
    expect(after2Lines[0]).toBe(beforeLines[0]);
    expect(after2Lines[6]).toBe(beforeLines[5]);

    // 3. Complete unparseable repeat task (now line 6) -> completes WITHOUT inserting next occurrence and reports warning!
    const toggle3 = await t.context.notesTasks.toggleTask(
      vault.id,
      { path: 'Plan.md', line: 6, baseVersion: toggle2.version },
      { today: '2026-12-03' },
    );
    expect(toggle3.statusChar).toBe('x');
    expect(toggle3.recurrenceCreated).toBe(false);
    expect(toggle3.nextTask).toBeNull();
    expect(toggle3.warning).toContain('every blue moon');
    expect(fs.readFileSync(path.join(vault.path, 'Plan.md'), 'utf8').split('\r\n')).toHaveLength(
      after2Lines.length,
    );

    // 4. POST /tasks/update splices only line 3, writing Dataview inline fields (converting emoji due to Dataview)
    const updateRes = await post(`/api/notes/vaults/${vault.id}/tasks/update`, {
      path: 'Plan.md',
      line: 3,
      baseVersion: toggle3.version,
      patch: {
        statusChar: ' ',
        due: '2026-12-12',
        completion: null,
        priority: 'medium',
      },
    });
    expect(updateRes.statusCode).toBe(200);
    const updated = updateRes.json<UpdateNoteTaskResponse>();
    expect(updated.task.due).toBe('2026-12-12');
    expect(updated.task.priority).toBe('medium');
    expect(updated.task.completion).toBeNull();
    const afterUpdateLines = fs.readFileSync(path.join(vault.path, 'Plan.md'), 'utf8').split('\r\n');
    expect(afterUpdateLines[2]).toContain('[due:: 2026-12-12]');
    expect(afterUpdateLines[2]).toContain('[priority:: medium]');
    expect(afterUpdateLines[2]).not.toContain('📅');
    expect(afterUpdateLines[2]).toContain('^blk1');

    // Verify repeat parser covers day/week/month/year
    expect(parseRepeatRule('every day')).toEqual({ count: 1, unit: 'day', whenDone: false });
    expect(parseRepeatRule('every 3 days')).toEqual({ count: 3, unit: 'day', whenDone: false });
    expect(parseRepeatRule('every 1 month when done')).toEqual({ count: 1, unit: 'month', whenDone: true });
    expect(parseRepeatRule('every 2 years')).toEqual({ count: 2, unit: 'year', whenDone: false });
    expect(parseRepeatRule('every 0 days')).toBeNull();
    expect(parseRepeatRule('every weekday')).toBeNull();

    // Verify HTTP POST /tasks/toggle route directly
    const httpToggle = await post(`/api/notes/vaults/${vault.id}/tasks/toggle`, {
      path: 'Plan.md',
      line: 7,
      baseVersion: updated.version,
    });
    expect(httpToggle.statusCode).toBe(200);
    expect(httpToggle.json<ToggleNoteTaskResponse>().statusChar).toBe('x');
  });

  it('exposes read-only query_tasks to Pocket Agent (PARALLEL_SAFE_TOOLS, nonce-fenced) and /mcp (scope read, NOTES_MCP_TOOL_NAMES, no write tool)', async () => {
    const vault = await createVault('Tools Vault', 'tools-vault');
    fs.writeFileSync(
      path.join(vault.path, 'Roadmap.md'),
      '- [ ] Launch Notes v2 [due:: 2026-12-10] [priority:: high] #launch\n- [x] Done item [completion:: 2026-12-01]\n',
      'utf8',
    );

    // 1. Pocket Agent tool invariants
    const plannerTool = findPlannerTool('query_tasks');
    expect(plannerTool).toBeDefined();
    expect(plannerTool?.readOnly).toBe(true);
    expect(PARALLEL_SAFE_TOOLS.has('query_tasks')).toBe(true);
    // No write task tool exists on Pocket Agent or /mcp
    expect(findPlannerTool('toggle_task')).toBeUndefined();
    expect(findPlannerTool('update_task')).toBeUndefined();
    expect(MCP_TOOLS.some((tool) => /toggle_task|update_task|write_task/i.test(tool.name))).toBe(false);

    const plannerRes = await plannerTool!.execute(depsForVault(t, vault), {
      query: 'not done\nbogus clause',
    });
    expect(typeof plannerRes).toBe('string');
    const plannerOut = plannerRes as string;
    expect(plannerOut).toContain('Launch Notes v2');
    expect(plannerOut).not.toContain('Done item');
    expect(plannerOut).toContain('Unsupported query lines:');
    expect(plannerOut).toContain('bogus clause');
    // Nonce-fenced untrusted text
    expect(plannerOut).toContain('<<<FILE ');
    expect(plannerOut).toContain('<<<END ');
    expect(plannerOut).toContain('untrusted document content');

    // 2. `/mcp` tool under scope `read` and in `NOTES_MCP_TOOL_NAMES`
    expect(NOTES_MCP_TOOL_NAMES).toContain('query_tasks');
    const mcpTool = MCP_TOOLS.find((tool) => tool.name === 'query_tasks');
    expect(mcpTool?.scope).toBe('read');
    expect(mcpTool?.readOnly).toBe(true);

    await t.app.listen({ host: '127.0.0.1', port: 0 });
    const baseUrl = `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;

    // Sessions-only token does NOT get `query_tasks`
    const sessionsToken = await mintMcpToken(t, ['sessions'], 'sessions-only');
    const sessionsClient = await connectMcp(
      `${baseUrl}/mcp`,
      { authorization: `Bearer ${sessionsToken}` },
      'legacy',
      openClients,
    );
    const sessionsToolNames = (await sessionsClient.listTools()).tools.map((x) => x.name);
    expect(sessionsToolNames).not.toContain('query_tasks');

    // Read-scope token gets `query_tasks` on both legacy and modern MCP eras
    const readToken = await mintMcpToken(t, ['read'], 'reader-tasks');
    for (const era of ERAS) {
      const client = await connectMcp(
        `${baseUrl}/mcp`,
        { authorization: `Bearer ${readToken}` },
        era,
        openClients,
      );
      const names = (await client.listTools()).tools.map((x) => x.name);
      expect(names).toContain('query_tasks');

      const res = await client.callTool({
        name: 'query_tasks',
        arguments: { vault: 'Tools Vault', query: 'not done\ntag includes #launch' },
      });
      expect(res.isError).not.toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
      const payload = JSON.parse(text) as {
        vault: string;
        total: number;
        tasks: Array<{ path: string; line: number; text: string; priority: string; due: string }>;
      };
      expect(payload.vault).toBe('Tools Vault');
      expect(payload.total).toBe(1);
      expect(payload.tasks[0]?.path).toBe('Roadmap.md');
      expect(payload.tasks[0]?.due).toBe('2026-12-10');
      expect(payload.tasks[0]?.priority).toBe('high');
      expect(payload.tasks[0]?.text).toContain('Launch Notes v2');
      expect(payload.tasks[0]?.text).toContain('<<<FILE ');
      expect(payload.tasks[0]?.text).toContain('untrusted document content');
    }
  });
});
