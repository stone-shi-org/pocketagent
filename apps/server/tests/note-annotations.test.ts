import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANNOTATION_TOMBSTONE_RETENTION_MS,
  annotationInkDirRelPath,
  annotationInkStrokeRelPath,
  annotationSidecarRelPath,
  generateUlid,
  MAX_ANNOTATIONS_PER_NOTE,
  MCP_SCOPES,
  NoteAnnotationDeleteResponse,
  NoteAnnotationMutationResponse,
  NoteAnnotationsAllResponse,
  NoteAnnotationsBatchMutationResponse,
  NoteAnnotationsListResponse,
  serializeAnnotationInkData,
  serializeAnnotationSidecar,
  type NoteAnnotation,
  type NoteAnnotationInkData,
  type NoteVaultEvent,
  type NoteVaultInfo,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import {
  findPlannerTool,
  TOOL_INTEGRATION_DISABLED,
  type PlannerToolDeps,
} from '../src/planner/tools.js';
import { authHeaders, createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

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

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeSampleAnnotation(overrides: Partial<NoteAnnotation> = {}): NoteAnnotation {
  return {
    id: generateUlid(),
    kind: 'highlight',
    anchorType: 'text',
    color: 'yellow',
    calloutStyle: null,
    displayMode: 'popover',
    matchAll: false,
    title: null,
    body: '',
    quote: { exact: 'consistent hashing', prefix: '', suffix: '' },
    startOffset: 0,
    endOffset: 18,
    headingAnchor: null,
    targetRef: null,
    source: 'user',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

interface SseClient {
  events: NoteVaultEvent[];
  waitFor: <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => void;
}

async function openVaultSse(baseUrl: string, cookie: string, vaultId: string): Promise<SseClient> {
  const ac = new AbortController();
  const events: NoteVaultEvent[] = [];
  const waiters: Array<() => void> = [];
  const notify = (): void => {
    for (const fn of [...waiters]) fn();
  };

  const response = await fetch(`${baseUrl}/api/notes/vaults/${encodeURIComponent(vaultId)}/events`, {
    method: 'GET',
    headers: { cookie, accept: 'text/event-stream' },
    signal: ac.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 2);
          if (frame.length > 0 && !frame.startsWith(':')) {
            const payload = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
            try {
              events.push(JSON.parse(payload) as NoteVaultEvent);
              notify();
            } catch {
              // ignore
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Closed via abort.
    }
  })();

  return {
    events,
    waitFor<T extends NoteVaultEvent = NoteVaultEvent>(
      predicate: (evt: NoteVaultEvent) => evt is T,
      timeoutMs = 5_000,
    ): Promise<T> {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(check);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for SSE event (saw: ${events.map((e) => e.type).join(', ')})`));
        }, timeoutMs);
        const check = (): void => {
          const match = events.find(predicate);
          if (match) {
            clearTimeout(timer);
            const idx = waiters.indexOf(check);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(match);
          }
        };
        waiters.push(check);
      });
    },
    close(): void {
      ac.abort();
      void pump;
    },
  };
}

describe('PA-281: Notes annotations store, routes, lifecycle, watcher & sidecar auto-merge', () => {
  const tempDirs: string[] = [];
  let t: TestApp | null = null;

  afterEach(async () => {
    if (t) {
      await t.cleanup();
      t = null;
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createVaultWithNotes(
    notes: Record<string, string>,
    opts?: { enableWatchers?: boolean; debounceMs?: number },
  ): Promise<{ app: TestApp; vault: NoteVaultInfo; rootsDir: string }> {
    const rootsDir = makeTempDir('pa281-roots-');
    tempDirs.push(rootsDir);
    t = await createTestApp({
      workspaceRoots: [rootsDir],
      enableDocWorkspaceWatchers: opts?.enableWatchers ?? false,
      enableNotesSync: false,
      ...(opts?.debounceMs !== undefined
        ? { docWorkspaceWatcherOptions: { debounceMs: opts.debounceMs, maxWaitMs: opts.debounceMs * 2 } }
        : {}),
    });

    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'new', name: 'Study Vault', parentDir: rootsDir, folderName: 'study-vault' },
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json() as NoteVaultInfo;

    for (const [rel, content] of Object.entries(notes)) {
      const abs = path.join(vault.path, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Initial notes']);

    return { app: t, vault, rootsDir };
  }

  it('supports CRUD, tombstones, derived index listing, baseVersion conflicts, caps, invalid/newer-version protection, and Undo this turn', async () => {
    const initialMd = '# Distributed Systems\n\nConsistent hashing distributes keys evenly across nodes.\n';
    const { app, vault } = await createVaultWithNotes({
      'Topics/Distributed.md': initialMd,
      'Assets/diagram.png': 'not-markdown',
    });

    // 1. Initial GET returns empty ok state with version: null and Cache-Control: no-store.
    const emptyRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/Distributed.md')}`,
      headers: authHeaders(app.cookie),
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    const emptyBody = NoteAnnotationsListResponse.parse(emptyRes.json());
    expect(emptyBody).toEqual({
      path: 'Topics/Distributed.md',
      annotations: [],
      version: null,
      state: 'ok',
    });

    // Rejects non-Markdown files & missing files.
    const pngRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Assets/diagram.png')}`,
      headers: authHeaders(app.cookie),
    });
    expect(pngRes.statusCode).toBe(400);

    const missingRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('DoesNotExist.md')}`,
      headers: authHeaders(app.cookie),
    });
    expect(missingRes.statusCode).toBe(404);

    // PA-285: ink annotations require valid inkData (missing inkData -> 400).
    const invalidInkRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'diagram.png#0',
      },
    });
    expect(invalidInkRes.statusCode).toBe(400);
    expect(invalidInkRes.json().error.code).toBe('bad_request');

    // 2. Create a callout annotation.
    const createRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: null,
        kind: 'callout',
        color: 'blue',
        displayMode: 'inline',
        matchAll: true,
        title: 'Consistent Hashing',
        body: 'Maps both keys and nodes onto a hash ring.',
        quote: { exact: 'Consistent hashing', prefix: '\n\n', suffix: ' distributes' },
        startOffset: 23,
        endOffset: 41,
        headingAnchor: 'distributed-systems',
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.headers['cache-control']).toBe('no-store');
    const created = NoteAnnotationMutationResponse.parse(createRes.json());
    expect(created.annotation.calloutStyle).toBe('definition');
    expect(created.annotation.displayMode).toBe('inline');
    expect(created.annotation.matchAll).toBe(true);

    // Note Markdown bytes are strictly untouched!
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Distributed.md'), 'utf8')).toBe(initialMd);

    // Sidecar file exists at <vault>/.annotations/Topics/Distributed.md.json and is byte-stable.
    const sidecarAbs = path.join(vault.path, ...annotationSidecarRelPath('Topics/Distributed.md').split('/'));
    const rawSidecar = fs.readFileSync(sidecarAbs, 'utf8');
    expect(rawSidecar).toBe(
      serializeAnnotationSidecar({
        version: 1,
        note: 'Topics/Distributed.md',
        annotations: [created.annotation],
      }),
    );

    // 3. Stale baseVersion -> 409 version_conflict (both null on existing and stale hash).
    const conflictNullRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: null,
        kind: 'highlight',
        quote: { exact: 'distributes keys' },
      },
    });
    expect(conflictNullRes.statusCode).toBe(409);
    expect(conflictNullRes.json().error.code).toBe('version_conflict');
    expect(conflictNullRes.json().error.currentVersion).toBe(created.version);

    // 4. PATCH updates annotation and coerces kind-dependent fields.
    const patchRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: created.version,
        kind: 'remark',
        body: 'Updated remark body',
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = NoteAnnotationMutationResponse.parse(patchRes.json());
    expect(patched.annotation.kind).toBe('remark');
    expect(patched.annotation.calloutStyle).toBeNull();
    expect(patched.annotation.displayMode).toBe('popover');
    expect(patched.annotation.matchAll).toBe(false);

    // Stale PATCH with old version -> 409 version_conflict.
    const stalePatch = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: created.version,
        color: 'pink',
      },
    });
    expect(stalePatch.statusCode).toBe(409);
    expect(stalePatch.json().error.code).toBe('version_conflict');

    // 5. Cross-note derived index (`?all=1&kind=remark&limit=10`).
    const allRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?all=1&kind=remark&limit=10`,
      headers: authHeaders(app.cookie),
    });
    expect(allRes.statusCode).toBe(200);
    const allParsed = NoteAnnotationsAllResponse.parse(allRes.json());
    expect(allParsed.annotations).toHaveLength(1);
    expect(allParsed.annotations[0]!.notePath).toBe('Topics/Distributed.md');
    expect(allParsed.annotations[0]!.id).toBe(created.annotation.id);

    // 6. Agent-turn mutation recorded in `doc_file_versions` is undone by `docWorkspaces.undoTurn`.
    const turnId = 'turn-ann-undo-1';
    const agentCreate = await app.context.noteAnnotations.create(
      vault.id,
      {
        path: 'Topics/Distributed.md',
        baseVersion: patched.version,
        kind: 'highlight',
        color: 'green',
        quote: { exact: 'distributes keys' },
        source: 'agent',
      },
      { actor: { actor: 'agent:chat-1', chatId: 'chat-1', turnId, toolUseId: 'tu-1' } },
    );
    expect(
      app.context.noteAnnotations.listForNote(vault.id, 'Topics/Distributed.md').annotations,
    ).toHaveLength(2);

    const undoTurnRes = await app.context.docWorkspaces.undoTurn('chat-1', turnId);
    expect(undoTurnRes.ok).toBe(true);
    const afterUndo = app.context.noteAnnotations.listForNote(vault.id, 'Topics/Distributed.md');
    expect(afterUndo.annotations).toHaveLength(1);
    expect(afterUndo.annotations[0]!.id).toBe(created.annotation.id);
    expect(afterUndo.version).toBe(patched.version);
    void agentCreate;

    // 7. DELETE writes a tombstone (not removal from sidecar JSON) and hides from GET.
    const delRes = await app.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}?path=${encodeURIComponent('Topics/Distributed.md')}&baseVersion=${encodeURIComponent(afterUndo.version!)}`,
      headers: authHeaders(app.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    const deleted = NoteAnnotationDeleteResponse.parse(delRes.json());
    expect(deleted.ok).toBe(true);

    const afterDelList = NoteAnnotationsListResponse.parse(
      (
        await app.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/Distributed.md')}`,
          headers: authHeaders(app.cookie),
        })
      ).json(),
    );
    expect(afterDelList.annotations).toEqual([]);
    const onDiskAfterDel = JSON.parse(fs.readFileSync(sidecarAbs, 'utf8')) as {
      annotations: NoteAnnotation[];
    };
    expect(onDiskAfterDel.annotations).toHaveLength(1);
    expect(onDiskAfterDel.annotations[0]!.deleted).toBe(true);

    // 8. Tombstones older than 30 days are compacted out on next write.
    const futureMs = Date.now() + ANNOTATION_TOMBSTONE_RETENTION_MS + 60_000;
    const afterCompact = await app.context.noteAnnotations.create(
      vault.id,
      {
        path: 'Topics/Distributed.md',
        baseVersion: deleted.version,
        kind: 'highlight',
        quote: { exact: 'across nodes' },
      },
      { nowMs: futureMs },
    );
    const onDiskAfterCompact = JSON.parse(fs.readFileSync(sidecarAbs, 'utf8')) as {
      annotations: NoteAnnotation[];
    };
    expect(onDiskAfterCompact.annotations.map((a) => a.id)).toEqual([afterCompact.annotation.id]);

    // 9. Cap: 500 live annotations -> 501st returns 409 limit_reached.
    const fiveHundred = Array.from({ length: MAX_ANNOTATIONS_PER_NOTE }, (_, i) =>
      makeSampleAnnotation({
        id: generateUlid(1_765_000_000_000 + i),
        quote: { exact: `term ${i}`, prefix: '', suffix: '' },
      }),
    );
    fs.writeFileSync(
      sidecarAbs,
      serializeAnnotationSidecar({
        version: 1,
        note: 'Topics/Distributed.md',
        annotations: fiveHundred,
      }),
      'utf8',
    );
    const cappedGet = app.context.noteAnnotations.listForNote(vault.id, 'Topics/Distributed.md');
    expect(cappedGet.annotations).toHaveLength(MAX_ANNOTATIONS_PER_NOTE);

    const overCapRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: cappedGet.version,
        kind: 'highlight',
        quote: { exact: 'one too many' },
      },
    });
    expect(overCapRes.statusCode).toBe(409);
    expect(overCapRes.json().error.code).toBe('limit_reached');

    // 9b. Cap: 2 MB per sidecar -> returns 413 too_large without modifying disk.
    const bigBody = 'x'.repeat(19_500);
    const nearTwoMb = Array.from({ length: 104 }, (_, i) =>
      makeSampleAnnotation({
        id: generateUlid(1_765_100_000_000 + i),
        kind: 'remark',
        body: bigBody,
        quote: { exact: `big ${i}`, prefix: '', suffix: '' },
      }),
    );
    const nearTwoMbRaw = serializeAnnotationSidecar({
      version: 1,
      note: 'Topics/Distributed.md',
      annotations: nearTwoMb,
    });
    expect(Buffer.byteLength(nearTwoMbRaw, 'utf8')).toBeLessThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(nearTwoMbRaw, 'utf8')).toBeGreaterThan(2 * 1024 * 1024 - 19_000);
    fs.writeFileSync(sidecarAbs, nearTwoMbRaw, 'utf8');
    const nearTwoMbGet = app.context.noteAnnotations.listForNote(vault.id, 'Topics/Distributed.md');
    const overSizeRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: nearTwoMbGet.version,
        kind: 'remark',
        body: 'y'.repeat(19_500),
        quote: { exact: 'overflows 2mb' },
      },
    });
    expect(overSizeRes.statusCode).toBe(413);
    expect(overSizeRes.json().error.code).toBe('too_large');
    expect(fs.readFileSync(sidecarAbs, 'utf8')).toBe(nearTwoMbRaw);

    // 10. Invalid JSON and newer-version sidecars report state:'invalid' and are NEVER overwritten.
    const corruptRaw = '{not-valid-json';
    fs.writeFileSync(sidecarAbs, corruptRaw, 'utf8');
    const corruptGet = NoteAnnotationsListResponse.parse(
      (
        await app.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/Distributed.md')}`,
          headers: authHeaders(app.cookie),
        })
      ).json(),
    );
    expect(corruptGet.state).toBe('invalid');
    expect(corruptGet.annotations).toEqual([]);

    const corruptWrite = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: corruptGet.version,
        kind: 'highlight',
        quote: { exact: 'should refuse' },
      },
    });
    expect(corruptWrite.statusCode).toBe(409);
    expect(corruptWrite.json().error.code).toBe('invalid_sidecar');
    expect(fs.readFileSync(sidecarAbs, 'utf8')).toBe(corruptRaw);

    const newerVerRaw = JSON.stringify({ version: 2, note: 'Topics/Distributed.md', annotations: [] });
    fs.writeFileSync(sidecarAbs, newerVerRaw, 'utf8');
    const newerGet = NoteAnnotationsListResponse.parse(
      (
        await app.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/Distributed.md')}`,
          headers: authHeaders(app.cookie),
        })
      ).json(),
    );
    expect(newerGet.state).toBe('invalid');
    const newerWrite = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Distributed.md',
        baseVersion: newerGet.version,
        kind: 'highlight',
        quote: { exact: 'should refuse' },
      },
    });
    expect(newerWrite.statusCode).toBe(409);
    expect(newerWrite.json().error.code).toBe('invalid_sidecar');
    expect(fs.readFileSync(sidecarAbs, 'utf8')).toBe(newerVerRaw);
  });

  it('hides .annotations/ from tree/search/link-index, allows read_file, and refuses every mutating file tool + bash', async () => {
    const { app, vault } = await createVaultWithNotes({
      'Guide.md': '# Guide\n\nAlpha beta gamma.\n',
    });

    const created = await app.context.noteAnnotations.create(vault.id, {
      path: 'Guide.md',
      baseVersion: null,
      kind: 'remark',
      body: 'UNIQUE_SIDECAR_MARKER_9911',
      quote: { exact: 'Alpha beta' },
    });
    const sidecarRel = annotationSidecarRelPath('Guide.md');
    expect(created.annotation.id).toBeTruthy();

    // Hidden from VaultFileTree.
    const treeRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/tree`,
      headers: authHeaders(app.cookie),
    });
    expect(treeRes.statusCode).toBe(200);
    const treePaths = (treeRes.json().entries as Array<{ path: string }>).map((e) => e.path);
    expect(treePaths.some((p) => p.includes('.annotations'))).toBe(false);

    // Hidden from search index.
    await app.context.docWorkspaces.rescanAndRetryWatcher(vault.id);
    const searchRes = await app.app.inject({
      method: 'POST',
      url: '/api/notes/search',
      headers: authHeaders(app.cookie),
      payload: { query: 'UNIQUE_SIDECAR_MARKER_9911', vaults: [vault.id] },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().results).toEqual([]);

    // Hidden from link index.
    const indexNotesRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/index/notes`,
      headers: authHeaders(app.cookie),
    });
    expect(indexNotesRes.statusCode).toBe(200);
    expect(
      (indexNotesRes.json().notes as Array<{ path: string }>).some((n) => n.path.includes('.annotations')),
    ).toBe(false);

    const toolDeps = depsForVault(app, vault);

    // `read_file` IS allowed on `.annotations/` sidecars.
    const readRes = await runTool('read_file', { path: sidecarRel }, toolDeps);
    expect(readRes.isError).toBe(false);
    expect(readRes.output).toContain('UNIQUE_SIDECAR_MARKER_9911');

    // EVERY mutating direct file tool targeting `.annotations/` is refused!
    expect((await runTool('write_file', { path: sidecarRel, content: '{}' }, toolDeps)).isError).toBe(true);
    expect(
      (
        await runTool(
          'edit_file',
          { path: sidecarRel, edits: [{ oldText: 'UNIQUE_SIDECAR_MARKER_9911', newText: 'HACKED' }] },
          toolDeps,
        )
      ).isError,
    ).toBe(true);
    expect(
      (await runTool('rename_file', { path: sidecarRel, newPath: 'stolen.json' }, toolDeps)).isError,
    ).toBe(true);
    expect(
      (await runTool('rename_file', { path: 'Guide.md', newPath: '.annotations/hijack.json' }, toolDeps)).isError,
    ).toBe(true);
    expect((await runTool('delete_file', { path: sidecarRel }, toolDeps)).isError).toBe(true);
    expect((await runTool('mkdir', { path: '.annotations/injected' }, toolDeps)).isError).toBe(true);
    expect((await runTool('rmdir', { path: '.annotations', recursive: true }, toolDeps)).isError).toBe(true);

    // `bash` and `exec_command` targeting `.annotations/` (via command or cwd) are refused!
    expect(
      (await runTool('bash', { command: `echo '{}' > ${sidecarRel}` }, toolDeps)).isError,
    ).toBe(true);
    expect(
      (await runTool('bash', { command: 'rm -rf ".ann"otations' }, toolDeps)).isError,
    ).toBe(true);
    expect(
      (await runTool('bash', { command: 'ls', cwd: '.annotations' }, toolDeps)).isError,
    ).toBe(true);
    expect(
      (await runTool('exec_command', { command: 'cat .annotations/Guide.md.json' }, toolDeps)).isError,
    ).toBe(true);

    // Sidecar remains completely untouched on disk.
    expect(fs.readFileSync(path.join(vault.path, ...sidecarRel.split('/')), 'utf8')).toContain(
      'UNIQUE_SIDECAR_MARKER_9911',
    );
  });

  it('carries sidecars and .ink/ across rename, folder move, single commit, undo, explorer rename, Trash, and restore', async () => {
    const { app, vault } = await createVaultWithNotes({
      'FolderA/Note1.md': '# Note 1\n\nLink target content.\n',
      'Index.md': 'See [[Note1]] for details.\n',
    });

    const created = await app.context.noteAnnotations.create(vault.id, {
      path: 'FolderA/Note1.md',
      baseVersion: null,
      kind: 'remark',
      body: 'Keep this annotation across moves',
      quote: { exact: 'Link target' },
    });
    // Also place a stub `.ink/<id>.json` file to verify ink dir lifecycle.
    const inkAbs = path.join(vault.path, '.annotations', 'FolderA', 'Note1.md.ink', `${created.annotation.id}.json`);
    fs.mkdirSync(path.dirname(inkAbs), { recursive: true });
    fs.writeFileSync(inkAbs, '{"version":1,"mode":"sketch_card","refWidth":100,"refHeight":100,"strokes":[]}\n', 'utf8');
    git(vault.path, ['add', '-A']);
    git(vault.path, ['commit', '-m', 'Add initial sidecar and ink']);

    // 1. Folder move via link-updating `POST /api/notes/vaults/:id/rename`.
    const renameRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(app.cookie),
      payload: { fromPath: 'FolderA', toPath: 'FolderB', updateLinks: true },
    });
    expect(renameRes.statusCode).toBe(200);
    const renameBody = renameRes.json() as { changeId: string; commitSha: string | null };
    expect(renameBody.commitSha).toBeTruthy();

    // Old sidecar + ink gone; new sidecar + ink exist and JSON `"note"` updated.
    const oldSidecarAbs = path.join(vault.path, '.annotations', 'FolderA', 'Note1.md.json');
    const newSidecarAbs = path.join(vault.path, '.annotations', 'FolderB', 'Note1.md.json');
    const newInkAbs = path.join(
      vault.path,
      '.annotations',
      'FolderB',
      'Note1.md.ink',
      `${created.annotation.id}.json`,
    );
    expect(fs.existsSync(oldSidecarAbs)).toBe(false);
    expect(fs.existsSync(newSidecarAbs)).toBe(true);
    expect(fs.existsSync(newInkAbs)).toBe(true);
    expect(JSON.parse(fs.readFileSync(newSidecarAbs, 'utf8')).note).toBe('FolderB/Note1.md');

    // Both note and sidecar (and ink) landed in ONE git commit!
    const commitFiles = git(vault.path, ['show', '--name-only', '--pretty=format:', renameBody.commitSha!])
      .split('\n')
      .filter(Boolean);
    expect(commitFiles).toContain('FolderB/Note1.md');
    expect(commitFiles).toContain('.annotations/FolderB/Note1.md.json');
    expect(commitFiles).toContain(`.annotations/FolderB/Note1.md.ink/${created.annotation.id}.json`);

    // 2. Undo the rename (`POST /changes/:changeId/undo`) restores both note and sidecar + ink!
    const undoRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/changes/${encodeURIComponent(renameBody.changeId)}/undo`,
      headers: authHeaders(app.cookie),
      payload: {},
    });
    expect(undoRes.statusCode).toBe(200);
    expect(fs.existsSync(oldSidecarAbs)).toBe(true);
    expect(fs.existsSync(newSidecarAbs)).toBe(false);
    expect(fs.existsSync(inkAbs)).toBe(true);
    expect(JSON.parse(fs.readFileSync(oldSidecarAbs, 'utf8')).note).toBe('FolderA/Note1.md');

    // 3. Explorer/route rename (`POST /api/doc-workspaces/:id/files/rename`) bypassing executeRename.
    const docRenameRes = await app.app.inject({
      method: 'POST',
      url: `/api/doc-workspaces/${vault.id}/files/rename`,
      headers: authHeaders(app.cookie),
      payload: { fromPath: 'FolderA/Note1.md', toPath: 'FolderA/NoteRenamed.md' },
    });
    expect(docRenameRes.statusCode).toBe(200);
    const renamedSidecarAbs = path.join(vault.path, '.annotations', 'FolderA', 'NoteRenamed.md.json');
    expect(fs.existsSync(oldSidecarAbs)).toBe(false);
    expect(fs.existsSync(renamedSidecarAbs)).toBe(true);
    expect(
      app.context.noteAnnotations.listForNote(vault.id, 'FolderA/NoteRenamed.md').annotations,
    ).toHaveLength(1);

    // 4. Delete note to Trash -> both note and sidecar (and ink) move to Trash; Trash list hides raw sidecar.
    const delRes = await app.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('FolderA/NoteRenamed.md')}`,
      headers: authHeaders(app.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, 'FolderA', 'NoteRenamed.md'))).toBe(false);
    expect(fs.existsSync(renamedSidecarAbs)).toBe(false);

    const trashListRes = await app.app.inject({
      method: 'GET',
      url: `/api/doc-workspaces/${vault.id}/trash`,
      headers: authHeaders(app.cookie),
    });
    expect(trashListRes.statusCode).toBe(200);
    const trashEntries = trashListRes.json().entries as Array<{ versionId: string; relPath: string }>;
    expect(trashEntries.map((e) => e.relPath)).toEqual(['FolderA/NoteRenamed.md']);

    // 5. Restore from Trash -> brings BOTH the note and its sidecar + ink back!
    const restoreRes = await app.app.inject({
      method: 'POST',
      url: `/api/doc-workspaces/${vault.id}/trash/${encodeURIComponent(trashEntries[0]!.versionId)}/restore`,
      headers: authHeaders(app.cookie),
      payload: {},
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(fs.existsSync(path.join(vault.path, 'FolderA', 'NoteRenamed.md'))).toBe(true);
    expect(fs.existsSync(renamedSidecarAbs)).toBe(true);
    expect(
      fs.existsSync(
        path.join(vault.path, '.annotations', 'FolderA', 'NoteRenamed.md.ink', `${created.annotation.id}.json`),
      ),
    ).toBe(true);
    const restoredList = app.context.noteAnnotations.listForNote(vault.id, 'FolderA/NoteRenamed.md');
    expect(restoredList.annotations).toHaveLength(1);
    expect(restoredList.annotations[0]!.body).toBe('Keep this annotation across moves');
  });

  it('emits annotations_changed SSE event when an external edit modifies a sidecar under .annotations/', async () => {
    const { app, vault } = await createVaultWithNotes(
      { 'Watched.md': '# Watched\n\nExternal sync test.\n' },
      { enableWatchers: true, debounceMs: 40 },
    );

    const address = await app.app.listen({ host: '127.0.0.1', port: 0 });
    const sse = await openVaultSse(address, app.cookie, vault.id);
    try {
      await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

      // Externally write a sidecar into `.annotations/Watched.md.json`.
      const sidecarAbs = path.join(vault.path, '.annotations', 'Watched.md.json');
      fs.mkdirSync(path.dirname(sidecarAbs), { recursive: true });
      const ann = makeSampleAnnotation({ quote: { exact: 'External sync', prefix: '', suffix: '' } });
      fs.writeFileSync(
        sidecarAbs,
        serializeAnnotationSidecar({ version: 1, note: 'Watched.md', annotations: [ann] }),
        'utf8',
      );

      const evt = await sse.waitFor(
        (e): e is Extract<NoteVaultEvent, { type: 'annotations_changed' }> =>
          e.type === 'annotations_changed' && e.path === 'Watched.md',
        5_000,
      );
      expect(evt.vaultId).toBe(vault.id);
      expect(evt.path).toBe('Watched.md');
      expect(evt.version).toBeTruthy();
    } finally {
      sse.close();
    }
  });

  it('auto-merges sidecar-only git sync conflicts (union, newer-wins, tombstone-vs-edit) and pauses on invalid JSON or mixed .md conflicts', async () => {
    const bareRemote = makeTempDir('pa281-remote-');
    const peerDir = makeTempDir('pa281-peer-');
    const rootsDir = makeTempDir('pa281-sync-roots-');
    tempDirs.push(bareRemote, peerDir, rootsDir);

    git(bareRemote, ['init', '--bare', '-b', 'main']);
    git(peerDir, ['init', '-b', 'main']);
    git(peerDir, ['remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(peerDir, 'SyncNote.md'), '# Sync Note\n\nAlpha beta gamma.\n', 'utf8');
    const baseMs = Date.now() - 24 * 60 * 60 * 1000;
    const atOffsetHours = (hours: number): string =>
      new Date(baseMs + hours * 60 * 60 * 1000).toISOString();
    const baseAnn = makeSampleAnnotation({
      id: '01J00000000000000000000001',
      kind: 'remark',
      body: 'initial body',
      quote: { exact: 'Alpha', prefix: '', suffix: '' },
      createdAt: atOffsetHours(0),
      updatedAt: atOffsetHours(0),
    });
    const peerSidecar = path.join(peerDir, '.annotations', 'SyncNote.md.json');
    fs.mkdirSync(path.dirname(peerSidecar), { recursive: true });
    fs.writeFileSync(
      peerSidecar,
      serializeAnnotationSidecar({ version: 1, note: 'SyncNote.md', annotations: [baseAnn] }),
      'utf8',
    );
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Initial commit']);
    git(peerDir, ['push', '-u', 'origin', 'main']);

    t = await createTestApp({
      workspaceRoots: [rootsDir],
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
    });

    const cloneRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'clone', remoteUrl: bareRemote, parentDir: rootsDir, folderName: 'vault-sync' },
    });
    expect(cloneRes.statusCode).toBe(201);
    const vault = cloneRes.json() as NoteVaultInfo;
    const localSidecar = path.join(vault.path, '.annotations', 'SyncNote.md.json');

    // --- Case 1: Union + same-id newer wins + tombstone vs edit ---
    // Remote peer edits ULID_1 at T+1h and adds ULID_2.
    const remoteAnn1 = { ...baseAnn, body: 'remote older edit', updatedAt: atOffsetHours(1) };
    const remoteAnn2 = makeSampleAnnotation({
      id: '01J00000000000000000000002',
      quote: { exact: 'beta', prefix: '', suffix: '' },
      createdAt: atOffsetHours(1),
      updatedAt: atOffsetHours(1),
    });
    const remoteAnn3 = makeSampleAnnotation({
      id: '01J00000000000000000000003',
      kind: 'remark',
      body: 'remote tombstoned later',
      deleted: true,
      quote: { exact: 'gamma', prefix: '', suffix: '' },
      createdAt: atOffsetHours(0),
      updatedAt: atOffsetHours(5),
    });
    fs.writeFileSync(
      peerSidecar,
      serializeAnnotationSidecar({
        version: 1,
        note: 'SyncNote.md',
        annotations: [remoteAnn1, remoteAnn2, remoteAnn3],
      }),
      'utf8',
    );
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Remote sidecar changes']);
    git(peerDir, ['push', 'origin', 'main']);

    // Local edits ULID_1 at T+3h (newer!), adds ULID_4, and has ULID_3 edited earlier at T+2h.
    const localAnn1 = { ...baseAnn, body: 'local newer edit', updatedAt: atOffsetHours(3) };
    const localAnn3 = makeSampleAnnotation({
      id: '01J00000000000000000000003',
      kind: 'remark',
      body: 'local older edit',
      quote: { exact: 'gamma', prefix: '', suffix: '' },
      createdAt: atOffsetHours(0),
      updatedAt: atOffsetHours(2),
    });
    const localAnn4 = makeSampleAnnotation({
      id: '01J00000000000000000000004',
      quote: { exact: 'Alpha beta', prefix: '', suffix: '' },
      createdAt: atOffsetHours(3),
      updatedAt: atOffsetHours(3),
    });
    fs.writeFileSync(
      localSidecar,
      serializeAnnotationSidecar({
        version: 1,
        note: 'SyncNote.md',
        annotations: [localAnn1, localAnn3, localAnn4],
      }),
      'utf8',
    );

    const sync1 = await t.context.notesSync.syncVault(vault.id, 'manual');
    expect(sync1.state).toBe('idle');
    expect(sync1.conflict).toBeNull();

    const mergedOnDisk = JSON.parse(fs.readFileSync(localSidecar, 'utf8')) as {
      annotations: NoteAnnotation[];
    };
    expect(mergedOnDisk.annotations.map((a) => a.id)).toEqual([
      '01J00000000000000000000001',
      '01J00000000000000000000002',
      '01J00000000000000000000003',
      '01J00000000000000000000004',
    ]);
    expect(mergedOnDisk.annotations[0]!.body).toBe('local newer edit');
    expect(mergedOnDisk.annotations[2]!.deleted).toBe(true);

    // Pull peer up to date.
    git(peerDir, ['pull', '--ff-only', 'origin', 'main']);

    // --- Case 2: Invalid JSON on remote sidecar -> falls back to PA-190 conflict pause! ---
    fs.writeFileSync(peerSidecar, '{corrupt remote sidecar', 'utf8');
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Remote corrupt sidecar']);
    git(peerDir, ['push', 'origin', 'main']);

    const localAnn5 = makeSampleAnnotation({
      id: '01J00000000000000000000005',
      quote: { exact: 'Alpha', prefix: '', suffix: '' },
    });
    fs.writeFileSync(
      localSidecar,
      serializeAnnotationSidecar({
        version: 1,
        note: 'SyncNote.md',
        annotations: [...mergedOnDisk.annotations, localAnn5],
      }),
      'utf8',
    );

    const syncInvalid = await t.context.notesSync.syncVault(vault.id, 'manual');
    expect(syncInvalid.state).toBe('conflict');
    expect(syncInvalid.paused).toBe(true);
    expect(syncInvalid.conflict?.files.map((f) => f.path)).toEqual(['.annotations/SyncNote.md.json']);

    // Resolve conflict keeping local so we can test Case 3.
    const resolvedStatus: VaultSyncStatus = await t.context.notesSync.resolveConflicts(vault.id, {
      resolutions: [{ path: '.annotations/SyncNote.md.json', choice: 'local' }],
      resumeSync: true,
    });
    expect(resolvedStatus.conflict).toBeNull();
    git(peerDir, ['pull', '--ff-only', 'origin', 'main']);

    // --- Case 3: Mixed `.md` + sidecar conflict -> pauses with NO partial auto-merge! ---
    fs.writeFileSync(path.join(peerDir, 'SyncNote.md'), '# Sync Note\n\nRemote markdown edit.\n', 'utf8');
    fs.writeFileSync(
      peerSidecar,
      serializeAnnotationSidecar({
        version: 1,
        note: 'SyncNote.md',
        annotations: [
          ...mergedOnDisk.annotations,
          makeSampleAnnotation({ id: '01J00000000000000000000006', quote: { exact: 'Remote', prefix: '', suffix: '' } }),
        ],
      }),
      'utf8',
    );
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Remote mixed md + sidecar']);
    git(peerDir, ['push', 'origin', 'main']);

    fs.writeFileSync(path.join(vault.path, 'SyncNote.md'), '# Sync Note\n\nLocal markdown edit.\n', 'utf8');
    fs.writeFileSync(
      localSidecar,
      serializeAnnotationSidecar({
        version: 1,
        note: 'SyncNote.md',
        annotations: [
          ...mergedOnDisk.annotations,
          makeSampleAnnotation({ id: '01J00000000000000000000007', quote: { exact: 'Local', prefix: '', suffix: '' } }),
        ],
      }),
      'utf8',
    );

    const syncMixed = await t.context.notesSync.syncVault(vault.id, 'manual');
    expect(syncMixed.state).toBe('conflict');
    expect(syncMixed.paused).toBe(true);
    const conflictPaths = (syncMixed.conflict?.files ?? []).map((f) => f.path).sort();
    expect(conflictPaths).toEqual(['.annotations/SyncNote.md.json', 'SyncNote.md']);
  });

  it('enforces route auth (cookie & pah_ allowed; unauth, pam_, pan_, pax_, phm_, master, MCP principal refused; excluded from isAllowedProvisionRoute)', async () => {
    const { app, vault } = await createVaultWithNotes({ 'Auth.md': '# Auth\n\nSecret note.\n' });

    const pam = app.context.mcpTokens.mint('MCP Client', ['read', 'sessions', 'planner']);
    const pan = app.context.notesMcpAttach.issue('sess-notes', 'Study Vault');
    const pax = app.context.pageWatchTokens.mint('Extension');
    const hub = app.context.hubCredentials.mint('Test Hub');
    const fakePhm = 'phm_0123456789abcdef0123456789abcdef';

    const annId = '01J00000000000000000000001';
    const endpoints: Array<{
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      url: string;
      payload?: Record<string, unknown>;
    }> = [
      { method: 'GET', url: `/api/notes/vaults/${vault.id}/annotations?path=Auth.md` },
      { method: 'GET', url: `/api/notes/vaults/${vault.id}/annotations?all=1` },
      {
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/annotations`,
        payload: { path: 'Auth.md', baseVersion: null, kind: 'highlight', quote: { exact: 'Secret' } },
      },
      {
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}/annotations`,
        payload: {
          path: 'Auth.md',
          baseVersion: '0'.repeat(64),
          updates: [{ id: annId, startOffset: 0, endOffset: 6 }],
        },
      },
      {
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}/annotations/${annId}`,
        payload: { path: 'Auth.md', baseVersion: '0'.repeat(64), color: 'blue' },
      },
      {
        method: 'DELETE',
        url: `/api/notes/vaults/${vault.id}/annotations/${annId}?path=Auth.md&baseVersion=${'0'.repeat(64)}`,
      },
    ];

    const internalApi = (
      app.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;

    for (const ep of endpoints) {
      // Unauthenticated -> 401
      expect((await app.app.inject({ method: ep.method, url: ep.url, payload: ep.payload })).statusCode).toBe(
        401,
      );

      // pam_, pan_, pax_, phm_, master Bearer -> 401
      for (const tok of [pam.token, pan.token, pax.token, fakePhm, TEST_TOKEN]) {
        const res = await app.app.inject({
          method: ep.method,
          url: ep.url,
          headers: { authorization: `Bearer ${tok}` },
          payload: ep.payload,
        });
        expect(res.statusCode).toBe(401);
      }

      // In-process MCP principal via InternalApiClient -> 403
      const mcpRes = await internalApi.request<{ error: { code: string } }>(
        { id: 'mcp-1', label: 'test-mcp', scopes: [...MCP_SCOPES] },
        ep.method,
        ep.url,
        ep.payload,
      );
      expect(mcpRes.status).toBe(403);
      expect(mcpRes.body.error.code).toBe('forbidden');
    }

    // Bound Hub credential (`pah_`) -> allowed on GET, POST, PATCH, DELETE!
    const hubList = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?path=Auth.md`,
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(hubList.statusCode).toBe(200);

    const hubCreate = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: { authorization: `Bearer ${hub.token}` },
      payload: { path: 'Auth.md', baseVersion: null, kind: 'highlight', quote: { exact: 'Secret' } },
    });
    expect(hubCreate.statusCode).toBe(201);
    const createdByHub = NoteAnnotationMutationResponse.parse(hubCreate.json());

    const hubPatch = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${createdByHub.annotation.id}`,
      headers: { authorization: `Bearer ${hub.token}` },
      payload: { path: 'Auth.md', baseVersion: createdByHub.version, color: 'purple' },
    });
    expect(hubPatch.statusCode).toBe(200);
    const patchedByHub = NoteAnnotationMutationResponse.parse(hubPatch.json());

    const hubDel = await app.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}/annotations/${createdByHub.annotation.id}?path=Auth.md&baseVersion=${encodeURIComponent(patchedByHub.version)}`,
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(hubDel.statusCode).toBe(200);

    // Excluded from `isAllowedProvisionRoute`.
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
      expect(isAllowedProvisionRoute(m, '/api/notes/vaults/v1/annotations')).toBe(false);
      expect(isAllowedProvisionRoute(m, `/api/notes/vaults/v1/annotations/${annId}`)).toBe(false);
    }
  });

  it('PA-282: PATCH re-attaches an annotation anchor while preserving ULID id', async () => {
    const { app, vault } = await createVaultWithNotes({
      'Reattach.md': '# Reattach\n\nOriginal phrase here.\n\nReplacement target sentence.\n',
    });

    const createRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Reattach.md',
        baseVersion: null,
        kind: 'remark',
        color: 'blue',
        body: 'Important remark to preserve.',
        quote: { exact: 'Original phrase', prefix: '', suffix: ' here.' },
        startOffset: 10,
        endOffset: 25,
        headingAnchor: 'reattach',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = NoteAnnotationMutationResponse.parse(createRes.json());

    const reattachRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Reattach.md',
        baseVersion: created.version,
        quote: { exact: 'Replacement target', prefix: 'here.\n\n', suffix: ' sentence.' },
        startOffset: 33,
        endOffset: 51,
        headingAnchor: 'reattach',
      },
    });
    expect(reattachRes.statusCode).toBe(200);
    const reattached = NoteAnnotationMutationResponse.parse(reattachRes.json());
    expect(reattached.annotation.id).toBe(created.annotation.id);
    expect(reattached.annotation.body).toBe('Important remark to preserve.');
    expect(reattached.annotation.quote.exact).toBe('Replacement target');
    expect(reattached.annotation.startOffset).toBe(33);
    expect(reattached.annotation.endOffset).toBe(51);
  });

  it('PA-283: PATCH /annotations batches multiple anchor refreshes into one sidecar write with baseVersion & no-op guard', async () => {
    const { app, vault } = await createVaultWithNotes({
      'Batch.md': '# Batch\n\nFirst target span.\n\nSecond target span.\n',
    });

    const c1 = NoteAnnotationMutationResponse.parse(
      (
        await app.app.inject({
          method: 'POST',
          url: `/api/notes/vaults/${vault.id}/annotations`,
          headers: authHeaders(app.cookie),
          payload: {
            path: 'Batch.md',
            baseVersion: null,
            kind: 'highlight',
            color: 'yellow',
            quote: { exact: 'First target', prefix: 'Batch\n', suffix: ' span.' },
            startOffset: 6,
            endOffset: 18,
            headingAnchor: 'batch',
          },
        })
      ).json(),
    );

    const c2 = NoteAnnotationMutationResponse.parse(
      (
        await app.app.inject({
          method: 'POST',
          url: `/api/notes/vaults/${vault.id}/annotations`,
          headers: authHeaders(app.cookie),
          payload: {
            path: 'Batch.md',
            baseVersion: c1.version,
            kind: 'remark',
            color: 'blue',
            body: 'Keep this remark',
            quote: { exact: 'Second target', prefix: 'span.\n', suffix: ' span.' },
            startOffset: 25,
            endOffset: 38,
            headingAnchor: 'batch',
          },
        })
      ).json(),
    );

    const sidecarPath = path.join(vault.path, annotationSidecarRelPath('Batch.md'));
    const bytesBeforeNoop = fs.readFileSync(sidecarPath);
    const versionsBefore = app.app.pocket.docWorkspaces.listFileVersions(
      vault.id,
      annotationSidecarRelPath('Batch.md'),
    ).versions.length;

    // 1. No-op batch PATCH: identical anchor fields -> zero disk write, same version, unchanged updatedAt.
    const noopRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Batch.md',
        baseVersion: c2.version,
        updates: [
          {
            id: c1.annotation.id,
            quote: { exact: 'First target', prefix: 'Batch\n', suffix: ' span.' },
            startOffset: 6,
            endOffset: 18,
            headingAnchor: 'batch',
          },
        ],
      },
    });
    expect(noopRes.statusCode).toBe(200);
    const noopParsed = NoteAnnotationsBatchMutationResponse.parse(noopRes.json());
    expect(noopParsed.updatedIds).toEqual([]);
    expect(noopParsed.version).toBe(c2.version);
    expect(fs.readFileSync(sidecarPath).equals(bytesBeforeNoop)).toBe(true);
    expect(
      app.app.pocket.docWorkspaces.listFileVersions(vault.id, annotationSidecarRelPath('Batch.md'))
        .versions.length,
    ).toBe(versionsBefore);

    // 2. Real batch PATCH: shifts both annotations in ONE sidecar write + ONE version row.
    const batchRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Batch.md',
        baseVersion: c2.version,
        updates: [
          {
            id: c1.annotation.id,
            quote: { exact: 'First edited target', prefix: 'Intro\nBatch\n', suffix: ' span.' },
            startOffset: 12,
            endOffset: 31,
            headingAnchor: 'batch',
          },
          {
            id: c2.annotation.id,
            quote: { exact: 'Second target', prefix: 'span.\n', suffix: ' span.' },
            startOffset: 38,
            endOffset: 51,
            headingAnchor: 'batch',
          },
        ],
      },
    });
    expect(batchRes.statusCode).toBe(200);
    const batchParsed = NoteAnnotationsBatchMutationResponse.parse(batchRes.json());
    expect(batchParsed.updatedIds).toEqual([c1.annotation.id, c2.annotation.id]);
    expect(batchParsed.version).not.toBe(c2.version);
    const updated1 = batchParsed.annotations.find((a) => a.id === c1.annotation.id)!;
    const updated2 = batchParsed.annotations.find((a) => a.id === c2.annotation.id)!;
    expect(updated1.quote.exact).toBe('First edited target');
    expect(updated1.startOffset).toBe(12);
    expect(updated1.endOffset).toBe(31);
    expect(updated2.startOffset).toBe(38);
    expect(updated2.endOffset).toBe(51);
    expect(updated2.body).toBe('Keep this remark');
    expect(
      app.app.pocket.docWorkspaces.listFileVersions(vault.id, annotationSidecarRelPath('Batch.md'))
        .versions.length,
    ).toBe(versionsBefore + 1);

    // 3. Stale baseVersion returns 409 version_conflict.
    const conflictRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Batch.md',
        baseVersion: c2.version,
        updates: [{ id: c1.annotation.id, startOffset: 15, endOffset: 34 }],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect((conflictRes.json() as { error: { code: string } }).error.code).toBe('version_conflict');

    // 4. Duplicate ids return 400 bad_request.
    const dupRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Batch.md',
        baseVersion: batchParsed.version,
        updates: [
          { id: c1.annotation.id, startOffset: 12, endOffset: 31 },
          { id: c1.annotation.id, startOffset: 13, endOffset: 32 },
        ],
      },
    });
    expect(dupRes.statusCode).toBe(400);

    // 5. Unknown id returns 404 not_found.
    const missingRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Batch.md',
        baseVersion: batchParsed.version,
        updates: [{ id: generateUlid(), startOffset: 0, endOffset: 5 }],
      },
    });
    expect(missingRes.statusCode).toBe(404);

    // 6. Auth boundary: MCP token rejected on batch PATCH; bound Hub token allowed.
    const mcp = app.context.mcpTokens.mint('mcp-batch-deny', [...MCP_SCOPES]);
    const mcpDeny = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: { authorization: `Bearer ${mcp.token}` },
      payload: {
        path: 'Batch.md',
        baseVersion: batchParsed.version,
        updates: [{ id: c1.annotation.id, startOffset: 14, endOffset: 33 }],
      },
    });
    expect(mcpDeny.statusCode).toBe(401);

    const hub = app.context.hubCredentials.mint('batch-hub');
    const hubBatch = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: { authorization: `Bearer ${hub.token}` },
      payload: {
        path: 'Batch.md',
        baseVersion: batchParsed.version,
        updates: [{ id: c1.annotation.id, startOffset: 14, endOffset: 33 }],
      },
    });
    expect(hubBatch.statusCode).toBe(200);
  });

  it('PA-285: persists ink strokes in .annotations/<note>.ink/<id>.json, enforces validation caps, moves with rename/Trash, and auto-merges .ink conflicts', async () => {
    const initialMd = '# Architecture\n\n![[Assets/diagram.png]]\n\nVirtual nodes balance load.\n';
    const { app, vault } = await createVaultWithNotes({
      'Topics/Arch.md': initialMd,
      'Assets/diagram.png': 'fake-png-bytes',
    });

    const baseInk: NoteAnnotationInkData = {
      version: 1,
      mode: 'diagram_overlay',
      refWidth: 800,
      refHeight: 400,
      strokes: [
        {
          id: 'st_1',
          tool: 'pen',
          color: '#2563eb',
          width: 3.5,
          opacity: 1,
          points: [
            [0.1, 0.2, 0.5],
            [0.45, 0.55, 0.8],
          ],
        },
      ],
    };

    // 1. Validation rejections: raw SVG/extra keys, XSS color, HTML stroke id, >500 strokes, >100KB payload, anchor mismatch.
    const rawSvgRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        inkData: { ...baseInk, svg: '<svg><script>alert(1)</script></svg>' },
      },
    });
    expect(rawSvgRes.statusCode).toBe(400);

    const xssColorRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        inkData: {
          ...baseInk,
          strokes: [{ ...baseInk.strokes[0]!, color: 'red; background:url(javascript:alert(1))' }],
        },
      },
    });
    expect(xssColorRes.statusCode).toBe(400);

    const htmlIdRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        inkData: {
          ...baseInk,
          strokes: [{ ...baseInk.strokes[0]!, id: '<img src=x onerror=alert(1)>' }],
        },
      },
    });
    expect(htmlIdRes.statusCode).toBe(400);

    const tooManyStrokesRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        inkData: {
          ...baseInk,
          strokes: Array.from({ length: 501 }, (_, i) => ({
            id: `st_${i}`,
            tool: 'pen',
            color: '#0f172a',
            width: 2,
            opacity: 1,
            points: [[0.1, 0.1, 0.5]],
          })),
        },
      },
    });
    expect(tooManyStrokesRes.statusCode).toBe(400);

    const oversizedRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        inkData: {
          ...baseInk,
          strokes: [
            {
              id: 'st_big',
              tool: 'pen',
              color: '#0f172a',
              width: 2,
              opacity: 1,
              points: Array.from({ length: 10_000 }, (_, i) => [
                Number((i / 10_000).toFixed(4)),
                0.5,
                0.5,
              ]),
            },
          ],
        },
      },
    });
    expect(oversizedRes.statusCode).toBe(413);
    expect(oversizedRes.json().error.code).toBe('too_large');

    const anchorMismatchRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'block',
        targetRef: 'Assets/diagram.png#0',
        inkData: baseInk,
      },
    });
    expect(anchorMismatchRes.statusCode).toBe(400);

    // 2. Create valid diagram ink annotation -> sidecar keeps metadata ONLY; strokes live in .ink/<id>.json.
    const createRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/annotations`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: null,
        kind: 'ink',
        anchorType: 'image',
        targetRef: 'Assets/diagram.png#0',
        headingAnchor: 'architecture',
        quote: { exact: 'Architecture diagram' },
        inkData: baseInk,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = NoteAnnotationMutationResponse.parse(createRes.json());
    expect(created.annotation.kind).toBe('ink');
    expect(created.annotation.inkData?.strokes).toHaveLength(1);
    expect(fs.readFileSync(path.join(vault.path, 'Topics/Arch.md'), 'utf8')).toBe(initialMd);

    const sidecarAbs = path.join(vault.path, ...annotationSidecarRelPath('Topics/Arch.md').split('/'));
    const inkFileAbs = path.join(
      vault.path,
      ...annotationInkStrokeRelPath('Topics/Arch.md', created.annotation.id).split('/'),
    );
    expect(fs.existsSync(inkFileAbs)).toBe(true);
    const rawSidecarText = fs.readFileSync(sidecarAbs, 'utf8');
    expect(rawSidecarText).not.toContain('strokes');
    expect(rawSidecarText).not.toContain('inkData');
    const rawInkOnDisk = JSON.parse(fs.readFileSync(inkFileAbs, 'utf8')) as NoteAnnotationInkData;
    expect(rawInkOnDisk.strokes).toHaveLength(1);
    expect(typeof rawInkOnDisk.updatedAt).toBe('string');

    // 3. Incremental PATCH updates both files under one version change & GET hydrates strokes.
    const versionsBeforePatch = app.app.pocket.docWorkspaces.listFileVersions(
      vault.id,
      annotationSidecarRelPath('Topics/Arch.md'),
    ).versions.length;

    const updatedInk: NoteAnnotationInkData = {
      ...baseInk,
      strokes: [
        ...baseInk.strokes,
        {
          id: 'st_2',
          tool: 'highlighter',
          color: '#f97316',
          width: 20,
          opacity: 0.34,
          points: [
            [0.2, 0.5, 0.5],
            [0.8, 0.5, 0.5],
          ],
        },
      ],
    };
    const patchRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: created.version,
        inkData: updatedInk,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = NoteAnnotationMutationResponse.parse(patchRes.json());
    expect(patched.version).not.toBe(created.version);
    expect(patched.annotation.inkData?.strokes).toHaveLength(2);
    expect(
      app.app.pocket.docWorkspaces.listFileVersions(
        vault.id,
        annotationSidecarRelPath('Topics/Arch.md'),
      ).versions.length,
    ).toBe(versionsBeforePatch + 1);

    // Cannot switch ink mode on PATCH.
    const switchModeRes = await app.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}`,
      headers: authHeaders(app.cookie),
      payload: {
        path: 'Topics/Arch.md',
        baseVersion: patched.version,
        inkData: { ...updatedInk, mode: 'prose_overlay' },
      },
    });
    expect(switchModeRes.statusCode).toBe(400);

    // GET hydrates inkData onto the returned annotation.
    const listRes = await app.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/Arch.md')}`,
      headers: authHeaders(app.cookie),
    });
    expect(listRes.statusCode).toBe(200);
    const listed = NoteAnnotationsListResponse.parse(listRes.json());
    expect(listed.annotations).toHaveLength(1);
    expect(listed.annotations[0]!.inkData?.strokes).toHaveLength(2);

    // 4. Rename note -> .ink/<id>.json moves alongside sidecar.
    const renameRes = await app.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/rename`,
      headers: authHeaders(app.cookie),
      payload: { fromPath: 'Topics/Arch.md', toPath: 'Topics/ArchV2.md', updateLinks: true },
    });
    expect(renameRes.statusCode).toBe(200);
    expect(fs.existsSync(inkFileAbs)).toBe(false);
    const movedInkAbs = path.join(
      vault.path,
      ...annotationInkStrokeRelPath('Topics/ArchV2.md', created.annotation.id).split('/'),
    );
    expect(fs.existsSync(movedInkAbs)).toBe(true);

    // 5. Delete note to Trash -> .ink moves out; Restore -> .ink comes back intact.
    const trashRes = await app.app.inject({
      method: 'DELETE',
      url: `/api/doc-workspaces/${vault.id}/files?path=${encodeURIComponent('Topics/ArchV2.md')}`,
      headers: authHeaders(app.cookie),
    });
    expect(trashRes.statusCode).toBe(200);
    expect(fs.existsSync(movedInkAbs)).toBe(false);

    const trashListRes = await app.app.inject({
      method: 'GET',
      url: `/api/doc-workspaces/${vault.id}/trash`,
      headers: authHeaders(app.cookie),
    });
    expect(trashListRes.statusCode).toBe(200);
    const trashEntries = trashListRes.json().entries as Array<{ versionId: string; relPath: string }>;
    const archTrash = trashEntries.find((e) => e.relPath === 'Topics/ArchV2.md');
    expect(archTrash).toBeDefined();

    const restoreRes = await app.app.inject({
      method: 'POST',
      url: `/api/doc-workspaces/${vault.id}/trash/${encodeURIComponent(archTrash!.versionId)}/restore`,
      headers: authHeaders(app.cookie),
      payload: {},
    });
    expect(restoreRes.statusCode).toBe(200);
    expect(fs.existsSync(movedInkAbs)).toBe(true);

    // 6. Delete ink annotation -> removes .ink/<id>.json and cleans empty .ink/ dir.
    const listedAfterRestore = NoteAnnotationsListResponse.parse(
      (
        await app.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vault.id}/annotations?path=${encodeURIComponent('Topics/ArchV2.md')}`,
          headers: authHeaders(app.cookie),
        })
      ).json(),
    );
    const delRes = await app.app.inject({
      method: 'DELETE',
      url: `/api/notes/vaults/${vault.id}/annotations/${created.annotation.id}?path=${encodeURIComponent('Topics/ArchV2.md')}&baseVersion=${encodeURIComponent(listedAfterRestore.version!)}`,
      headers: authHeaders(app.cookie),
    });
    expect(delRes.statusCode).toBe(200);
    expect(fs.existsSync(movedInkAbs)).toBe(false);
    expect(
      fs.existsSync(
        path.join(vault.path, ...annotationInkDirRelPath('Topics/ArchV2.md').split('/')),
      ),
    ).toBe(false);

    // 7. Git sync auto-merge of conflicting .ink/<id>.json (per-file whole-record newer-wins).
    const bareRemote = makeTempDir('pa-ann-ink-bare-');
    const peerDir = makeTempDir('pa-ann-ink-peer-');
    const rootsDir = makeTempDir('pa-ann-ink-roots-');
    tempDirs.push(bareRemote, peerDir, rootsDir);

    git(bareRemote, ['init', '--bare', '-b', 'main']);
    git(peerDir, ['init', '-b', 'main']);
    git(peerDir, ['remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(peerDir, 'InkSync.md'), '# Ink Sync\n\n![[arch.png]]\n', 'utf8');
    const inkId = '01J00000000000000000000099';
    const baseInkRecord: NoteAnnotationInkData = {
      version: 1,
      mode: 'diagram_overlay',
      refWidth: 800,
      refHeight: 400,
      strokes: [baseInk.strokes[0]!],
      updatedAt: '2026-12-10T00:00:00.000Z',
    };
    const peerInkFile = path.join(peerDir, ...annotationInkStrokeRelPath('InkSync.md', inkId).split('/'));
    fs.mkdirSync(path.dirname(peerInkFile), { recursive: true });
    fs.writeFileSync(peerInkFile, serializeAnnotationInkData(baseInkRecord), 'utf8');
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Initial ink note']);
    git(peerDir, ['push', '-u', 'origin', 'main']);

    const syncApp = await createTestApp({ workspaceRoots: [rootsDir], enableNotesSync: false });
    try {
      const cloneRes = await syncApp.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(syncApp.cookie),
        payload: { mode: 'clone', remoteUrl: bareRemote, parentDir: rootsDir, folderName: 'ink-sync' },
      });
      expect(cloneRes.statusCode).toBe(201);
      const syncVault = cloneRes.json() as NoteVaultInfo;
      const localInkFile = path.join(
        syncVault.path,
        ...annotationInkStrokeRelPath('InkSync.md', inkId).split('/'),
      );

      // Remote pushes an older ink edit; local writes a newer ink edit to the same .ink/<id>.json.
      fs.writeFileSync(
        peerInkFile,
        serializeAnnotationInkData({
          ...baseInkRecord,
          strokes: [{ ...baseInk.strokes[0]!, id: 'st_remote_older' }],
          updatedAt: '2026-12-10T01:00:00.000Z',
        }),
        'utf8',
      );
      git(peerDir, ['add', '-A']);
      git(peerDir, ['commit', '-m', 'Remote older ink edit']);
      git(peerDir, ['push', 'origin', 'main']);

      fs.writeFileSync(
        localInkFile,
        serializeAnnotationInkData({
          ...baseInkRecord,
          strokes: [
            { ...baseInk.strokes[0]!, id: 'st_local_newer_1' },
            { ...baseInk.strokes[0]!, id: 'st_local_newer_2' },
          ],
          updatedAt: '2026-12-10T03:00:00.000Z',
        }),
        'utf8',
      );

      const inkSyncRes = await syncApp.context.notesSync.syncVault(syncVault.id, 'manual');
      expect(inkSyncRes.state).toBe('idle');
      expect(inkSyncRes.conflict).toBeNull();
      const mergedInk = JSON.parse(fs.readFileSync(localInkFile, 'utf8')) as NoteAnnotationInkData;
      expect(mergedInk.strokes.map((s) => s.id)).toEqual(['st_local_newer_1', 'st_local_newer_2']);
      expect(mergedInk.updatedAt).toBe('2026-12-10T03:00:00.000Z');
    } finally {
      await syncApp.cleanup();
    }
  });
});
