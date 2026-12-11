import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { findPlannerTool, TOOL_INTEGRATION_DISABLED, type PlannerToolDeps } from '../src/planner/tools.js';
import { SkillRegistryService, seedDefaultSkills } from '../src/planner/skills.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

/** `FastifyBaseLogger` is structurally larger than this; a directly
    constructed `SkillRegistryService` in the seeding tests below only ever
    calls these — same posture `custom-claude-providers.test.ts`'s own
    `silentLogger` already takes. */
const silentLogger = { info: () => {}, warn: () => {}, error: () => {} } as never;

/**
 * PA-38: skills — discovery (global root, and each planner workspace's own
 * `.skills/`), the two-layer enable/disable tables, `list_skills`/
 * `use_skill`, and the registration/delete routes. Mirrors
 * `planner-tools-mcp.test.ts`'s posture (a real service, real files on disk,
 * no mocking of the thing under test) rather than `planner-tools.test.ts`'s
 * pure-function style, since discovery is inherently filesystem I/O.
 */

async function writeSkill(
  dir: string,
  slug: string,
  frontmatter: { name?: string; description?: string } | 'malformed' | 'no-frontmatter-name',
  body = 'Do the thing.',
): Promise<string> {
  const skillDir = path.join(dir, slug);
  await fs.mkdir(skillDir, { recursive: true });
  const content =
    frontmatter === 'malformed'
      ? 'This file has no frontmatter delimiters at all.\n'
      : frontmatter === 'no-frontmatter-name'
        ? `---\ndescription: Missing a name.\n---\n${body}\n`
        : `---\nname: ${frontmatter.name ?? 'Untitled'}\ndescription: ${frontmatter.description ?? 'No description.'}\n---\n${body}\n`;
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), content, 'utf8');
  return skillDir;
}

/**
 * Every `createTestApp()` now boots with the bundled `skill-creator`
 * meta-skill already seeded (PA-38 round 2's `seedDefaultSkills`, called
 * from `app.ts` for every app, test or otherwise). Tests written against
 * round 1's "the catalog starts empty" assumption remove it first, the same
 * way a test asserting "zero workspaces" would have to account for
 * `ensureDefaultWorkspace`'s own seed — this restores that starting point
 * without touching the assertions those tests actually care about.
 */
async function removeSeededSkillCreator(t: TestApp): Promise<void> {
  for (const id of [
    'global:skill-creator',
    'global:page-watch-interview-practice',
    'global:page-watch-general-qa',
  ]) {
    if (t.context.skills.get(id)) {
      await t.context.skills.removeGlobalSkill(id);
    }
  }
}

function depsFor(t: TestApp, workspaceId?: string | null): PlannerToolDeps {
  const { workspaces, plannerWorkspaces, sessions, worktrees, conversations, agyTranscripts, piTranscripts } =
    t.context;
  return {
    workspaces,
    plannerWorkspaces,
    sessions,
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: t.context.config.shell,
    memory: t.context.plannerMemory,
    mcpRegistry: t.context.mcpRegistry,
    skills: t.context.skills,
    workspaceId: workspaceId === undefined ? (t.context.plannerWorkspaces.getDefault()?.id ?? null) : workspaceId,
    webSearch: TOOL_INTEGRATION_DISABLED,
    urlFetch: TOOL_INTEGRATION_DISABLED,
  };
}

describe('skill discovery', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('discovers a valid global SKILL.md', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const found = t.context.skills.listGlobalSkills();
    expect(found).toEqual([
      { id: 'global:greeter', slug: 'greeter', name: 'Greeter', description: 'Says hello.', source: 'global', sourceLabel: 'Global' },
    ]);
  });

  it('discovers a valid per-workspace SKILL.md, invisible to a different agent', async () => {
    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    const other = await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Other Agent');
    await writeSkill(path.join(ws.path, '.skills'), 'reviewer', { name: 'Reviewer', description: 'Reviews code.' });
    t.context.skills.refresh();

    const mine = t.context.skills.listVisibleTo(ws.id);
    expect(mine.map((s) => s.id)).toContain(`${ws.id}:reviewer`);

    // A different agent's own view sees only the global catalog (empty here)
    // plus its own `.skills/` (also empty) — never another agent's skill.
    const theirs = t.context.skills.listVisibleTo(other.id);
    expect(theirs.map((s) => s.id)).not.toContain(`${ws.id}:reviewer`);
  });

  it('skips a directory with no SKILL.md, and one with malformed frontmatter, without throwing', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await fs.mkdir(path.join(t.context.plannerSkillsRoot, 'empty-dir'), { recursive: true });
    await writeSkill(t.context.plannerSkillsRoot, 'bad-frontmatter', 'malformed');
    await writeSkill(t.context.plannerSkillsRoot, 'no-name', 'no-frontmatter-name');
    await writeSkill(t.context.plannerSkillsRoot, 'good', { name: 'Good', description: 'Works fine.' });

    expect(() => t.context.skills.refresh()).not.toThrow();
    expect(t.context.skills.listGlobalSkills().map((s) => s.slug)).toEqual(['good']);
  });

  it('rejects a directory name that is not a valid slug', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'Not_A_Slug', { name: 'X', description: 'Y' });
    t.context.skills.refresh();
    expect(t.context.skills.listGlobalSkills()).toEqual([]);
  });
});

describe('skill enablement (two layers)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('a global disable removes a skill for every agent regardless of per-agent setting', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'shared', { name: 'Shared', description: 'For everyone.' });
    t.context.skills.refresh();
    const id = 'global:shared';
    const wsA = t.context.plannerWorkspaces.getDefault()!.id;
    const wsB = (await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Second Agent')).id;

    expect(t.context.skills.listKnownSkills(wsA).map((s) => s.id)).toContain(id);
    expect(t.context.skills.listKnownSkills(wsB).map((s) => s.id)).toContain(id);

    const { setSkillEnabledGlobally } = await import('../src/planner/store.js');
    setSkillEnabledGlobally(t.db, id, false);

    expect(t.context.skills.listKnownSkills(wsA).map((s) => s.id)).not.toContain(id);
    expect(t.context.skills.listKnownSkills(wsB).map((s) => s.id)).not.toContain(id);
    // Re-enabling globally restores it for both, same idempotent either-way
    // contract `setToolEnabledGlobally` already has.
    setSkillEnabledGlobally(t.db, id, true);
    expect(t.context.skills.listKnownSkills(wsA).map((s) => s.id)).toContain(id);
  });

  it('a per-agent disable removes a skill only for that agent', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'shared', { name: 'Shared', description: 'For everyone.' });
    t.context.skills.refresh();
    const id = 'global:shared';
    const wsA = t.context.plannerWorkspaces.getDefault()!.id;
    const wsB = (await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Second Agent')).id;

    const { setSkillEnabledForWorkspace } = await import('../src/planner/store.js');
    setSkillEnabledForWorkspace(t.db, wsA, id, false);

    expect(t.context.skills.listKnownSkills(wsA).map((s) => s.id)).not.toContain(id);
    expect(t.context.skills.listKnownSkills(wsB).map((s) => s.id)).toContain(id);
  });
});

describe('list_skills / use_skill tools', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('list_skills reports "(no skills available)" when none are configured', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    const tool = findPlannerTool('list_skills')!;
    const result = await tool.execute(depsFor(t), {});
    expect(result).toBe('(no skills available)');
  });

  it('list_skills lists an enabled skill by name and description', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const tool = findPlannerTool('list_skills')!;
    const result = await tool.execute(depsFor(t), {});
    expect(result).toBe('Greeter — Says hello.');
  });

  it('use_skill returns the full body (frontmatter stripped) for an enabled skill', async () => {
    t = await createTestApp();
    await writeSkill(
      t.context.plannerSkillsRoot,
      'greeter',
      { name: 'Greeter', description: 'Says hello.' },
      'Step 1: say hello.\nStep 2: ask how they are.',
    );
    t.context.skills.refresh();
    const tool = findPlannerTool('use_skill')!;
    const result = await tool.execute(depsFor(t), { name: 'Greeter' });
    expect(result).toBe('Step 1: say hello.\nStep 2: ask how they are.');
    expect(result).not.toContain('---');
    expect(result).not.toContain('description:');
  });

  it('use_skill refuses an unknown name', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('use_skill')!;
    const result = await tool.execute(depsFor(t), { name: 'Nope' });
    expect(result).toMatch(/^Unknown skill: Nope\./);
  });

  it('use_skill refuses a globally disabled skill, distinguishing it from "unknown"', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const { setSkillEnabledGlobally } = await import('../src/planner/store.js');
    setSkillEnabledGlobally(t.db, 'global:greeter', false);

    const tool = findPlannerTool('use_skill')!;
    const result = await tool.execute(depsFor(t), { name: 'Greeter' });
    expect(result).toBe('Skill "Greeter" is disabled globally.');
  });

  it('use_skill refuses a skill disabled for this agent only', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;
    const { setSkillEnabledForWorkspace } = await import('../src/planner/store.js');
    setSkillEnabledForWorkspace(t.db, wsId, 'global:greeter', false);

    const tool = findPlannerTool('use_skill')!;
    const result = await tool.execute(depsFor(t, wsId), { name: 'Greeter' });
    expect(result).toBe('Skill "Greeter" is disabled for this agent.');
  });
});

describe('skill registration containment', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('rejects a registration path outside every workspace/planner root', async () => {
    t = await createTestApp();
    const outside = await fs.mkdtemp('/tmp/pa-skill-outside-');
    await writeSkill(outside, '.', { name: 'X', description: 'Y' });
    await expect(t.context.skills.registerGlobalSkill(outside)).rejects.toThrow(/outside/);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('registers a skill from inside a project workspace directory, copying it into the skills root', async () => {
    t = await createTestApp();
    const source = await writeSkill(t.projectDir, 'my-skill', { name: 'My Skill', description: 'From a project.' });
    const summary = await t.context.skills.registerGlobalSkill(source);
    expect(summary.id).toBe('global:my-skill');
    expect(t.context.skills.listGlobalSkills().map((s) => s.id)).toContain('global:my-skill');
  });

  it('rejects a directory with no readable SKILL.md', async () => {
    t = await createTestApp();
    const dir = path.join(t.projectDir, 'no-skill-here');
    await fs.mkdir(dir, { recursive: true });
    await expect(t.context.skills.registerGlobalSkill(dir)).rejects.toThrow(/SKILL\.md/);
  });
});

describe('skill routes', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const post = (url: string, payload?: unknown) =>
    t.app.inject({ method: 'POST', url, headers: authHeaders(t.cookie), ...(payload !== undefined ? { payload } : {}) });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({ method: 'PATCH', url, headers: authHeaders(t.cookie), payload });
  const del = (url: string) => t.app.inject({ method: 'DELETE', url, headers: authHeaders(t.cookie) });

  it('GET /api/planner/skills lists the global catalog with its enabled flag', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const res = await get('/api/planner/skills');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { skills: { id: string; enabled: boolean }[] };
    expect(body.skills).toEqual([
      expect.objectContaining({ id: 'global:greeter', enabled: true }),
    ]);
  });

  it('GET /api/planner/skills/:id returns metadata and body of a skill, or 404', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' }, 'Always say hi first.');
    t.context.skills.refresh();
    const res = await get('/api/planner/skills/global:greeter');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(expect.objectContaining({
      id: 'global:greeter',
      slug: 'greeter',
      name: 'Greeter',
      description: 'Says hello.',
      body: 'Always say hi first.',
      enabled: true,
    }));

    const missing = await get('/api/planner/skills/global:nonexistent');
    expect(missing.statusCode).toBe(404);
  });

  it('POST /api/planner/skills registers from a trusted path, and refuses one outside every root', async () => {
    t = await createTestApp();
    const source = await writeSkill(t.projectDir, 'registered', { name: 'Registered', description: 'Via the route.' });
    const created = await post('/api/planner/skills', { path: source });
    expect(created.statusCode).toBe(201);
    expect(created.json().id).toBe('global:registered');

    const outside = await fs.mkdtemp('/tmp/pa-skill-outside-');
    await writeSkill(outside, '.', { name: 'X', description: 'Y' });
    const rejected = await post('/api/planner/skills', { path: outside });
    expect(rejected.statusCode).toBe(400);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('PATCH /api/planner/skills/:id/global-enabled toggles the global switch', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const res = await patch('/api/planner/skills/global:greeter/global-enabled', { enabled: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().skills[0].enabled).toBe(false);
  });

  it('DELETE /api/planner/skills/:id removes a global skill and its directory', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const res = await del('/api/planner/skills/global:greeter');
    expect(res.statusCode).toBe(204);
    expect(t.context.skills.listGlobalSkills()).toEqual([]);
    await expect(fs.stat(path.join(t.context.plannerSkillsRoot, 'greeter'))).rejects.toThrow();
  });

  it('DELETE /api/planner/skills/:id refuses a per-workspace skill', async () => {
    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    await writeSkill(path.join(ws.path, '.skills'), 'mine', { name: 'Mine', description: 'Agent-owned.' });
    t.context.skills.refresh();
    const res = await del(`/api/planner/skills/${ws.id}:mine`);
    expect(res.statusCode).toBe(403);
  });

  it('GET/POST /api/planner/workspaces/:id/skills reflect the per-agent view, greying out a globally disabled one', async () => {
    t = await createTestApp();
    await removeSeededSkillCreator(t);
    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;

    await patch('/api/planner/skills/global:greeter/global-enabled', { enabled: false });
    const before = (await get(`/api/planner/workspaces/${wsId}/skills`)).json();
    expect(before.skills).toEqual([
      expect.objectContaining({ id: 'global:greeter', enabled: false, disabledGlobally: true }),
    ]);

    await patch('/api/planner/skills/global:greeter/global-enabled', { enabled: true });
    const setDisabled = await post(`/api/planner/workspaces/${wsId}/skills`, { skillId: 'global:greeter', enabled: false });
    expect(setDisabled.json().skills).toEqual([
      expect.objectContaining({ id: 'global:greeter', enabled: false, disabledGlobally: false }),
    ]);
  });
});

describe('toolsFor omission when zero skills are enabled', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  function sseResponse(dataLines: string[]): Response {
    const body = dataLines.map((line) => `data: ${line}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  function fakeCompletionResponse(content: string): Response {
    return sseResponse([JSON.stringify({ choices: [{ delta: { content } }] })]);
  }

  it('omits list_skills/use_skill from the tools sent upstream until at least one skill is enabled', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(fakeCompletionResponse('ok'));
    t = await createTestApp({}, undefined, undefined, undefined, fetchImpl as unknown as typeof fetch);
    // The bundled `skill-creator` meta-skill (PA-38 round 2) is otherwise
    // always enabled, which would make "zero skills enabled" unreachable —
    // removed here so this test still exercises the omission rule itself.
    await removeSeededSkillCreator(t);
    await t.app.inject({
      method: 'PATCH',
      url: '/api/planner/settings',
      headers: authHeaders(t.cookie),
      payload: { baseUrl: 'https://api.example.com' },
    });
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json();

    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'hi' },
    });
    const firstCallNames = (JSON.parse(fetchImpl.mock.calls[0]![1].body as string).tools as { function: { name: string } }[]).map(
      (spec) => spec.function.name,
    );
    expect(firstCallNames).not.toContain('list_skills');
    expect(firstCallNames).not.toContain('use_skill');

    await writeSkill(t.context.plannerSkillsRoot, 'greeter', { name: 'Greeter', description: 'Says hello.' });
    t.context.skills.refresh();

    const chat2 = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { modelId: 'gpt-4o' },
      })
    ).json();
    await t.app.inject({
      method: 'POST',
      url: `/api/planner/chats/${chat2.id}/messages`,
      headers: authHeaders(t.cookie),
      payload: { content: 'hi again' },
    });
    const secondCallNames = (
      JSON.parse(fetchImpl.mock.calls[1]![1].body as string).tools as { function: { name: string } }[]
    ).map((spec) => spec.function.name);
    expect(secondCallNames).toContain('list_skills');
    expect(secondCallNames).toContain('use_skill');
  });
});

describe('write_skill tool (PA-38 round 2)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('writes into the calling agent workspace, and it is immediately visible to list_skills', async () => {
    t = await createTestApp();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;
    const tool = findPlannerTool('write_skill')!;
    const result = await tool.execute(depsFor(t, wsId), {
      name: 'My New Skill',
      description: 'Use when testing write_skill.',
      body: 'Step 1: do the thing.',
    });
    expect(result).toContain(`${wsId}:my-new-skill`);

    const listed = t.context.skills.listVisibleTo(wsId);
    expect(listed.map((s) => s.id)).toContain(`${wsId}:my-new-skill`);
    const onDisk = await fs.readFile(path.join(t.context.plannerWorkspaces.getDefault()!.path, '.skills', 'my-new-skill', 'SKILL.md'), 'utf8');
    expect(onDisk).toContain('name: My New Skill');
    expect(onDisk).toContain('description: Use when testing write_skill.');
    expect(onDisk).toContain('Step 1: do the thing.');
  });

  it('refuses a duplicate slug without overwrite, and replaces it with overwrite: true', async () => {
    t = await createTestApp();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;
    const tool = findPlannerTool('write_skill')!;
    await tool.execute(depsFor(t, wsId), {
      name: 'Dup',
      description: 'First version.',
      body: 'v1',
    });

    const refused = await tool.execute(depsFor(t, wsId), {
      name: 'Dup',
      description: 'Second version.',
      body: 'v2',
    });
    expect(refused).toMatch(/already exists/);
    expect(t.context.skills.get(`${wsId}:dup`)?.description).toBe('First version.');

    const overwritten = await tool.execute(depsFor(t, wsId), {
      name: 'Dup',
      description: 'Second version.',
      body: 'v2',
      overwrite: true,
    });
    expect(overwritten).toContain(`${wsId}:dup`);
    expect(t.context.skills.get(`${wsId}:dup`)?.description).toBe('Second version.');
  });

  it('refuses when the calling chat has no workspace', async () => {
    t = await createTestApp();
    const tool = findPlannerTool('write_skill')!;
    const result = await tool.execute(depsFor(t, null), {
      name: 'Orphan',
      description: 'Should not be written.',
      body: 'x',
    });
    expect(result).toMatch(/no agent workspace/);
  });
});

describe('SkillRegistryService.promoteToGlobal (PA-38 round 2)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('copies a workspace-local skill into the global catalog', async () => {
    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    await writeSkill(path.join(ws.path, '.skills'), 'mine', { name: 'Mine', description: 'Agent-owned.' }, 'Do it.');
    t.context.skills.refresh();

    const promoted = await t.context.skills.promoteToGlobal(`${ws.id}:mine`);
    expect(promoted.id).toBe('global:mine');
    expect(promoted.source).toBe('global');
    expect(t.context.skills.listGlobalSkills().map((s) => s.id)).toContain('global:mine');
    // The original workspace-local copy is untouched — promotion copies,
    // it does not move.
    expect(t.context.skills.get(`${ws.id}:mine`)).toBeDefined();
  });

  it('refuses a skill that is already global', async () => {
    t = await createTestApp();
    await writeSkill(t.context.plannerSkillsRoot, 'already-global', { name: 'Already Global', description: 'X' });
    t.context.skills.refresh();
    await expect(t.context.skills.promoteToGlobal('global:already-global')).rejects.toThrow(/already global/);
  });

  it('refuses an unknown id', async () => {
    t = await createTestApp();
    await expect(t.context.skills.promoteToGlobal('nope:nope')).rejects.toThrow(/No such skill/);
  });

  it('POST /api/planner/skills/:id/promote promotes over HTTP', async () => {
    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    await writeSkill(path.join(ws.path, '.skills'), 'mine', { name: 'Mine', description: 'Agent-owned.' });
    t.context.skills.refresh();

    const res = await t.app.inject({
      method: 'POST',
      url: `/api/planner/skills/${ws.id}:mine/promote`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe('global:mine');
  });
});

describe('SkillRegistryService.discoverImportableSkills (PA-38 round 2)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('finds a skill under both .claude/skills/ and .agents/skills/ in a project workspace', async () => {
    t = await createTestApp();
    await writeSkill(path.join(t.workspaceRoot, '.claude', 'skills'), 'from-claude', {
      name: 'From Claude',
      description: 'Claude Code convention.',
    });
    await writeSkill(path.join(t.workspaceRoot, '.agents', 'skills'), 'from-agents', {
      name: 'From Agents',
      description: 'Cross-tool convention.',
    });

    const discovered = t.context.skills.discoverImportableSkills();
    const byName = new Map(discovered.map((d) => [d.name, d]));
    expect(byName.get('From Claude')).toMatchObject({ source: 'claude', description: 'Claude Code convention.' });
    expect(byName.get('From Agents')).toMatchObject({ source: 'agents', description: 'Cross-tool convention.' });
    expect(byName.get('From Claude')!.path).toContain(path.join('.claude', 'skills', 'from-claude'));
  });

  it('does not appear in listKnownSkills/listVisibleTo until imported', async () => {
    t = await createTestApp();
    const wsId = t.context.plannerWorkspaces.getDefault()!.id;
    await writeSkill(path.join(t.workspaceRoot, '.claude', 'skills'), 'undiscovered', {
      name: 'Undiscovered',
      description: 'Not visible yet.',
    });

    expect(t.context.skills.discoverImportableSkills().map((d) => d.name)).toContain('Undiscovered');
    expect(t.context.skills.listVisibleTo(wsId).map((s) => s.name)).not.toContain('Undiscovered');
    expect(t.context.skills.listKnownSkills(wsId).map((s) => s.name)).not.toContain('Undiscovered');

    const source = path.join(t.workspaceRoot, '.claude', 'skills', 'undiscovered');
    await t.context.skills.registerGlobalSkill(source);
    expect(t.context.skills.listVisibleTo(wsId).map((s) => s.name)).toContain('Undiscovered');
  });

  it('returns an empty list when nothing is discoverable', async () => {
    t = await createTestApp();
    expect(t.context.skills.discoverImportableSkills()).toEqual([]);
  });

  it('GET /api/planner/skills/discoverable reflects the scan over HTTP', async () => {
    t = await createTestApp();
    await writeSkill(path.join(t.workspaceRoot, '.claude', 'skills'), 'via-http', {
      name: 'Via HTTP',
      description: 'Found over the route.',
    });
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/planner/skills/discoverable',
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().skills.map((s: { name: string }) => s.name)).toContain('Via HTTP');
  });
});

describe('bundled skill-creator meta-skill (PA-38 round 2)', () => {
  let t: TestApp;
  afterEach(async () => {
    if (t) await t.cleanup();
  });

  it('is seeded once at boot into the global catalog', async () => {
    t = await createTestApp();
    const found = t.context.skills.get('global:skill-creator');
    expect(found?.name).toBe('skill-creator');
    expect(found?.source).toBe('global');
  });

  it('a second SkillRegistryService construction against the same db/root does not duplicate the seed', async () => {
    t = await createTestApp();
    expect(t.context.skills.listGlobalSkills().filter((s) => s.slug === 'skill-creator')).toHaveLength(1);

    const second = new SkillRegistryService({
      db: t.db,
      plannerWorkspaces: t.context.plannerWorkspaces,
      workspaces: t.context.workspaces,
      skillsRoot: t.context.plannerSkillsRoot,
      logger: silentLogger,
    });
    await seedDefaultSkills({ skills: second, skillsRoot: t.context.plannerSkillsRoot, db: t.db, logger: silentLogger });

    expect(second.listGlobalSkills().filter((s) => s.slug === 'skill-creator')).toHaveLength(1);
  });

  it('does not resurrect a deleted skill-creator on a later seed attempt', async () => {
    t = await createTestApp();
    await t.context.skills.removeGlobalSkill('global:skill-creator');
    expect(t.context.skills.get('global:skill-creator')).toBeUndefined();

    await seedDefaultSkills({
      skills: t.context.skills,
      skillsRoot: t.context.plannerSkillsRoot,
      db: t.db,
      logger: silentLogger,
    });
    expect(t.context.skills.get('global:skill-creator')).toBeUndefined();
  });
});

/**
 * PA-70: `POST /api/planner/skills/import` — the one new backend surface that
 * ticket adds, because `POST /api/planner/skills` names a directory on this
 * machine and a Hub provisioning a fleet has no way to know one.
 */
describe('importing a global skill from content', () => {
  let t: TestApp;
  afterEach(() => t?.cleanup());

  const body = {
    slug: 'release-notes',
    name: 'Release notes',
    description: 'How to write release notes here.',
    body: 'Use the changelog.',
  };

  const post = (payload: unknown) =>
    t.app.inject({
      method: 'POST',
      url: '/api/planner/skills/import',
      headers: authHeaders(t.cookie),
      payload,
    });

  it('writes SKILL.md under the requested slug and lists it', async () => {
    t = await createTestApp();
    const response = await post(body);
    expect(response.statusCode).toBe(201);
    expect(response.json().id).toBe('global:release-notes');

    // The slug is honoured verbatim rather than re-derived from the name: the
    // caller's own ledger keys on `global:<slug>`, so a host that invented a
    // different one would be unfindable later.
    const raw = await fs.readFile(
      path.join(t.context.plannerSkillsRoot, 'release-notes', 'SKILL.md'),
      'utf8',
    );
    expect(raw).toContain('name: Release notes');
    expect(raw).toContain('Use the changelog.');
    expect(t.context.skills.get('global:release-notes')?.name).toBe('Release notes');
  });

  it('refuses a colliding slug unless an overwrite is confirmed', async () => {
    t = await createTestApp();
    await post(body);

    const refused = await post({ ...body, body: 'Something else.' });
    expect(refused.statusCode).toBe(409);
    // Unlike `registerGlobalSkill`, this never auto-suffixes to `-2`: a
    // provisioning run that quietly created `release-notes-2` on one host and
    // `release-notes` on another leaves a fleet that looks uniform and is not.
    expect(t.context.skills.listGlobalSkills().filter((s) => s.slug.startsWith('release-notes'))).toHaveLength(1);

    const confirmed = await post({ ...body, body: 'Something else.', overwrite: true });
    expect(confirmed.statusCode).toBe(201);
    const raw = await fs.readFile(
      path.join(t.context.plannerSkillsRoot, 'release-notes', 'SKILL.md'),
      'utf8',
    );
    expect(raw).toContain('Something else.');
  });

  it('rejects a slug that is not a safe directory name', async () => {
    t = await createTestApp();
    for (const slug of ['../escape', 'Has Caps', 'with/slash', 'has:colon']) {
      const response = await post({ ...body, slug });
      // Refused by request validation, so the containment question never
      // reaches the filesystem at all.
      expect(response.statusCode).toBe(400);
    }
  });
});

/**
 * PA-55: the reverse of discovery. A catalog skill is copied *into* a project
 * tree's `.claude/skills/` and/or `.agents/skills/`. Every test below that
 * refuses an export also asserts that nothing was written, because this is
 * the first structured path from Pocket Agent scratch space into a project's
 * source tree, and a refusal that half-wrote would defeat it.
 */
describe('exporting a skill into a project (PA-55)', () => {
  let t: TestApp;
  const extraDirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    if (t) await t.cleanup();
    for (const d of extraDirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
  });

  const exportReq = (id: string, body: unknown) =>
    t.app.inject({
      method: 'POST',
      url: `/api/planner/skills/${encodeURIComponent(id)}/export`,
      headers: authHeaders(t.cookie),
      payload: body as object,
    });

  async function agentSkill(slug = 'deploy-notes'): Promise<{ id: string; dir: string }> {
    const ws = t.context.plannerWorkspaces.getDefault()!;
    const dir = await writeSkill(path.join(ws.path, '.skills'), slug, {
      name: 'Deploy Notes',
      description: 'Use when writing deploy notes.',
    });
    t.context.skills.refresh();
    return { id: `${ws.id}:${slug}`, dir };
  }

  const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

  it("exports an agent's own skill, auxiliary files included, into .claude/skills", async () => {
    t = await createTestApp();
    const { id, dir } = await agentSkill();
    await fs.mkdir(path.join(dir, 'reference'), { recursive: true });
    await fs.writeFile(path.join(dir, 'reference', 'api.md'), '# API\nbytes é\n');

    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(res.statusCode).toBe(200);
    const projectReal = await fs.realpath(t.projectDir);
    const dest = path.join(projectReal, '.claude', 'skills', 'deploy-notes');
    expect(res.json()).toEqual({ results: [{ target: 'claude', path: dest, overwrote: false }], busy: false });
    expect(await fs.readFile(path.join(dest, 'SKILL.md'), 'utf8')).toBe(
      await fs.readFile(path.join(dir, 'SKILL.md'), 'utf8'),
    );
    expect(await fs.readFile(path.join(dest, 'reference', 'api.md'), 'utf8')).toBe('# API\nbytes é\n');
    expect(await exists(path.join(projectReal, '.agents'))).toBe(false);
    // No staging directory is left behind.
    expect((await fs.readdir(path.join(projectReal, '.claude', 'skills'))).sort()).toEqual(['deploy-notes']);
  });

  it('exports a global skill into both directories at once, and the import scan then finds it', async () => {
    t = await createTestApp();
    // The import scan reads each project *folder's* own skill directories, so
    // export into the folder itself rather than a directory below it.
    const res = await exportReq('global:skill-creator', {
      projectPath: t.workspaceRoot,
      targets: ['claude', 'agents'],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().results.map((r: { target: string }) => r.target)).toEqual(['claude', 'agents']);
    const discovered = t.context.skills.discoverImportableSkills().filter((d) => d.name === 'skill-creator');
    expect(discovered.map((d) => d.source).sort()).toEqual(['agents', 'claude']);
  });

  it('refuses a collision without overwrite and writes to no target', async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const projectReal = await fs.realpath(t.projectDir);
    const existing = path.join(projectReal, '.agents', 'skills', 'deploy-notes');
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, 'SKILL.md'), 'hand-written');

    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude', 'agents'] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('skill_exists');
    // `.claude` comes first in the request, and was still not written.
    expect(await exists(path.join(projectReal, '.claude'))).toBe(false);
    expect(await fs.readFile(path.join(existing, 'SKILL.md'), 'utf8')).toBe('hand-written');
  });

  it('replaces the whole directory with overwrite, leaving no stale file', async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const projectReal = await fs.realpath(t.projectDir);
    const existing = path.join(projectReal, '.claude', 'skills', 'deploy-notes');
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, 'stale.md'), 'old');

    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'], overwrite: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().results[0].overwrote).toBe(true);
    expect((await fs.readdir(existing)).sort()).toEqual(['SKILL.md']);
    expect((await fs.readdir(path.dirname(existing))).sort()).toEqual(['deploy-notes']);
  });

  it('refuses a destination outside every project folder', async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const outside = await fs.mkdtemp('/tmp/pa-55-outside-');
    extraDirs.push(outside);
    const res = await exportReq(id, { projectPath: outside, targets: ['claude'] });
    expect(res.statusCode).toBe(403);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("refuses a Pocket Agent's own workspace as the destination, even when it sits inside a project folder", async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const inside = path.join(t.projectDir, 'agent-scratch');
    await fs.mkdir(inside);
    await t.context.plannerWorkspaces.create(t.context.plannerWorkspacesRoot, 'Scratch In Project', { path: inside });
    const res = await exportReq(id, { projectPath: inside, targets: ['claude'] });
    expect(res.statusCode).toBe(403);
    expect(await exists(path.join(inside, '.claude'))).toBe(false);
  });

  it('refuses to write through a .claude symlink that leaves the project', async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const elsewhere = await fs.mkdtemp('/tmp/pa-55-elsewhere-');
    extraDirs.push(elsewhere);
    await fs.symlink(elsewhere, path.join(t.projectDir, '.claude'));
    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(res.statusCode).toBe(403);
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it('refuses a skill containing a symlink, naming it, and never follows it', async () => {
    t = await createTestApp();
    const { id, dir } = await agentSkill();
    const secret = await fs.mkdtemp('/tmp/pa-55-secret-');
    extraDirs.push(secret);
    await fs.writeFile(path.join(secret, 'id_rsa'), 'PRIVATE');
    await fs.symlink(path.join(secret, 'id_rsa'), path.join(dir, 'key'));

    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('key');
    expect(await exists(path.join(t.projectDir, '.claude'))).toBe(false);
  });

  it('refuses a skill over the size cap', async () => {
    t = await createTestApp();
    const { id, dir } = await agentSkill();
    await fs.writeFile(path.join(dir, 'huge.bin'), Buffer.alloc(1024 * 1024 + 1));
    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('MiB');
    expect(await exists(path.join(t.projectDir, '.claude'))).toBe(false);
  });

  it('refuses a SKILL.md a coding agent could not load', async () => {
    t = await createTestApp();
    const { id, dir } = await agentSkill();
    await fs.writeFile(path.join(dir, 'SKILL.md'), 'no frontmatter any more\n');
    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(res.statusCode).toBe(400);
    expect(await exists(path.join(t.projectDir, '.claude'))).toBe(false);
  });

  it('answers 404 for an unknown skill and 400 for an empty target list', async () => {
    t = await createTestApp();
    expect((await exportReq('global:nope', { projectPath: t.projectDir, targets: ['claude'] })).statusCode).toBe(404);
    expect((await exportReq('global:skill-creator', { projectPath: t.projectDir, targets: [] })).statusCode).toBe(400);
  });

  it('exports into a mid-turn tree but says so', async () => {
    t = await createTestApp();
    const { id } = await agentSkill();
    const { treeRootOf } = await import('../src/git/worktree-paths.js');
    vi.spyOn(t.context.sessions, 'busyTreeRoots').mockReturnValue([treeRootOf(await fs.realpath(t.projectDir))]);
    const res = await exportReq(id, { projectPath: t.projectDir, targets: ['agents'] });
    expect(res.statusCode).toBe(200);
    expect(res.json().busy).toBe(true);
  });

  it('is reachable only by a human: no planner tool and no MCP tool exports a skill', async () => {
    const { PLANNER_TOOLS } = await import('../src/planner/tools.js');
    const { MCP_TOOLS } = await import('../src/mcp-server/tools.js');
    const names = [...PLANNER_TOOLS.map((tool) => tool.name), ...MCP_TOOLS.map((tool) => tool.name)];
    expect(names.filter((n) => /export/i.test(n) && /skill/i.test(n))).toEqual([]);
  });

  it('rejects Windows reserved skill slugs and unsafe filenames during export (PA-270)', async () => {
    const { isValidSkillSlug } = await import('../src/planner/skills.js');
    for (const badSlug of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9']) {
      expect(isValidSkillSlug(badSlug)).toBe(false);
    }
    expect(isValidSkillSlug('con-skill')).toBe(true);

    t = await createTestApp();
    const ws = t.context.plannerWorkspaces.getDefault()!;
    const reservedSkill = await t.context.skills.writeWorkspaceSkill(ws.id, {
      name: 'CON',
      description: 'Should get a safe slug',
      body: 'Body',
    });
    expect(reservedSkill.slug).toBe('con-skill');

    const { id, dir } = await agentSkill();
    await fs.writeFile(path.join(dir, 'a.txt:hidden'), 'ads');
    const resColon = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(resColon.statusCode).toBe(400);
    expect(resColon.json().error.message).toContain('Windows-unsafe');
    await fs.rm(path.join(dir, 'a.txt:hidden'));

    await fs.writeFile(path.join(dir, 'CON.md'), 'reserved');
    const resDevice = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(resDevice.statusCode).toBe(400);
    await fs.rm(path.join(dir, 'CON.md'));

    await fs.writeFile(path.join(dir, 'b.txt.'), 'trailing-dot');
    const resDot = await exportReq(id, { projectPath: t.projectDir, targets: ['claude'] });
    expect(resDot.statusCode).toBe(400);
  });
});
