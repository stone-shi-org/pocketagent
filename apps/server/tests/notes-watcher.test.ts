import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  NoteDocumentResponse,
  NoteVaultEvent,
  NoteVaultInfo,
  NoteVaultListResponse,
  RescanVaultResponse,
} from '@pocketagent/protocol';
import {
  DEFAULT_MAX_WATCH_DEPTH,
  DEFAULT_NOTES_MAX_WATCH_DEPTH,
  DEFAULT_MAX_WATCHED_DIRS_PER_WORKSPACE,
  type WatchFn,
} from '../src/doc-workspaces/watcher.js';
import { createTestApp, type TestApp } from './helpers.js';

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

interface SseClient {
  events: NoteVaultEvent[];
  waitFor: <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs?: number,
  ) => Promise<T>;
  waitForCount: (
    predicate: (evt: NoteVaultEvent) => boolean,
    count: number,
    timeoutMs?: number,
  ) => Promise<NoteVaultEvent[]>;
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
  expect(response.headers.get('content-type')).toContain('text/event-stream');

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
              // Ignore malformed frames.
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Closed via AbortController or server shutdown.
    }
  })();
  void pump;

  const waitFor = <T extends NoteVaultEvent = NoteVaultEvent>(
    predicate: (evt: NoteVaultEvent) => evt is T,
    timeoutMs = 5_000,
  ): Promise<T> => {
    const found = events.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for SSE event (saw ${events.length} events)`));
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
  };

  const waitForCount = (
    predicate: (evt: NoteVaultEvent) => boolean,
    count: number,
    timeoutMs = 8_000,
  ): Promise<NoteVaultEvent[]> => {
    const matched = events.filter(predicate);
    if (matched.length >= count) return Promise.resolve(matched);
    return new Promise<NoteVaultEvent[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx >= 0) waiters.splice(idx, 1);
        const cur = events.filter(predicate);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${count} SSE events (got ${cur.length} of ${events.length} total)`,
          ),
        );
      }, timeoutMs);
      const check = (): void => {
        const cur = events.filter(predicate);
        if (cur.length >= count) {
          clearTimeout(timer);
          const idx = waiters.indexOf(check);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(cur);
        }
      };
      waiters.push(check);
    });
  };

  return {
    events,
    waitFor,
    waitForCount,
    close: () => ac.abort(),
  };
}

describe('Notes 2: File watcher, reindex on outside edits, and live SSE events (PA-189)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootListeningApp(
    opts?: {
      docWorkspaceWatcherOptions?: Parameters<typeof createTestApp>[11]['docWorkspaceWatcherOptions'];
      plannerLlmFetch?: typeof fetch;
    },
  ): Promise<{ t: TestApp; baseUrl: string }> {
    const t = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      opts?.plannerLlmFetch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        enableDocWorkspaceWatchers: true,
        docWorkspaceWatcherOptions: opts?.docWorkspaceWatcherOptions,
      },
    );
    const address = await t.app.listen({ host: '127.0.0.1', port: 0 });
    cleanups.push(async () => {
      await t.cleanup();
    });
    return { t, baseUrl: address };
  }

  it('reindexes all 50 notes, records external versions, and pushes SSE events on a git pull burst', async () => {
    const embeddingCalls: number[] = [];
    const mockEmbedFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] };
      const inputs = Array.isArray(body.input) ? body.input : [];
      embeddingCalls.push(inputs.length);
      return new Response(
        JSON.stringify({
          data: inputs.map((_, i) => ({
            index: i,
            embedding: [0.25, 0.5, 0.75, 0.1],
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const { t, baseUrl } = await bootListeningApp({
      plannerLlmFetch: mockEmbedFetch,
      docWorkspaceWatcherOptions: { debounceMs: 80, maxWaitMs: 250 },
    });

    // Configure an embedding provider so we can assert embeddings reindex too.
    const embedCfgRes = await fetch(`${baseUrl}/api/planner/settings`, {
      method: 'PATCH',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        embeddingBaseUrl: 'http://embed.local/v1',
        embeddingModelId: 'test-embed-v1',
      }),
    });
    expect(embedCfgRes.status).toBe(200);

    // Build a bare git repo containing 50 notes + 1 to rename + 1 to delete.
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-notes-burst-'));
    tempDirs.push(fixtureDir);
    const seedDir = path.join(fixtureDir, 'seed');
    const bareDir = path.join(fixtureDir, 'vault.git');
    const peerDir = path.join(fixtureDir, 'peer');

    fs.mkdirSync(path.join(seedDir, 'Notes'), { recursive: true });
    for (let i = 1; i <= 50; i++) {
      const num = String(i).padStart(2, '0');
      fs.writeFileSync(path.join(seedDir, 'Notes', `note-${num}.md`), `# Note ${num}\n\nInitial body ${num}.\n`);
    }
    fs.writeFileSync(path.join(seedDir, 'RenameMe.md'), '# Rename Target\n\nStable body for rename detection.\n');
    fs.writeFileSync(path.join(seedDir, 'DeleteMe.md'), '# Delete Target\n\nTo be deleted on pull.\n');
    git(seedDir, ['init', '-b', 'main']);
    git(seedDir, ['add', '-A']);
    git(seedDir, ['commit', '-m', 'Initial 50 notes']);
    git(fixtureDir, ['clone', '--bare', seedDir, bareDir]);
    git(fixtureDir, ['clone', bareDir, peerDir]);

    // Clone vault through the API.
    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'clone',
        remoteUrl: bareDir,
        parentDir: t.workspaceRoot,
        folderName: 'burst-vault',
        name: 'Burst Vault',
      }),
    });
    expect(createRes.status).toBe(201);
    const vault = (await createRes.json()) as NoteVaultInfo;
    expect(vault.watcherStatus?.state).toBe('watching');

    // Enable embeddings mode and wait for initial scan + embeddings to settle.
    const patchRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}`, {
      method: 'PATCH',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ indexMode: 'embeddings' }),
    });
    expect(patchRes.status).toBe(200);
    await t.context.docWorkspaces.scheduleScan(vault.id);
    await t.context.docWorkspaces.scheduleEmbeddingPass(vault.id);
    const callsBeforePull = embeddingCalls.length;

    // Connect browser SSE client.
    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    const connected = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected',
    );
    expect(connected.watcherStatus.state).toBe('watching');

    // Commit a 50-note burst + add + rename + delete in the peer clone and push.
    for (let i = 1; i <= 50; i++) {
      const num = String(i).padStart(2, '0');
      fs.writeFileSync(
        path.join(peerDir, 'Notes', `note-${num}.md`),
        `# Note ${num}\n\nUpdated via git pull bursttoken${num}.\n`,
      );
    }
    fs.writeFileSync(path.join(peerDir, 'BrandNew.md'), '# Brand New\n\nAdded in burst pull.\n');
    fs.renameSync(path.join(peerDir, 'RenameMe.md'), path.join(peerDir, 'MovedNote.md'));
    fs.rmSync(path.join(peerDir, 'DeleteMe.md'));
    git(peerDir, ['add', '-A']);
    git(peerDir, ['commit', '-m', 'Update 50 notes + add/rename/delete']);
    git(peerDir, ['push', 'origin', 'main']);

    // Run `git pull` directly from a shell inside the vault.
    git(vault.path, ['pull', '--ff-only']);

    // Wait for all 50 modified notes' `file_changed` SSE events.
    const changedNotes = await sse.waitForCount(
      (e) => e.type === 'file_changed' && e.path.startsWith('Notes/note-'),
      50,
      10_000,
    );
    expect(new Set(changedNotes.map((e) => (e.type === 'file_changed' ? e.path : ''))).size).toBe(50);

    // Wait for rename, delete, and new-file events as well.
    const renamedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_renamed' }> =>
        e.type === 'file_renamed' && e.fromPath === 'RenameMe.md' && e.toPath === 'MovedNote.md',
    );
    expect(renamedEvt.actor).toBe('external');

    const deletedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_deleted' }> =>
        e.type === 'file_deleted' && e.path === 'DeleteMe.md',
    );
    expect(deletedEvt.actor).toBe('external');

    const createdEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'BrandNew.md',
    );
    expect(createdEvt.created).toBe(true);

    // Verify all 50 notes are reindexed in FTS5 (`doc_chunks`) and recorded as `'external'` versions.
    for (const sample of ['01', '25', '50']) {
      const search = await t.context.docWorkspaces.searchDocuments(vault.id, {
        query: `bursttoken${sample}`,
      });
      expect(search.hits.some((h) => h.path === `Notes/note-${sample}.md`)).toBe(true);

      const versions = t.context.docWorkspaces.listFileVersions(vault.id, `Notes/note-${sample}.md`).versions;
      expect(versions.length).toBeGreaterThanOrEqual(1);
      expect(versions[0]!.actor).toBe('external');
    }

    // Verify Trash captured the externally deleted note.
    const trash = t.context.docWorkspaces.listTrash(vault.id);
    expect(trash.entries.some((entry) => entry.relPath === 'DeleteMe.md')).toBe(true);

    // Verify the open note reads back the updated content matching the SSE event version.
    const note01Evt = changedNotes.find(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'Notes/note-01.md',
    )!;
    const readRes = await fetch(
      `${baseUrl}/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Notes/note-01.md')}`,
      { headers: { cookie: t.cookie } },
    );
    const doc = (await readRes.json()) as NoteDocumentResponse;
    expect(doc.content).toContain('bursttoken01');
    expect(doc.version).toBe(note01Evt.version);

    // Verify embeddings pass ran for the reindexed chunks.
    await t.context.docWorkspaces.scheduleEmbeddingPass(vault.id);
    expect(embeddingCalls.length).toBeGreaterThan(callsBeforePull);
  });

  it('pushes a coding agent edit on an open note within ~1 s and updates search immediately', async () => {
    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: { debounceMs: 100, maxWaitMs: 300 },
    });

    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'new', name: 'Live Vault', parentDir: t.workspaceRoot }),
    });
    const vault = (await createRes.json()) as NoteVaultInfo;

    const noteRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/note`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'OpenNote.md', content: '# Open\n\nOriginal text.\n' }),
    });
    const initialDoc = (await noteRes.json()) as NoteDocumentResponse;

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // Simulate a coding agent editing the open note directly on disk.
    const startedAt = Date.now();
    fs.writeFileSync(
      path.join(vault.path, 'OpenNote.md'),
      '# Open\n\nEdited by coding agent fastagenttoken.\n',
    );

    const evt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'OpenNote.md' && e.version !== initialDoc.version,
      2_000,
    );
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(1_200);
    expect(evt.actor).toBe('external');

    // Verify search already has the updated content and History captured an external version.
    const search = await t.context.docWorkspaces.searchDocuments(vault.id, {
      query: 'fastagenttoken',
    });
    expect(search.hits.some((h) => h.path === 'OpenNote.md')).toBe(true);
    const versions = t.context.docWorkspaces.listFileVersions(vault.id, 'OpenNote.md').versions;
    expect(versions[0]!.actor).toBe('external');
  });

  it('never attaches watches inside .git/, .obsidian/, or .worktrees/ and ignores churn there', async () => {
    const watchedTargets: string[] = [];
    const spyWatch: WatchFn = (target, options, listener) => {
      watchedTargets.push(String(target));
      return fs.watch(target, options, listener);
    };

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        forcePerDirWatch: true,
        watchFn: spyWatch,
      },
    });

    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'new', name: 'Ignore Vault', parentDir: t.workspaceRoot }),
    });
    const vault = (await createRes.json()) as NoteVaultInfo;

    // Create ignored subdirectories and verify none are watched.
    fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, '.worktrees', 'wt-1'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'Notes'), { recursive: true });
    await t.context.docWorkspaces.rescanAndRetryWatcher(vault.id);

    expect(watchedTargets.some((p) => p.includes('.git'))).toBe(false);
    expect(watchedTargets.some((p) => p.includes('.obsidian'))).toBe(false);
    expect(watchedTargets.some((p) => p.includes('.worktrees'))).toBe(false);
    expect(watchedTargets.some((p) => p.endsWith(`${path.sep}Notes`))).toBe(true);

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // Write churn into all three ignored directories.
    fs.writeFileSync(path.join(vault.path, '.git', 'PA_IGNORED_REF'), 'abc123\n');
    fs.writeFileSync(path.join(vault.path, '.obsidian', 'workspace.json'), '{"active":"foo"}');
    fs.writeFileSync(path.join(vault.path, '.worktrees', 'wt-1', 'draft.md'), '# Worktree scratch\n');

    // Wait past debounce window and assert zero file events were emitted.
    await new Promise((r) => setTimeout(r, 250));
    const fileEvents = sse.events.filter((e) => e.type !== 'connected');
    expect(fileEvents).toHaveLength(0);
  });

  it('degrades visibly to periodic rescans on Linux ENOSPC/EMFILE and recovers via rescan', async () => {
    let failWithCode: string | null = 'ENOSPC';
    const fakeWatch: WatchFn = (target, options, listener) => {
      if (failWithCode) {
        const err = Object.assign(new Error(`${failWithCode}: watch limit reached`), {
          code: failWithCode,
        });
        throw err;
      }
      return fs.watch(target, options, listener);
    };

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        degradedRescanIntervalMs: 200,
        forcePerDirWatch: true,
        watchFn: fakeWatch,
      },
    });

    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'new', name: 'Enospc Vault', parentDir: t.workspaceRoot }),
    });
    expect(createRes.status).toBe(201);
    const vault = (await createRes.json()) as NoteVaultInfo;
    expect(vault.watcherStatus?.state).toBe('degraded');
    expect(vault.watcherStatus?.mode).toBe('polling');
    expect(vault.watcherStatus?.errorCode).toBe('ENOSPC');
    expect(vault.watcherStatus?.message).toContain('fs.inotify.max_user_watches');

    // Visible on GET /api/notes/vaults list as well.
    const listRes = await fetch(`${baseUrl}/api/notes/vaults`, { headers: { cookie: t.cookie } });
    const list = (await listRes.json()) as NoteVaultListResponse;
    expect(list.vaults[0]?.watcherStatus?.state).toBe('degraded');

    // Visible on SSE connect.
    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    const connected = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected',
    );
    expect(connected.watcherStatus.state).toBe('degraded');
    expect(connected.watcherStatus.errorCode).toBe('ENOSPC');

    // Even while degraded, periodic polling rescans pick up outside edits!
    fs.writeFileSync(path.join(vault.path, 'PolledNote.md'), '# Polled\n\nPicked up by fallback rescan.\n');
    const polledEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'PolledNote.md',
      2_000,
    );
    expect(polledEvt.created).toBe(true);

    // Recover via POST /api/notes/vaults/:id/rescan once watchers succeed again.
    failWithCode = null;
    const rescanRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/rescan`, {
      method: 'POST',
      headers: { cookie: t.cookie },
    });
    expect(rescanRes.status).toBe(200);
    const rescanBody = (await rescanRes.json()) as RescanVaultResponse;
    expect(rescanBody.ok).toBe(true);
    expect(rescanBody.watcherStatus.state).toBe('watching');

    const recoveredEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'watching',
      2_000,
    );
    expect(recoveredEvt.status.errorCode).toBeNull();
  });

  it('handles async watcher error event (EMFILE), attributes actor on Keep mine, and closes cleanly on shutdown', async () => {
    const fakeWatchers: Array<EventEmitter & { close: () => void }> = [];
    const controllableWatch: WatchFn = () => {
      const ee = new EventEmitter() as EventEmitter & { close: () => void };
      ee.close = () => {
        ee.removeAllListeners();
      };
      fakeWatchers.push(ee);
      return ee as unknown as fs.FSWatcher;
    };

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        degradedRescanIntervalMs: 300,
        forcePerDirWatch: true,
        watchFn: controllableWatch,
      },
    });

    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'new', name: 'Async Err Vault', parentDir: t.workspaceRoot }),
    });
    const vault = (await createRes.json()) as NoteVaultInfo;
    expect(vault.watcherStatus?.state).toBe('watching');

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // Emit an async EMFILE error on the active watcher handle.
    expect(fakeWatchers.length).toBeGreaterThan(0);
    fakeWatchers[0]!.emit('error', Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }));

    const degradedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'degraded',
      2_000,
    );
    expect(degradedEvt.status.errorCode).toBe('EMFILE');

    // Create a note, save via another actor, verify stale save 409s and Keep mine (new baseVersion) succeeds.
    const created = await (
      await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/note`, {
        method: 'POST',
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'Conflict.md', content: 'v1\n' }),
      })
    ).json() as NoteDocumentResponse;

    // Another tab saves v2 -> SSE pushes `file_changed` with actor 'user' and new version.
    const v2Res = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/note`, {
      method: 'PUT',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'Conflict.md', content: 'v2 from tab 2\n', baseVersion: created.version }),
    });
    expect(v2Res.status).toBe(200);
    const v2Event = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'Conflict.md' && e.version !== created.version,
    );
    expect(v2Event.actorLabel).toBe('user');

    // Tab 1 tries to save with stale v1 -> 409 version_conflict.
    const staleRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/note`, {
      method: 'PUT',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'Conflict.md', content: 'my unsaved draft\n', baseVersion: created.version }),
    });
    expect(staleRes.status).toBe(409);

    // Tab 1 chooses "Keep mine" using the SSE event's new version -> succeeds!
    const keepMineRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/note`, {
      method: 'PUT',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'Conflict.md', content: 'my unsaved draft\n', baseVersion: v2Event.version }),
    });
    expect(keepMineRes.status).toBe(200);

    // Shutdown hygiene: closing the server while `sse` is still connected must resolve promptly via `preClose`.
    const cleanupFn = cleanups.pop()!;
    const closeStart = Date.now();
    await cleanupFn();
    expect(Date.now() - closeStart).toBeLessThan(3_000);
    sse.close();
  });

  it('degrades visibly on depth limit (WATCH_DEPTH_LIMIT), keeps polling deep edits, and recovers via rescan', async () => {
    expect(DEFAULT_MAX_WATCH_DEPTH).toBe(16);
    expect(DEFAULT_MAX_WATCHED_DIRS_PER_WORKSPACE).toBe(5_000);

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        degradedRescanIntervalMs: 200,
        maxWatchDepth: 3,
        forcePerDirWatch: true,
      },
    });

    // 1. Create a vault and populate up to the exact depth limit (3); watcher stays healthy ('watching').
    const createRes = await fetch(`${baseUrl}/api/notes/vaults`, {
      method: 'POST',
      headers: { cookie: t.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'new', name: 'Depth Vault', parentDir: t.workspaceRoot }),
    });
    expect(createRes.status).toBe(201);
    const vault = (await createRes.json()) as NoteVaultInfo;
    const existingDir = vault.path;
    fs.mkdirSync(path.join(existingDir, 'd1', 'd2', 'd3'), { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'd1', 'd2', 'd3', 'ok.md'), '# Depth 3\n');
    await t.context.docWorkspaces.rescanAndRetryWatcher(vault.id);
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).state).toBe('watching');
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).errorCode).toBeNull();

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    const connected = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected',
    );
    expect(connected.watcherStatus.state).toBe('watching');

    // 2. Creating depth 4 (exceeds maxWatchDepth=3) degrades visibly instead of silently skipping.
    const deepDir = path.join(existingDir, 'd1', 'd2', 'd3', 'd4');
    fs.mkdirSync(deepDir, { recursive: true });

    const degradedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'degraded',
      3_000,
    );
    expect(degradedEvt.status.mode).toBe('polling');
    expect(degradedEvt.status.errorCode).toBe('WATCH_DEPTH_LIMIT');
    expect(degradedEvt.status.message).toContain('3');

    // Vault list reports degraded watcher status too.
    const listRes = await fetch(`${baseUrl}/api/notes/vaults`, { headers: { cookie: t.cookie } });
    const list = (await listRes.json()) as NoteVaultListResponse;
    const listed = list.vaults.find((v) => v.id === vault.id);
    expect(listed?.watcherStatus?.state).toBe('degraded');
    expect(listed?.watcherStatus?.errorCode).toBe('WATCH_DEPTH_LIMIT');

    // 3. While degraded, periodic polling rescans still detect edits inside the deep folder.
    fs.writeFileSync(path.join(deepDir, 'deep-note.md'), '# Deep\n\nFound via polling depthfallbacktoken.\n');
    const deepEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'd1/d2/d3/d4/deep-note.md',
      3_000,
    );
    expect(deepEvt.created).toBe(true);

    // 4. Retrying while the deep folder still exists keeps the watcher degraded visibly.
    const stillBadRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/rescan`, {
      method: 'POST',
      headers: { cookie: t.cookie },
    });
    expect(stillBadRes.status).toBe(200);
    const stillBadBody = (await stillBadRes.json()) as RescanVaultResponse;
    expect(stillBadBody.watcherStatus.state).toBe('degraded');
    expect(stillBadBody.watcherStatus.errorCode).toBe('WATCH_DEPTH_LIMIT');

    // 5. Removing the deep folder and rescanning recovers back to live watching.
    fs.rmSync(deepDir, { recursive: true, force: true });
    const recoverRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/rescan`, {
      method: 'POST',
      headers: { cookie: t.cookie },
    });
    expect(recoverRes.status).toBe(200);
    const recoverBody = (await recoverRes.json()) as RescanVaultResponse;
    expect(recoverBody.watcherStatus.state).toBe('watching');
    expect(recoverBody.watcherStatus.errorCode).toBeNull();

    const recoveredEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'watching',
      2_000,
    );
    expect(recoveredEvt.status.errorCode).toBeNull();

    // Verify live watching works again after recovery.
    fs.writeFileSync(path.join(existingDir, 'd1', 'd2', 'd3', 'ok.md'), '# Depth 3\n\nRecovered live edit.\n');
    const liveEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'd1/d2/d3/ok.md' && !e.created,
      2_000,
    );
    expect(liveEvt.actor).toBe('external');
  });

  it('degrades visibly on folder-count limit (WATCH_DIR_LIMIT), starts degraded when over cap, and recovers via rescan', async () => {
    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        degradedRescanIntervalMs: 200,
        maxWatchedDirs: 3, // root + 2 subdirs = 3 (exact limit stays watching)
        forcePerDirWatch: true,
      },
    });

    // 1. Vault already exceeding maxWatchedDirs (root + 3 subdirs = 4 > 3) starts degraded immediately.
    const preOverDir = path.join(t.workspaceRoot, 'pre-over-dir-limit');
    fs.mkdirSync(path.join(preOverDir, 'a'), { recursive: true });
    fs.mkdirSync(path.join(preOverDir, 'b'), { recursive: true });
    fs.mkdirSync(path.join(preOverDir, 'c'), { recursive: true });
    const preVault = t.context.docWorkspaces.create({
      name: 'Pre Over Vault',
      path: preOverDir,
      kind: 'notes',
    });
    expect(preVault.watcherStatus?.state).toBe('degraded');
    expect(preVault.watcherStatus?.errorCode).toBe('WATCH_DIR_LIMIT');
    expect(preVault.watcherStatus?.message).toContain('3');

    // 2. Vault at exact maxWatchedDirs (root + 2 subdirs = 3) starts watching.
    const exactDir = path.join(t.workspaceRoot, 'exact-dir-limit');
    fs.mkdirSync(path.join(exactDir, 'sub1'), { recursive: true });
    fs.mkdirSync(path.join(exactDir, 'sub2'), { recursive: true });
    const vault = t.context.docWorkspaces.create({
      name: 'Exact Dir Vault',
      path: exactDir,
      kind: 'notes',
    });
    expect(vault.watcherStatus?.state).toBe('watching');
    expect(vault.watcherStatus?.watchedDirs).toBe(3);

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // 3. Adding a 3rd subdir (total 4 > 3) degrades visibly with WATCH_DIR_LIMIT.
    const extraDir = path.join(exactDir, 'sub3');
    fs.mkdirSync(extraDir, { recursive: true });

    const degradedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'degraded',
      3_000,
    );
    expect(degradedEvt.status.mode).toBe('polling');
    expect(degradedEvt.status.errorCode).toBe('WATCH_DIR_LIMIT');

    // 4. While degraded, edits inside sub3 are still picked up by periodic polling rescans.
    fs.writeFileSync(path.join(extraDir, 'polled.md'), '# Sub3\n\nDetected via polling.\n');
    const polledEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'sub3/polled.md',
      3_000,
    );
    expect(polledEvt.created).toBe(true);

    // 5. Removing sub3 and triggering rescan recovers back to watching with 3 watched dirs.
    fs.rmSync(extraDir, { recursive: true, force: true });
    const recoverRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/rescan`, {
      method: 'POST',
      headers: { cookie: t.cookie },
    });
    expect(recoverRes.status).toBe(200);
    const recoverBody = (await recoverRes.json()) as RescanVaultResponse;
    expect(recoverBody.watcherStatus.state).toBe('watching');
    expect(recoverBody.watcherStatus.watchedDirs).toBe(3);
    expect(recoverBody.watcherStatus.errorCode).toBeNull();

    const recoveredEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'watching',
      2_000,
    );
    expect(recoveredEvt.status.errorCode).toBeNull();
  });

  it('never emits false file_deleted events or tombstones when a vault exceeds the walk entry cap', async () => {
    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: { debounceMs: 60, maxWaitMs: 200 },
    });

    const vaultDir = path.join(t.workspaceRoot, 'walk-cap-vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      const name = `note-${String(i).padStart(2, '0')}.md`;
      fs.writeFileSync(path.join(vaultDir, name), `# Note ${i}\n\nInitial content ${i}.\n`);
    }

    const vault = t.context.docWorkspaces.create({
      name: 'Walk Cap Vault',
      path: vaultDir,
      kind: 'notes',
    });

    // Initial full scan indexes all 10 files.
    await t.context.docWorkspaces.scheduleScan(vault.id, null);
    const countRows = (): number =>
      (
        t.context.db
          .prepare('SELECT COUNT(*) AS cnt FROM doc_files WHERE workspace_id = ?')
          .get(vault.id) as { cnt: number }
      ).cnt;
    expect(countRows()).toBe(10);

    // Lower the notes walk cap below the vault size so subsequent walks truncate at 5 entries.
    t.context.docWorkspaces.setWalkLimitsForTest({ maxNotesWalkEntries: 5 });

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // 1. A full unhinted scan under truncation must NOT prune the unseen 5 files.
    await t.context.docWorkspaces.scheduleScan(vault.id, null);
    expect(countRows()).toBe(10);
    expect(sse.events.filter((e) => e.type === 'file_deleted')).toHaveLength(0);
    expect(t.context.docWorkspaces.listTrash(vault.id).entries).toHaveLength(0);

    // 2. Editing a file beyond the walk cap (`note-09.md`) via the watcher still reindexes and pushes `file_changed`,
    //    with zero false `file_deleted` events for any of the other unwalked files.
    fs.writeFileSync(
      path.join(vaultDir, 'note-09.md'),
      '# Note 9\n\nUpdated beyond cap walkcapupdate09.\n',
    );
    const changedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'note-09.md',
      3_000,
    );
    expect(changedEvt.actor).toBe('external');
    expect(sse.events.filter((e) => e.type === 'file_deleted')).toHaveLength(0);
    expect(countRows()).toBe(10);

    const search = await t.context.docWorkspaces.searchDocuments(vault.id, {
      query: 'walkcapupdate09',
    });
    expect(search.hits.some((h) => h.path === 'note-09.md')).toBe(true);

    // 3. Deleting a specific file beyond the cap (`note-10.md`) prunes ONLY that hinted file, not `note-06..09`.
    fs.rmSync(path.join(vaultDir, 'note-10.md'));
    const deletedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_deleted' }> =>
        e.type === 'file_deleted' && e.path === 'note-10.md',
      3_000,
    );
    expect(deletedEvt.actor).toBe('external');
    expect(sse.events.filter((e) => e.type === 'file_deleted').map((e) => (e.type === 'file_deleted' ? e.path : ''))).toEqual([
      'note-10.md',
    ]);
    expect(countRows()).toBe(9);
  });

  it('skips hidden and gitignored folders when attaching watches so .venv/, .trash/, and build/ never burn watches or trigger limits', async () => {
    const watchedTargets: string[] = [];
    const spyWatch: WatchFn = (target, options, listener) => {
      watchedTargets.push(String(target));
      return fs.watch(target, options, listener);
    };

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 50,
        maxWaitMs: 150,
        degradedRescanIntervalMs: 200,
        maxWatchDepth: 3,
        maxWatchedDirs: 4, // root + Notes + generated + generated/sub1 = 4; ignored subtrees exceed BOTH caps if walked
        forcePerDirWatch: true,
        watchFn: spyWatch,
      },
    });

    const vaultDir = path.join(t.workspaceRoot, 'ignored-dirs-vault');
    fs.mkdirSync(path.join(vaultDir, 'Notes'), { recursive: true });
    // Deep & wide hidden directories (exceed both maxWatchDepth=3 and maxWatchedDirs=3)
    fs.mkdirSync(path.join(vaultDir, '.venv', 'lib', 'python3', 'site-packages', 'pkg1'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, '.venv', 'lib', 'python3', 'site-packages', 'pkg2'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, '.trash', 'a', 'b', 'c', 'd', 'e'), { recursive: true });
    // Deep & wide gitignored directories (exceed both maxWatchDepth=3 and maxWatchedDirs=3)
    fs.mkdirSync(path.join(vaultDir, 'build', 'c1', 'c2', 'c3', 'c4'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'build', 'x1'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'build', 'x2'), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, 'generated', 'sub1'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, '.gitignore'), 'build/\ngenerated/\n');
    fs.writeFileSync(path.join(vaultDir, 'Notes', 'hello.md'), '# Hello\n');
    git(vaultDir, ['init', '-b', 'main']);

    const vault = t.context.docWorkspaces.create({
      name: 'Ignored Dirs Vault',
      path: vaultDir,
      kind: 'notes',
    });
    expect(vault.watcherStatus?.state).toBe('watching');
    expect(vault.watcherStatus?.errorCode).toBeNull();
    expect(vault.watcherStatus?.watchedDirs).toBe(2); // root + Notes only
    expect(watchedTargets.some((p) => p.includes('.venv'))).toBe(false);
    expect(watchedTargets.some((p) => p.includes('.trash'))).toBe(false);
    expect(watchedTargets.some((p) => p.includes(`${path.sep}build`))).toBe(false);
    expect(watchedTargets.some((p) => p.includes(`${path.sep}generated`))).toBe(false);

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');
    await t.context.docWorkspaces.scheduleScan(vault.id, null);
    const eventsBeforeChurn = sse.events.length;

    // Runtime creation and writes inside hidden and gitignored folders must not degrade or emit events.
    fs.mkdirSync(path.join(vaultDir, '.hidden-new', 'x', 'y', 'z', 'w'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, '.hidden-new', 'x', 'y', 'z', 'w', 'note.md'), '# Hidden\n');
    fs.mkdirSync(path.join(vaultDir, 'build', 'runtime-new', 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'build', 'runtime-new', 'out.md'), '# Build artifact\n');

    await new Promise((r) => setTimeout(r, 250));
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).state).toBe('watching');
    const churnEvents = sse.events.slice(eventsBeforeChurn).filter((e) => e.type !== 'watcher_status');
    expect(churnEvents).toHaveLength(0);

    // Editing `.gitignore` to un-ignore `generated/` causes the watcher to pick it up and live-watch edits there.
    fs.writeFileSync(path.join(vaultDir, '.gitignore'), 'build/\n');
    fs.writeFileSync(path.join(vaultDir, 'generated', 'live.md'), '# Unignored\n\nNow visible.\n');
    const unignoredEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === 'generated/live.md',
      3_000,
    );
    expect(unignoredEvt.created).toBe(true);
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).state).toBe('watching');
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).watchedDirs).toBe(4);

    // Re-ignoring `generated/` via `.gitignore` closes its handles on sync.
    fs.writeFileSync(path.join(vaultDir, '.gitignore'), 'build/\ngenerated/\n');
    await t.context.docWorkspaces.scheduleScan(vault.id, null);
    expect(t.context.docWorkspaces.getWatcherStatus(vault.id).watchedDirs).toBe(2);
  });

  it('aligns Notes vault watch depth with MAX_NOTES_WALK_DEPTH (32) instead of degrading at depth 17', async () => {
    expect(DEFAULT_MAX_WATCH_DEPTH).toBe(16);
    expect(DEFAULT_NOTES_MAX_WATCH_DEPTH).toBe(32);

    // No maxWatchDepth override: Notes vault inherits aligned depth limit (32).
    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: {
        debounceMs: 60,
        maxWaitMs: 200,
        degradedRescanIntervalMs: 200,
        forcePerDirWatch: true,
      },
    });

    const vaultDir = path.join(t.workspaceRoot, 'aligned-depth-vault');
    const segments20 = Array.from({ length: 20 }, (_, i) => `d${String(i + 1).padStart(2, '0')}`);
    const dir20 = path.join(vaultDir, ...segments20);
    fs.mkdirSync(dir20, { recursive: true });
    const note20Rel = `${segments20.join('/')}/deep20.md`;
    fs.writeFileSync(path.join(dir20, 'deep20.md'), '# Depth 20\n\nInitial.\n');

    const vault = t.context.docWorkspaces.create({
      name: 'Aligned Depth Vault',
      path: vaultDir,
      kind: 'notes',
    });
    expect(vault.watcherStatus?.state).toBe('watching');
    expect(vault.watcherStatus?.errorCode).toBeNull();
    expect(vault.watcherStatus?.watchedDirs).toBe(21); // root + 20 nested dirs

    await t.context.docWorkspaces.scheduleScan(vault.id, null);

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    // Editing a note at depth 20 triggers live reload immediately (not degraded polling).
    fs.writeFileSync(path.join(dir20, 'deep20.md'), '# Depth 20\n\nLive edit aligneddepth20token.\n');
    const liveEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'file_changed' }> =>
        e.type === 'file_changed' && e.path === note20Rel && !e.created,
      2_000,
    );
    expect(liveEvt.actor).toBe('external');

    const search = await t.context.docWorkspaces.searchDocuments(vault.id, {
      query: 'aligneddepth20token',
    });
    expect(search.hits.some((h) => h.path === note20Rel)).toBe(true);

    // Extending past depth 32 (depth 33) degrades visibly with WATCH_DEPTH_LIMIT mentioning 32, and recovers on rescan.
    const extraSegments = Array.from({ length: 13 }, (_, i) => `d${String(i + 21).padStart(2, '0')}`);
    const dir33 = path.join(dir20, ...extraSegments);
    fs.mkdirSync(dir33, { recursive: true });

    const degradedEvt = await sse.waitFor(
      (e): e is Extract<NoteVaultEvent, { type: 'watcher_status' }> =>
        e.type === 'watcher_status' && e.status.state === 'degraded',
      3_000,
    );
    expect(degradedEvt.status.errorCode).toBe('WATCH_DEPTH_LIMIT');
    expect(degradedEvt.status.message).toContain('32');

    // Removing the depth-33 folder and rescanning recovers back to live watching at depth 32.
    fs.rmSync(dir33, { recursive: true, force: true });
    const recoverRes = await fetch(`${baseUrl}/api/notes/vaults/${vault.id}/rescan`, {
      method: 'POST',
      headers: { cookie: t.cookie },
    });
    expect(recoverRes.status).toBe(200);
    const recoverBody = (await recoverRes.json()) as RescanVaultResponse;
    expect(recoverBody.watcherStatus.state).toBe('watching');
    expect(recoverBody.watcherStatus.errorCode).toBeNull();
    expect(recoverBody.watcherStatus.watchedDirs).toBe(33); // root + 32 nested dirs
  });

  it('never emits false file_deleted SSE events or tombstones when a subfolder becomes unreadable', async () => {
    // chmod 0o000 does not restrict root; skip permission-denial check only if running as uid 0.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;

    const { t, baseUrl } = await bootListeningApp({
      docWorkspaceWatcherOptions: { debounceMs: 50, maxWaitMs: 150 },
    });

    const vaultDir = path.join(t.workspaceRoot, 'unreadable-subdir-vault');
    const privateDir = path.join(vaultDir, 'Private');
    fs.mkdirSync(privateDir, { recursive: true });
    fs.writeFileSync(path.join(privateDir, 'secret.md'), '# Secret\n\nMust not be tombstoned.\n');
    fs.writeFileSync(path.join(vaultDir, 'Public.md'), '# Public\n\nAlways readable.\n');

    const vault = t.context.docWorkspaces.create({
      name: 'Unreadable Vault',
      path: vaultDir,
      kind: 'notes',
    });
    await t.context.docWorkspaces.scheduleScan(vault.id, null);

    const sse = await openVaultSse(baseUrl, t.cookie, vault.id);
    cleanups.push(async () => sse.close());
    await sse.waitFor((e): e is Extract<NoteVaultEvent, { type: 'connected' }> => e.type === 'connected');

    fs.chmodSync(privateDir, 0o000);
    try {
      await t.context.docWorkspaces.scheduleScan(vault.id, null);
      expect(sse.events.filter((e) => e.type === 'file_deleted')).toHaveLength(0);
      expect(t.context.docWorkspaces.listTrash(vault.id).entries).toHaveLength(0);
      const row = t.context.db
        .prepare('SELECT rel_path FROM doc_files WHERE workspace_id = ? AND rel_path = ?')
        .get(vault.id, 'Private/secret.md') as { rel_path: string } | undefined;
      expect(row?.rel_path).toBe('Private/secret.md');
    } finally {
      fs.chmodSync(privateDir, 0o755);
    }
  });
});
