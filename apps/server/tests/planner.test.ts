import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PLANNER_STARTER_PROMPTS } from '@pocketagent/protocol';
import {
  PlannerWorkspaceError,
  PlannerWorkspaceRegistry,
  type PlannerWorkspaceRow,
  type PlannerWorkspaceStore,
} from '../src/planner/workspaces.js';
import { resolveApprovalStatus } from '../src/planner/approval.js';
import { makeWorkspace, authHeaders, createTestApp, type TestApp } from './helpers.js';

/**
 * PA-6, phase 1 (foundation): the planner's own app-owned workspaces, the
 * model catalog for the single configured LLM provider, and that provider's
 * settings. No chat, no tools, no approval gate yet — see PA-6 for the later
 * phases these tests do not cover.
 */

// ---- PlannerWorkspaceRegistry, unit-level against an in-memory store -------

function makeStore(): PlannerWorkspaceStore {
  const rows: PlannerWorkspaceRow[] = [];
  let seeded = false;
  return {
    list: () => [...rows],
    insert: (row) => rows.push(row),
    delete: (id) => {
      const before = rows.length;
      const idx = rows.findIndex((r) => r.id === id);
      if (idx >= 0) rows.splice(idx, 1);
      return rows.length < before;
    },
    rename: (id, name) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.name = name;
    },
    setDefaultModelId: (id, modelId) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.defaultModelId = modelId;
    },
    setPath: (id, newPath) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.path = newPath;
    },
    setIdentityPrompt: (id, identityPrompt) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.identityPrompt = identityPrompt;
    },
    setLiveProvider: (id, provider) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.liveProvider = provider;
    },
    setStarterPrompts: (id, prompts) => {
      const row = rows.find((r) => r.id === id);
      if (row) row.starterPrompts = prompts;
    },
    isSeeded: () => seeded,
    markSeeded: () => {
      seeded = true;
    },
  };
}

describe('PlannerWorkspaceRegistry', () => {
  let ws: ReturnType<typeof makeWorkspace>;
  let root: string;

  beforeEach(() => {
    ws = makeWorkspace();
    root = path.join(ws.root, 'planner-workspaces');
  });

  afterEach(() => ws.cleanup());

  it('seeds exactly one default workspace on disk', async () => {
    const store = makeStore();
    const registry = new PlannerWorkspaceRegistry(store);
    await registry.ensureDefaultWorkspace(root);

    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.isDefault).toBe(true);
    expect(list[0]?.name).toBe('Pocket Agent');
    expect(fs.statSync(list[0]!.path).isDirectory()).toBe(true);
  });

  it('does not reseed after the default workspace is removed from the store', async () => {
    // Simulates a restart against a database that already recorded the seed
    // but no longer has the row (the user deliberately removed it) — the
    // same "seeded flag wins over an empty table" discipline `workspaces_seeded`
    // uses for project folders.
    const store = makeStore();
    store.markSeeded();
    const registry = new PlannerWorkspaceRegistry(store);
    await registry.ensureDefaultWorkspace(root);

    expect(registry.list()).toHaveLength(0);
  });

  it('is idempotent across repeated calls', async () => {
    const store = makeStore();
    const registry = new PlannerWorkspaceRegistry(store);
    await registry.ensureDefaultWorkspace(root);
    await registry.ensureDefaultWorkspace(root);
    expect(registry.list()).toHaveLength(1);
  });

  it('creates a new workspace as a fresh directory under root', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Research Notes');
    expect(row.name).toBe('Research Notes');
    expect(path.dirname(row.path)).toBe(await fs.promises.realpath(root));
    expect(fs.statSync(row.path).isDirectory()).toBe(true);
  });

  it('de-duplicates directory names derived from the same slug', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const a = await registry.create(root, 'Skills');
    const b = await registry.create(root, 'Skills');
    expect(path.basename(a.path)).toBe('skills');
    expect(path.basename(b.path)).toBe('skills-2');
  });

  it('rejects a name with no letters or digits', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    await expect(registry.create(root, '   ')).rejects.toThrow(PlannerWorkspaceError);
    await expect(registry.create(root, '***')).rejects.toMatchObject({ code: 'invalid' });
  });

  // ---- PA-6 round 4: pointing an agent at an existing directory --------------

  it('points a workspace at an existing directory when opts.path is given, instead of creating one under root', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Pointed', { path: ws.project });
    expect(row.path).toBe(await fs.promises.realpath(ws.project));
    // A directory anywhere on the host, not nested under `root` at all.
    expect(row.path.startsWith(root)).toBe(false);
  });

  it('rejects opts.path pointing at a directory that does not exist, unless opts.create is set', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const missing = path.join(ws.root, 'does-not-exist-yet');
    await expect(registry.create(root, 'Pointed', { path: missing })).rejects.toMatchObject({ code: 'invalid' });

    const row = await registry.create(root, 'Pointed', { path: missing, create: true });
    expect(fs.statSync(row.path).isDirectory()).toBe(true);
  });

  it('rejects opts.path pointing at a file rather than a directory', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const filePath = path.join(ws.root, 'a-file.txt');
    fs.writeFileSync(filePath, 'hi');
    await expect(registry.create(root, 'Pointed', { path: filePath })).rejects.toMatchObject({ code: 'invalid' });
  });

  it('rejects opts.path when another agent already uses that exact directory', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    await registry.create(root, 'First', { path: ws.project });
    await expect(registry.create(root, 'Second', { path: ws.project })).rejects.toMatchObject({ code: 'invalid' });
  });

  // ---- PA-6 round 5: changing an *existing* agent's directory ---------------

  it("re-points an existing agent's directory with setPath", async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Coder');
    const originalPath = row.path;

    const another = path.join(ws.root, 'another');
    fs.mkdirSync(another);
    const updated = await registry.setPath(row.id, another);
    expect(updated.path).toBe(await fs.promises.realpath(another));
    expect(updated.path).not.toBe(originalPath);
    expect(registry.get(row.id)?.path).toBe(updated.path);
  });

  it('setPath allows re-pointing an agent at a not-yet-existing directory with create', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Coder');
    const target = path.join(ws.root, 'not-there-yet');
    await expect(registry.setPath(row.id, target)).rejects.toMatchObject({ code: 'invalid' });

    const updated = await registry.setPath(row.id, target, { create: true });
    expect(fs.statSync(updated.path).isDirectory()).toBe(true);
  });

  it("setPath rejects colliding with another agent's directory, but allows re-pointing at its own", async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const a = await registry.create(root, 'A');
    const b = await registry.create(root, 'B');
    await expect(registry.setPath(a.id, b.path)).rejects.toMatchObject({ code: 'invalid' });

    // Re-pointing at the directory it already has is not a collision with itself.
    const unchanged = await registry.setPath(a.id, a.path);
    expect(unchanged.path).toBe(a.path);
  });

  it('throws setPath on an unknown workspace', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    await expect(registry.setPath('does-not-exist', ws.project)).rejects.toThrow(PlannerWorkspaceError);
  });

  it('sets and clears a workspace default model', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Coder');
    expect(row.defaultModelId).toBeNull();

    const updated = registry.setDefaultModelId(row.id, 'gpt-4o');
    expect(updated.defaultModelId).toBe('gpt-4o');
    expect(registry.get(row.id)?.defaultModelId).toBe('gpt-4o');

    const cleared = registry.setDefaultModelId(row.id, null);
    expect(cleared.defaultModelId).toBeNull();
  });

  it('throws setting a default model on an unknown workspace', () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    expect(() => registry.setDefaultModelId('does-not-exist', 'gpt-4o')).toThrow(PlannerWorkspaceError);
  });

  // ---- PA-45: this agent's own persona/capability text ----------------------

  it('starts with no identity prompt, unlike a seeded default', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Coder');
    // Deliberately null, not a generated default — see
    // `PlannerWorkspace.identityPrompt`'s doc comment for why seeding one
    // automatically was rejected in favor of the editor's placeholder text.
    expect(row.identityPrompt).toBeNull();
  });

  it('sets and clears a workspace identity prompt', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Coder');

    const updated = registry.setIdentityPrompt(row.id, 'I am a release-notes specialist.');
    expect(updated.identityPrompt).toBe('I am a release-notes specialist.');
    expect(registry.get(row.id)?.identityPrompt).toBe('I am a release-notes specialist.');

    const cleared = registry.setIdentityPrompt(row.id, null);
    expect(cleared.identityPrompt).toBeNull();
  });

  // ---- PA-96: per-agent live-stream provider ---------------------------------

  it('defaults a new agent to the existing pipeline and switches it per agent', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const a = await registry.create(root, 'Voice');
    const b = await registry.create(root, 'Typing');
    expect(a.liveProvider).toBe('pipeline');
    expect(registry.setLiveProvider(a.id, 'gemini-live').liveProvider).toBe('gemini-live');
    expect(registry.get(a.id)?.liveProvider).toBe('gemini-live');
    expect(registry.get(b.id)?.liveProvider).toBe('pipeline');
    expect(() => registry.setLiveProvider('does-not-exist', 'pipeline')).toThrow(PlannerWorkspaceError);
  });

  it('throws setting an identity prompt on an unknown workspace', () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    expect(() => registry.setIdentityPrompt('does-not-exist', 'hi')).toThrow(PlannerWorkspaceError);
  });

  it('refuses to remove the default workspace', async () => {
    const store = makeStore();
    const registry = new PlannerWorkspaceRegistry(store);
    await registry.ensureDefaultWorkspace(root);
    const [defaultRow] = registry.list();
    expect(() => registry.remove(defaultRow!.id)).toThrow(PlannerWorkspaceError);
    expect(() => registry.remove(defaultRow!.id)).toThrow(/cannot be removed/);
  });

  it('removes a non-default workspace', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Scratch');
    expect(registry.remove(row.id)).toBe(true);
    expect(registry.get(row.id)).toBeUndefined();
  });

  it('renames a workspace without touching its on-disk directory', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Old Name');
    const renamed = registry.rename(row.id, 'New Name');
    expect(renamed.name).toBe('New Name');
    expect(renamed.path).toBe(row.path);
    expect(registry.get(row.id)?.name).toBe('New Name');
    expect(fs.statSync(row.path).isDirectory()).toBe(true);
  });

  it('renaming the default workspace is allowed (unlike removing it)', async () => {
    const store = makeStore();
    const registry = new PlannerWorkspaceRegistry(store);
    await registry.ensureDefaultWorkspace(root);
    const [defaultRow] = registry.list();
    const renamed = registry.rename(defaultRow!.id, 'My Assistant');
    expect(renamed.isDefault).toBe(true);
    expect(renamed.name).toBe('My Assistant');
  });

  it('rejects renaming to an empty name', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Scratch');
    expect(() => registry.rename(row.id, '   ')).toThrow(PlannerWorkspaceError);
  });

  it('rejects renaming an unknown workspace', () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    expect(() => registry.rename('does-not-exist', 'X')).toThrow(PlannerWorkspaceError);
  });

  it('reuses the containment primitive: contains() only matches inside a root', async () => {
    const registry = new PlannerWorkspaceRegistry(makeStore());
    const row = await registry.create(root, 'Sandbox');
    expect(registry.contains(row.path)).toBe(true);
    expect(registry.contains(path.join(row.path, 'nested', 'file.txt'))).toBe(true);
    expect(registry.contains('/etc/passwd')).toBe(false);
  });
});

// ---- HTTP surface -----------------------------------------------------------

describe('planner routes over HTTP', () => {
  let t: TestApp;

  /**
   * PA-29: stands in for a real embedding endpoint for
   * `POST /api/planner/settings/embeddings/test`. PA-31 extends it to also
   * stand in for `web_search`'s/`url_fetch`'s own connection-test routes —
   * one fetch mock scoped to the whole block is enough since nothing else
   * here calls out; a request to anything unexpected throws loudly rather
   * than silently hitting the real network.
   */
  const fetchImpl = (async (input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input.toString();
    if (href.startsWith('https://embeddings-down.example.com/')) {
      throw new Error('simulated network failure: embeddings-down.example.com is unreachable');
    }
    if (href.includes('/embeddings')) {
      return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.startsWith('https://web-search-down.example.com/')) {
      throw new Error('simulated network failure: web-search-down.example.com is unreachable');
    }
    if (href.includes('/v1/search')) {
      return new Response(JSON.stringify({ results: [{ title: 'PocketAgent' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.startsWith('https://url-fetch-down.example.com/')) {
      throw new Error('simulated network failure: url-fetch-down.example.com is unreachable');
    }
    if (href.startsWith('https://firecrawl-v1.example.com/') && href.includes('/v2/scrape')) {
      return new Response(JSON.stringify({ success: false, code: 'NOT_FOUND' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (href.includes('/v2/scrape') || href.includes('/v1/scrape')) {
      return new Response(JSON.stringify({ markdown: '# Example' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch to ${href} in planner.test.ts`);
  }) as unknown as typeof fetch;

  beforeEach(async () => {
    t = await createTestApp(
      { POCKETAGENT_SETTINGS_ENC_KEY: Buffer.alloc(32, 7).toString('base64') },
      undefined,
      undefined,
      undefined,
      fetchImpl,
    );
  });

  afterEach(async () => {
    await t.cleanup();
  });

  const get = (url: string) => t.app.inject({ method: 'GET', url, headers: authHeaders(t.cookie) });
  const post = (url: string, payload?: unknown) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(t.cookie),
      ...(payload !== undefined ? { payload } : {}),
    });
  const patch = (url: string, payload: unknown) =>
    t.app.inject({ method: 'PATCH', url, headers: authHeaders(t.cookie), payload });
  const del = (url: string) => t.app.inject({ method: 'DELETE', url, headers: authHeaders(t.cookie) });

  it('boots with exactly one default workspace already present', async () => {
    const res = await get('/api/planner/workspaces');
    expect(res.statusCode).toBe(200);
    const { workspaces } = res.json();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0].isDefault).toBe(true);
    expect(workspaces[0].name).toBe('Pocket Agent');
  });

  it('requires authentication', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/api/planner/workspaces' });
    expect(res.statusCode).toBe(401);
  });

  it('creates and removes a planner workspace', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Skills' });
    expect(created.statusCode).toBe(201);
    const row = created.json();
    expect(row.name).toBe('Skills');
    expect(row.isDefault).toBe(false);

    const removed = await del(`/api/planner/workspaces/${row.id}`);
    expect(removed.statusCode).toBe(204);

    const list = (await get('/api/planner/workspaces')).json().workspaces;
    expect(list.find((w: { id: string }) => w.id === row.id)).toBeUndefined();
  });

  it('creates a workspace pointed at an existing directory when path is given', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Pointed', path: t.workspaceRoot });
    expect(created.statusCode).toBe(201);
    const row = created.json();
    expect(row.path).toBe(fs.realpathSync(t.workspaceRoot));
  });

  it('400s creating a workspace pointed at a directory that does not exist without createPath', async () => {
    const res = await post('/api/planner/workspaces', {
      name: 'Pointed',
      path: path.join(t.workspaceRoot, 'not-there-yet'),
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates a not-yet-existing directory when createPath is set', async () => {
    const target = path.join(t.workspaceRoot, 'brand-new-agent-dir');
    const created = await post('/api/planner/workspaces', { name: 'Pointed', path: target, createPath: true });
    expect(created.statusCode).toBe(201);
    expect(fs.statSync(created.json().path).isDirectory()).toBe(true);
  });

  it('400s a second agent pointed at the same exact directory', async () => {
    await post('/api/planner/workspaces', { name: 'First', path: t.workspaceRoot });
    const res = await post('/api/planner/workspaces', { name: 'Second', path: t.workspaceRoot });
    expect(res.statusCode).toBe(400);
  });

  // ---- PA-6 round 5: changing an existing agent's directory over HTTP -------

  it("re-points an existing agent's directory over HTTP via PATCH path", async () => {
    const created = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    const originalPath = created.path;
    const another = path.join(t.workspaceRoot, 'agent-new-home');
    fs.mkdirSync(another);

    const res = await patch(`/api/planner/workspaces/${created.id}`, { path: another });
    expect(res.statusCode).toBe(200);
    expect(res.json().path).toBe(fs.realpathSync(another));
    expect(res.json().path).not.toBe(originalPath);
  });

  it('re-points at a not-yet-existing directory over HTTP with createPath', async () => {
    const created = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    const target = path.join(t.workspaceRoot, 'agent-brand-new-home');
    const res = await patch(`/api/planner/workspaces/${created.id}`, { path: target, createPath: true });
    expect(res.statusCode).toBe(200);
    expect(fs.statSync(res.json().path).isDirectory()).toBe(true);
  });

  it('400s re-pointing an agent at a directory that does not exist without createPath', async () => {
    const created = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    const res = await patch(`/api/planner/workspaces/${created.id}`, {
      path: path.join(t.workspaceRoot, 'never-created'),
    });
    expect(res.statusCode).toBe(400);
  });

  it("a plain rename (path omitted) must not touch an agent's directory", async () => {
    const created = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    const renamed = await patch(`/api/planner/workspaces/${created.id}`, { name: 'Coder 2' });
    expect(renamed.json().path).toBe(created.path);
  });

  it('refuses to remove the default workspace over HTTP', async () => {
    const list = (await get('/api/planner/workspaces')).json().workspaces;
    const defaultWorkspace = list.find((w: { isDefault: boolean }) => w.isDefault);
    const res = await del(`/api/planner/workspaces/${defaultWorkspace.id}`);
    expect(res.statusCode).toBe(403);
  });

  it('404s removing an unknown workspace', async () => {
    const res = await del('/api/planner/workspaces/does-not-exist');
    expect(res.statusCode).toBe(404);
  });

  it('renames a workspace over HTTP, including the default one', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Old' });
    const row = created.json();
    const renamed = await patch(`/api/planner/workspaces/${row.id}`, { name: 'New' });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().name).toBe('New');

    const list = (await get('/api/planner/workspaces')).json().workspaces;
    const defaultWorkspace = list.find((w: { isDefault: boolean }) => w.isDefault);
    const renamedDefault = await patch(`/api/planner/workspaces/${defaultWorkspace.id}`, {
      name: 'My Assistant',
    });
    expect(renamedDefault.statusCode).toBe(200);
    expect(renamedDefault.json().name).toBe('My Assistant');
  });

  it('404s renaming an unknown workspace', async () => {
    const res = await patch('/api/planner/workspaces/does-not-exist', { name: 'X' });
    expect(res.statusCode).toBe(404);
  });

  it('rejects renaming to an empty name over HTTP', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Old' });
    const res = await patch(`/api/planner/workspaces/${created.json().id}`, { name: '' });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an empty workspace name', async () => {
    const res = await post('/api/planner/workspaces', { name: '' });
    expect(res.statusCode).toBe(400);
  });

  // ---- PA-6 round 4: real multi-agent — per-agent default model ------------

  it('sets and clears an agent\'s own default model, independent of the global one', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Coder' });
    const row = created.json();
    expect(row.defaultModelId).toBeNull();

    const withModel = await patch(`/api/planner/workspaces/${row.id}`, { defaultModelId: 'gpt-4o' });
    expect(withModel.statusCode).toBe(200);
    expect(withModel.json().defaultModelId).toBe('gpt-4o');

    // A plain rename (defaultModelId omitted) must not clobber it.
    const renamed = await patch(`/api/planner/workspaces/${row.id}`, { name: 'Coder 2' });
    expect(renamed.json().defaultModelId).toBe('gpt-4o');

    // Explicit null clears it.
    const cleared = await patch(`/api/planner/workspaces/${row.id}`, { defaultModelId: null });
    expect(cleared.json().defaultModelId).toBeNull();
  });

  // ---- PA-45: this agent's own identity/capability text over HTTP -----------

  it('sets and clears an agent\'s own identity prompt, independent of a plain rename', async () => {
    const created = await post('/api/planner/workspaces', { name: 'Coder' });
    const row = created.json();
    // Never auto-populated, even for a brand new agent — see
    // `PlannerWorkspace.identityPrompt`'s doc comment.
    expect(row.identityPrompt).toBeNull();

    const withIdentity = await patch(`/api/planner/workspaces/${row.id}`, {
      identityPrompt: 'I am a release-notes specialist for the payments repo.',
    });
    expect(withIdentity.statusCode).toBe(200);
    expect(withIdentity.json().identityPrompt).toBe(
      'I am a release-notes specialist for the payments repo.',
    );

    // A plain rename (identityPrompt omitted) must not clobber it.
    const renamed = await patch(`/api/planner/workspaces/${row.id}`, { name: 'Coder 2' });
    expect(renamed.json().identityPrompt).toBe(
      'I am a release-notes specialist for the payments repo.',
    );

    // Explicit null clears it back to unset.
    const cleared = await patch(`/api/planner/workspaces/${row.id}`, { identityPrompt: null });
    expect(cleared.json().identityPrompt).toBeNull();
  });

  // ---- PA-6 round 4: real multi-agent — per-agent tool subset ---------------

  it("lists every global tool as enabled for a brand new agent", async () => {
    const created = await post('/api/planner/workspaces', { name: 'Restricted' });
    const res = await get(`/api/planner/workspaces/${created.json().id}/tools`);
    expect(res.statusCode).toBe(200);
    const { tools } = res.json();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t: { enabled: boolean }) => t.enabled)).toBe(true);
    expect(tools.some((t: { name: string }) => t.name === 'write_file')).toBe(true);
  });

  it('disables and re-enables one tool for one agent, without affecting another agent', async () => {
    const a = (await post('/api/planner/workspaces', { name: 'A' })).json();
    const b = (await post('/api/planner/workspaces', { name: 'B' })).json();

    const disabled = await post(`/api/planner/workspaces/${a.id}/tools`, {
      toolName: 'write_file',
      enabled: false,
    });
    expect(disabled.statusCode).toBe(200);
    const aTools = disabled.json().tools;
    expect(aTools.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(false);

    const bTools = (await get(`/api/planner/workspaces/${b.id}/tools`)).json().tools;
    expect(bTools.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(true);

    const reenabled = await post(`/api/planner/workspaces/${a.id}/tools`, {
      toolName: 'write_file',
      enabled: true,
    });
    const aToolsAgain = reenabled.json().tools;
    expect(aToolsAgain.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(true);
  });

  it('404s the per-agent tools routes for an unknown workspace or tool name', async () => {
    const res1 = await get('/api/planner/workspaces/does-not-exist/tools');
    expect(res1.statusCode).toBe(404);

    const created = (await post('/api/planner/workspaces', { name: 'X' })).json();
    const res2 = await post(`/api/planner/workspaces/${created.id}/tools`, {
      toolName: 'does_not_exist',
      enabled: false,
    });
    expect(res2.statusCode).toBe(404);
  });

  // ---- PA-6 round 5: global tool enable/disable ------------------------------

  it('lists every tool as enabled globally by default', async () => {
    const { tools } = (await get('/api/planner/tools')).json();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t: { enabled: boolean }) => t.enabled)).toBe(true);
  });

  it('disables and re-enables a tool globally', async () => {
    const disabled = await patch('/api/planner/tools/write_file', { enabled: false });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().tools.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(false);

    const list = (await get('/api/planner/tools')).json().tools;
    expect(list.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(false);

    const reenabled = await patch('/api/planner/tools/write_file', { enabled: true });
    expect(reenabled.json().tools.find((t: { name: string }) => t.name === 'write_file').enabled).toBe(true);
  });

  it('404s disabling an unknown tool globally', async () => {
    const res = await patch('/api/planner/tools/does_not_exist', { enabled: false });
    expect(res.statusCode).toBe(404);
  });

  it("a globally-disabled tool shows as disabled (and disabledGlobally) for every agent, even one that hasn't touched it", async () => {
    await patch('/api/planner/tools/write_file', { enabled: false });
    const ws = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    const tools = (await get(`/api/planner/workspaces/${ws.id}/tools`)).json().tools;
    const writeFile = tools.find((t: { name: string }) => t.name === 'write_file');
    expect(writeFile.enabled).toBe(false);
    expect(writeFile.disabledGlobally).toBe(true);
  });

  it("re-enabling a tool for one agent does not override a global disable", async () => {
    await patch('/api/planner/tools/write_file', { enabled: false });
    const ws = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    // Agent-level "enable" is a no-op state (it was never agent-disabled) —
    // the effective state still follows the global switch.
    const res = await post(`/api/planner/workspaces/${ws.id}/tools`, { toolName: 'write_file', enabled: true });
    const writeFile = res.json().tools.find((t: { name: string }) => t.name === 'write_file');
    expect(writeFile.enabled).toBe(false);
    expect(writeFile.disabledGlobally).toBe(true);
  });

  it('lists no models by default, then CRUDs them in sort order', async () => {
    expect((await get('/api/planner/models')).json().models).toEqual([]);

    const first = await post('/api/planner/models', { modelId: 'gpt-4o-mini', label: 'Fast' });
    expect(first.statusCode).toBe(201);
    const second = await post('/api/planner/models', { modelId: 'gpt-4o', label: 'Capable' });
    expect(second.statusCode).toBe(201);

    const list = (await get('/api/planner/models')).json().models;
    expect(list.map((m: { label: string }) => m.label)).toEqual(['Fast', 'Capable']);

    const removed = await del(`/api/planner/models/${first.json().id}`);
    expect(removed.statusCode).toBe(204);
    expect((await get('/api/planner/models')).json().models).toHaveLength(1);
  });

  it('updates a model label via PATCH /api/planner/models/:id (PA-129)', async () => {
    const created = (await post('/api/planner/models', { modelId: 'gpt-4o-mini', label: 'Fst' })).json();

    const updated = await patch(`/api/planner/models/${created.id}`, { label: 'Fast' });
    expect(updated.statusCode).toBe(200);

    const list = (await get('/api/planner/models')).json().models;
    expect(list.find((m: { id: string }) => m.id === created.id)?.label).toBe('Fast');

    const emptyLabel = await patch(`/api/planner/models/${created.id}`, { label: '' });
    expect(emptyLabel.statusCode).toBe(400);
  });

  // ---- PA-6 round 7: emptying the model catalog -----------------------------

  it('deletes every model at once', async () => {
    await post('/api/planner/models', { modelId: 'gpt-4o', label: 'Capable' });
    await post('/api/planner/models', { modelId: 'gpt-4o-mini', label: 'Fast' });
    expect((await get('/api/planner/models')).json().models).toHaveLength(2);

    const res = await del('/api/planner/models');
    expect(res.statusCode).toBe(204);
    expect((await get('/api/planner/models')).json().models).toEqual([]);
  });

  it('delete-all is a no-op on an already-empty catalog', async () => {
    const res = await del('/api/planner/models');
    expect(res.statusCode).toBe(204);
    expect((await get('/api/planner/models')).json().models).toEqual([]);
  });

  it("delete-all leaves an agent's default model and a chat's own model alone", async () => {
    // Neither column has an FK to `planner_models` (see the store's own doc
    // comment) — emptying the catalog must not cascade into either.
    const model = (await post('/api/planner/models', { modelId: 'gpt-4o', label: 'Capable' })).json();
    const ws = (await post('/api/planner/workspaces', { name: 'Coder' })).json();
    await patch(`/api/planner/workspaces/${ws.id}`, { defaultModelId: model.modelId });
    const chat = (await post('/api/planner/chats', { workspaceId: ws.id })).json();
    expect(chat.lastModelId).toBe('gpt-4o');

    expect((await del('/api/planner/models')).statusCode).toBe(204);

    const agents = (await get('/api/planner/workspaces')).json().workspaces;
    expect(agents.find((w: { id: string }) => w.id === ws.id).defaultModelId).toBe('gpt-4o');
    const chats = (await get('/api/planner/chats')).json().chats;
    expect(chats.find((c: { id: string }) => c.id === chat.id).lastModelId).toBe('gpt-4o');
  });

  it('GET /api/planner/chats/:id returns chat by id or 404', async () => {
    const chat = (await post('/api/planner/chats', { title: 'Test Chat' })).json();
    const fetched = (await get(`/api/planner/chats/${chat.id}`)).json();
    expect(fetched.id).toBe(chat.id);
    expect(fetched.title).toBe('Test Chat');

    const notFound = await get('/api/planner/chats/non-existent-id');
    expect(notFound.statusCode).toBe(404);
  });

  it('settings default to unconfigured, off, and no remembered model', async () => {
    const res = await get('/api/planner/settings');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      baseUrl: null,
      hasApiKey: false,
      yoloEnabled: false,
      lastModelId: null,
      embeddingBaseUrl: null,
      embeddingHasApiKey: false,
      embeddingModelId: null,
      webSearchEnabled: false,
      webSearchBaseUrl: null,
      webSearchHasApiKey: false,
      urlFetchEnabled: false,
      urlFetchBaseUrl: null,
      urlFetchHasApiKey: false,
      // PA-37 follow-up: absence means on — see `PLANNER_MCP_ENABLED_KEY`'s
      // own doc comment for why this defaults the other way from
      // webSearch/urlFetch above.
      mcpEnabled: true,
      // PA-45: global "me"/"tools" context, unset until an operator writes
      // one.
      meInstruction: null,
      toolsInstruction: null,
      titleModelId: null,
      handwritingModelId: null,
      stickerImageModelId: null,
      embeddingModelRowId: null,
      voiceSttModelId: null,
      noteDictationSttModelId: null,
      noteDictationLanguage: '',
      noteDictationCleanupMode: 'off',
      voiceTtsModelId: null,
      geminiLiveModelId: null,
      autocompleteModelId: null,
      autocompleteModelLatencyMs: null,
      autocompleteRequestType: 'auto',
      autocompleteEffectiveMode: null,
      autocompleteDetectionReason: null,
      autocompleteLogText: false,
      autocompleteContextLevel: 'basic',
      noteAutocompleteMode: 'off',
      noteAutocompleteContextLevel: 'basic',
      transcriptSearchIndexMode: 'keyword',
      transcriptSearchEmbeddingMaxAgeDays: null,
      // Starter chips read as the built-in list until one is saved.
      starterPrompts: DEFAULT_PLANNER_STARTER_PROMPTS,
      // Was a hardcoded `MAX_TOOL_ITERATIONS = 8` in `chats.ts`; now a
      // configurable setting (default 20) — see
      // `PlannerSettingsDto.maxToolIterations`'s doc comment.
      maxToolIterations: 20,
      // PA-74: configurable spawn cap per turn (default 3).
      maxSubagentSpawnsPerTurn: 3,
      // PA-95: configurable command timeout in seconds (default 300).
      commandTimeoutSeconds: 300,
      // PA-121: LLM stream idle timeout, and context compaction (on).
      llmIdleTimeoutSeconds: 300,
      compactionEnabled: true,
      compactionReserveTokens: 16384,
      compactionKeepRecentTokens: 20000,
      attachmentInlineTextMaxBytes: 32768,
      attachmentInlineExtractMaxTokens: 8000,
    });
  });

  it('PATCH updates the PA-121 loop settings and persists them', async () => {
    const res = await patch('/api/planner/settings', {
      llmIdleTimeoutSeconds: 0,
      compactionEnabled: false,
      compactionReserveTokens: 8192,
      compactionKeepRecentTokens: 4096,
    });
    expect(res.statusCode).toBe(200);
    expect((await get('/api/planner/settings')).json()).toMatchObject({
      llmIdleTimeoutSeconds: 0,
      compactionEnabled: false,
      compactionReserveTokens: 8192,
      compactionKeepRecentTokens: 4096,
    });
    expect((await patch('/api/planner/settings', { compactionReserveTokens: 10 })).statusCode).toBe(400);
  });

  it('PATCH updates commandTimeoutSeconds and persists it', async () => {
    const res = await patch('/api/planner/settings', { commandTimeoutSeconds: 600 });
    expect(res.statusCode).toBe(200);
    expect(res.json().commandTimeoutSeconds).toBe(600);
    expect((await get('/api/planner/settings')).json().commandTimeoutSeconds).toBe(600);
  });

  // ---- PA-31: the web_search/url_fetch tool providers' own settings ------

  it('PATCH updates the web_search and url_fetch provider settings independently of each other and of chat/embedding settings, without ever echoing a key back', async () => {
    await patch('/api/planner/settings', { baseUrl: 'https://chat.example.com/v1', apiKey: 'sk-chat-secret' });
    const res = await patch('/api/planner/settings', {
      webSearchEnabled: true,
      webSearchBaseUrl: 'https://omniroute.example.com',
      webSearchApiKey: 'sk-web-search-secret',
      urlFetchEnabled: true,
      urlFetchBaseUrl: 'https://firecrawl.example.com',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.baseUrl).toBe('https://chat.example.com/v1');
    expect(body.webSearchEnabled).toBe(true);
    expect(body.webSearchBaseUrl).toBe('https://omniroute.example.com');
    expect(body.webSearchHasApiKey).toBe(true);
    expect(body.urlFetchEnabled).toBe(true);
    expect(body.urlFetchBaseUrl).toBe('https://firecrawl.example.com');
    // Firecrawl-style: no key configured for this one at all.
    expect(body.urlFetchHasApiKey).toBe(false);
    expect(body).not.toHaveProperty('webSearchApiKey');
    expect(body).not.toHaveProperty('urlFetchApiKey');
    expect(JSON.stringify(body)).not.toContain('sk-web-search-secret');
    expect(JSON.stringify(body)).not.toContain('sk-chat-secret');
  });

  it('an omitted webSearchApiKey/urlFetchApiKey on PATCH leaves the stored keys untouched', async () => {
    await patch('/api/planner/settings', { webSearchApiKey: 'sk-web-search-first' });
    await patch('/api/planner/settings', { webSearchEnabled: true });
    expect((await get('/api/planner/settings')).json().webSearchHasApiKey).toBe(true);
  });

  it('webSearchApiKey/urlFetchApiKey: "" clears a stored key', async () => {
    await patch('/api/planner/settings', { webSearchApiKey: 'sk-web-search-first' });
    await patch('/api/planner/settings', { webSearchApiKey: '' });
    expect((await get('/api/planner/settings')).json().webSearchHasApiKey).toBe(false);
  });

  it('there is no reveal route for the web_search/url_fetch keys, unlike the chat/embedding keys', async () => {
    await patch('/api/planner/settings', { webSearchApiKey: 'sk-web-search-secret' });
    expect((await post('/api/planner/settings/web-search-api-key/reveal')).statusCode).toBe(404);
    expect((await post('/api/planner/settings/url-fetch-api-key/reveal')).statusCode).toBe(404);
  });

  // ---- PA-45: the global "me"/"tools" context instructions ------------------

  it('PATCH sets and clears the global me/tools instructions, independently of every other setting', async () => {
    await patch('/api/planner/settings', { baseUrl: 'https://chat.example.com/v1' });
    const res = await patch('/api/planner/settings', {
      meInstruction: 'My name is Stone, email stone@example.com, Jira username stoneshi.',
      toolsInstruction: 'SSH key at ~/.ssh/deploy_key. BAMBOO_TOKEN is the Bamboo CI token.',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.baseUrl).toBe('https://chat.example.com/v1');
    expect(body.meInstruction).toBe('My name is Stone, email stone@example.com, Jira username stoneshi.');
    expect(body.toolsInstruction).toBe('SSH key at ~/.ssh/deploy_key. BAMBOO_TOKEN is the Bamboo CI token.');

    // A plain rename of an unrelated setting (baseUrl) must not clobber it.
    const untouched = await patch('/api/planner/settings', { baseUrl: 'https://chat.example.com/v2' });
    expect(untouched.json().meInstruction).toBe(
      'My name is Stone, email stone@example.com, Jira username stoneshi.',
    );

    // Explicit null clears each back to unset, independently.
    const clearedMe = await patch('/api/planner/settings', { meInstruction: null });
    expect(clearedMe.json().meInstruction).toBeNull();
    expect(clearedMe.json().toolsInstruction).toBe(
      'SSH key at ~/.ssh/deploy_key. BAMBOO_TOKEN is the Bamboo CI token.',
    );
    const clearedTools = await patch('/api/planner/settings', { toolsInstruction: null });
    expect(clearedTools.json().toolsInstruction).toBeNull();
  });

  // ---- PA-29: the embedding provider's own settings ----------------------

  it('PATCH updates embedding settings independently of the chat settings, without ever echoing the embedding key back', async () => {
    await patch('/api/planner/settings', { baseUrl: 'https://chat.example.com/v1', apiKey: 'sk-chat-secret' });
    const res = await patch('/api/planner/settings', {
      embeddingBaseUrl: 'https://embeddings.example.com/v1',
      embeddingApiKey: 'sk-embed-secret',
      embeddingModelId: 'text-embedding-3-small',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // The chat settings, set in the PATCH above, are untouched by this one.
    expect(body.baseUrl).toBe('https://chat.example.com/v1');
    expect(body.hasApiKey).toBe(true);
    expect(body.embeddingBaseUrl).toBe('https://embeddings.example.com/v1');
    expect(body.embeddingHasApiKey).toBe(true);
    expect(body.embeddingModelId).toBe('text-embedding-3-small');
    expect(body).not.toHaveProperty('embeddingApiKey');
    expect(JSON.stringify(body)).not.toContain('sk-embed-secret');
    expect(JSON.stringify(body)).not.toContain('sk-chat-secret');
  });

  it('an omitted embeddingApiKey on PATCH leaves the stored embedding key untouched', async () => {
    await patch('/api/planner/settings', { embeddingApiKey: 'sk-embed-first' });
    await patch('/api/planner/settings', { embeddingModelId: 'text-embedding-3-small' });
    const revealed = await post('/api/planner/settings/embedding-api-key/reveal');
    expect(revealed.json().apiKey).toBe('sk-embed-first');
  });

  it('an empty-string embeddingApiKey on PATCH clears it', async () => {
    await patch('/api/planner/settings', { embeddingApiKey: 'sk-embed-first' });
    await patch('/api/planner/settings', { embeddingApiKey: '' });
    expect((await get('/api/planner/settings')).json().embeddingHasApiKey).toBe(false);
    const revealed = await post('/api/planner/settings/embedding-api-key/reveal');
    expect(revealed.statusCode).toBe(404);
  });

  it('reveals the exact configured embedding API key', async () => {
    await patch('/api/planner/settings', { embeddingApiKey: 'sk-embed-reveal-me' });
    const res = await post('/api/planner/settings/embedding-api-key/reveal');
    expect(res.statusCode).toBe(200);
    expect(res.json().apiKey).toBe('sk-embed-reveal-me');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('404s revealing the embedding key when none is configured', async () => {
    const res = await post('/api/planner/settings/embedding-api-key/reveal');
    expect(res.statusCode).toBe(404);
  });

  it('embeddingModelId: null clears a previously configured model id', async () => {
    await patch('/api/planner/settings', { embeddingModelId: 'text-embedding-3-small' });
    const res = await patch('/api/planner/settings', { embeddingModelId: null });
    expect(res.json().embeddingModelId).toBeNull();
  });

  it('POST .../embeddings/test reports ok: false without configuration, rather than erroring', async () => {
    const res = await post('/api/planner/settings/embeddings/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.dims).toBe(0);
  });

  it('POST .../embeddings/test reports ok: true with dims and latency on a successful round trip', async () => {
    await patch('/api/planner/settings', {
      embeddingBaseUrl: 'https://embeddings.example.com/v1',
      embeddingModelId: 'text-embedding-3-small',
    });
    const res = await post('/api/planner/settings/embeddings/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.dims).toBeGreaterThan(0);
    expect(typeof body.latencyMs).toBe('number');
  });

  it('POST .../embeddings/test surfaces a transport/response failure as ok: false, never a 5xx', async () => {
    await patch('/api/planner/settings', {
      embeddingBaseUrl: 'https://embeddings-down.example.com/v1',
      embeddingModelId: 'text-embedding-3-small',
    });
    const res = await post('/api/planner/settings/embeddings/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message.length).toBeGreaterThan(0);
  });

  // ---- PA-31: web_search/url_fetch's own connection tests -----------------

  it('POST .../web-search/test reports ok: false when not configured, rather than calling out', async () => {
    const res = await post('/api/planner/settings/web-search/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toMatch(/not configured/);
  });

  it('POST .../web-search/test reports ok: false when a base URL is set but the tool is not enabled', async () => {
    await patch('/api/planner/settings', { webSearchBaseUrl: 'https://omniroute.example.com' });
    const res = await post('/api/planner/settings/web-search/test');
    expect(res.json().ok).toBe(false);
  });

  it('POST .../web-search/test reports ok: true with latency on a successful round trip', async () => {
    await patch('/api/planner/settings', {
      webSearchEnabled: true,
      webSearchBaseUrl: 'https://omniroute.example.com',
    });
    const res = await post('/api/planner/settings/web-search/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.latencyMs).toBe('number');
  });

  it('POST .../web-search/test surfaces a transport failure as ok: false, never a 5xx', async () => {
    await patch('/api/planner/settings', {
      webSearchEnabled: true,
      webSearchBaseUrl: 'https://web-search-down.example.com',
    });
    const res = await post('/api/planner/settings/web-search/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('POST .../url-fetch/test reports ok: false when not configured, rather than calling out', async () => {
    const res = await post('/api/planner/settings/url-fetch/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message).toMatch(/not configured/);
  });

  it('POST .../url-fetch/test reports ok: true with latency on a successful round trip, with no API key required', async () => {
    await patch('/api/planner/settings', {
      urlFetchEnabled: true,
      urlFetchBaseUrl: 'https://firecrawl.example.com',
    });
    const res = await post('/api/planner/settings/url-fetch/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.latencyMs).toBe('number');
  });

  it('POST .../url-fetch/test falls back to /v1/scrape when /v2/scrape returns 404', async () => {
    await patch('/api/planner/settings', {
      urlFetchEnabled: true,
      urlFetchBaseUrl: 'https://firecrawl-v1.example.com',
    });
    const res = await post('/api/planner/settings/url-fetch/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.latencyMs).toBe('number');
  });

  it('POST .../url-fetch/test surfaces a transport failure as ok: false, never a 5xx', async () => {
    await patch('/api/planner/settings', {
      urlFetchEnabled: true,
      urlFetchBaseUrl: 'https://url-fetch-down.example.com',
    });
    const res = await post('/api/planner/settings/url-fetch/test');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('PATCH updates settings without ever echoing the API key back', async () => {
    const res = await patch('/api/planner/settings', {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-super-secret',
      yoloEnabled: true,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.baseUrl).toBe('https://api.example.com/v1');
    expect(body.hasApiKey).toBe(true);
    expect(body.yoloEnabled).toBe(true);
    expect(body).not.toHaveProperty('apiKey');
    expect(JSON.stringify(body)).not.toContain('sk-super-secret');
  });

  it('an omitted apiKey on PATCH leaves the stored key untouched', async () => {
    await patch('/api/planner/settings', { apiKey: 'sk-first' });
    await patch('/api/planner/settings', { yoloEnabled: true });
    expect((await get('/api/planner/settings')).json().hasApiKey).toBe(true);
    const providers = (await get('/api/planner/providers')).json().providers;
    expect(providers[0]?.hasApiKey).toBe(true);
  });

  it('an empty-string apiKey on PATCH clears it', async () => {
    await patch('/api/planner/settings', { apiKey: 'sk-first' });
    await patch('/api/planner/settings', { apiKey: '' });
    expect((await get('/api/planner/settings')).json().hasApiKey).toBe(false);
    const providers = (await get('/api/planner/providers')).json().providers;
    expect(providers[0]?.hasApiKey).toBe(false);
  });

  it('404s POST /api/planner/settings/api-key/reveal (PA-148: provider keys are write-only)', async () => {
    await patch('/api/planner/settings', { apiKey: 'sk-reveal-me' });
    const res = await post('/api/planner/settings/api-key/reveal');
    expect(res.statusCode).toBe(404);
  });

  // ---- PA-6 phase 5: the tool catalog and remembered-decision management ----

  it('lists the tool catalog with its read-only flags', async () => {
    const res = await get('/api/planner/tools');
    expect(res.statusCode).toBe(200);
    const { tools } = res.json();
    const byName = Object.fromEntries(tools.map((t: { name: string; readOnly: boolean }) => [t.name, t.readOnly]));
    expect(byName.list_workspaces).toBe(true);
    expect(byName.exec_command).toBe(false);
  });

  // PA-37 round three (prod bug report: an agent with MCP fully configured
  // and enabled still had no MCP tools at all). Root cause: `list_mcp_tools`/
  // `call_mcp_tool` were plain catalog rows, individually toggleable through
  // this same endpoint with no indication they were MCP-related — silently
  // reintroducing the exact per-tool footgun the earlier PA-37 follow-up
  // asked to remove. Both are now excluded from this catalog entirely, so
  // there is no checkbox anywhere that could silently disable all of MCP.
  it('excludes the MCP meta-tools from the global and per-agent tool catalogs, and refuses to toggle them', async () => {
    const globalTools = (await get('/api/planner/tools')).json().tools as { name: string }[];
    expect(globalTools.map((t) => t.name)).not.toContain('list_mcp_tools');
    expect(globalTools.map((t) => t.name)).not.toContain('call_mcp_tool');

    const workspaceId = (await get('/api/planner/workspaces')).json().workspaces[0].id as string;
    const agentTools = (await get(`/api/planner/workspaces/${workspaceId}/tools`)).json().tools as { name: string }[];
    expect(agentTools.map((t) => t.name)).not.toContain('list_mcp_tools');
    expect(agentTools.map((t) => t.name)).not.toContain('call_mcp_tool');

    const patched = await patch('/api/planner/tools/list_mcp_tools', { enabled: false });
    expect(patched.statusCode).toBe(404);
  });

  it('has no remembered decisions by default', async () => {
    const res = await get('/api/planner/tool-approvals');
    expect(res.json().approvals).toEqual([]);
  });

  it('creates, lists, and deletes a global remembered decision', async () => {
    const created = await post('/api/planner/tool-approvals', {
      scope: 'global',
      toolName: 'exec_command',
      decision: 'deny',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      scope: 'global',
      workspaceId: null,
      toolName: 'exec_command',
      decision: 'deny',
    });

    const list = (await get('/api/planner/tool-approvals')).json().approvals;
    expect(list).toHaveLength(1);

    const removed = await del(`/api/planner/tool-approvals/${created.json().id}`);
    expect(removed.statusCode).toBe(204);
    expect((await get('/api/planner/tool-approvals')).json().approvals).toEqual([]);
  });

  it('creates a workspace-scoped decision only for a real workspace', async () => {
    const ws = (await post('/api/planner/workspaces', { name: 'Scoped' })).json();
    const created = await post('/api/planner/tool-approvals', {
      scope: 'workspace',
      workspaceId: ws.id,
      toolName: 'mkdir',
      decision: 'allow',
    });
    expect(created.statusCode).toBe(201);

    const missingWorkspace = await post('/api/planner/tool-approvals', {
      scope: 'workspace',
      toolName: 'mkdir',
      decision: 'allow',
    });
    expect(missingWorkspace.statusCode).toBe(400);

    const unknownWorkspace = await post('/api/planner/tool-approvals', {
      scope: 'workspace',
      workspaceId: 'does-not-exist',
      toolName: 'mkdir',
      decision: 'allow',
    });
    expect(unknownWorkspace.statusCode).toBe(404);
  });

  it('setting a decision twice for the same scope/tool replaces it, not duplicates it', async () => {
    await post('/api/planner/tool-approvals', { scope: 'global', toolName: 'rmdir', decision: 'allow' });
    await post('/api/planner/tool-approvals', { scope: 'global', toolName: 'rmdir', decision: 'deny' });
    const list = (await get('/api/planner/tool-approvals')).json().approvals;
    expect(list).toHaveLength(1);
    expect(list[0].decision).toBe('deny');
  });

  it('falls back between bash and exec_command for remembered approvals', async () => {
    expect(resolveApprovalStatus(t.context.db, 'bash', null)).toBeNull();
    expect(resolveApprovalStatus(t.context.db, 'exec_command', null)).toBeNull();

    await post('/api/planner/tool-approvals', {
      scope: 'global',
      toolName: 'exec_command',
      decision: 'allow',
    });

    expect(resolveApprovalStatus(t.context.db, 'bash', null)).toBe('allow');
    expect(resolveApprovalStatus(t.context.db, 'exec_command', null)).toBe('allow');
  });

  it('404s deleting an unknown remembered decision', async () => {
    const res = await del('/api/planner/tool-approvals/does-not-exist');
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /api/planner/chats/:id/subagents (PA-75)', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await createTestApp();
  });
  afterEach(async () => {
    await t.cleanup();
  });

  it('returns empty list when no subagents exist for chat', async () => {
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: {},
      })
    ).json();

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${chat.id}/subagents`,
      headers: authHeaders(t.cookie),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ subagents: [], plannerChats: [] });
  });

  it('returns subagents associated with this planner chat id', async () => {
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: {},
      })
    ).json();

    // Create a subagent session pointing to this chat
    const session = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'Subagent Session',
      plannerChatId: chat.id,
    });

    // Create a subagent planner chat pointing to this chat
    const childChat = t.context.plannerChats.create({
      parentChatId: chat.id,
      title: 'Child Planner Chat',
    });

    // Create another session without planner chat
    await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 0,
      rows: 0,
      transport: 'structured',
      title: 'Other Session',
    });

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${chat.id}/subagents`,
      headers: authHeaders(t.cookie),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.subagents).toHaveLength(1);
    expect(body.subagents[0].id).toBe(session.id);
    expect(body.subagents[0].plannerChatId).toBe(chat.id);
    expect(body.plannerChats).toHaveLength(1);
    expect(body.plannerChats[0].id).toBe(childChat.id);
    expect(body.plannerChats[0].parentChatId).toBe(chat.id);
  });

  it('excludes removed subagents from subagents list', async () => {
    const chat = (
      await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { title: 'Parent Chat' },
      })
    ).json();

    const session = await t.context.sessions.create({
      agent: 'claude',
      cwd: t.projectDir,
      cols: 80,
      rows: 24,
      transport: 'structured',
      title: 'Coding Subagent',
      plannerChatId: chat.id,
    });

    // Stop and remove the session
    await t.app.inject({
      method: 'DELETE',
      url: `/api/sessions/${session.id}`,
      headers: authHeaders(t.cookie),
    });
    await t.app.inject({
      method: 'POST',
      url: '/api/chats/remove',
      headers: authHeaders(t.cookie),
      payload: { sessionId: session.id },
    });

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/planner/chats/${chat.id}/subagents`,
      headers: authHeaders(t.cookie),
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().subagents).toHaveLength(0);
  });
});

