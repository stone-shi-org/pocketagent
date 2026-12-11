import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientErrorListResponse } from '@pocketagent/protocol';
import { CLIENT_ERRORS_DDL, ClientErrorStore } from '@pocketagent/node-kit';
import Database from 'better-sqlite3';
import { buildApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { createTestApp, makeConfig, makeWorkspace, type TestApp } from './helpers.js';

describe('ClientErrorStore retention and filtering', () => {
  it('stores, clamps, filters by device/kind, prunes by age/cap, and clears', () => {
    const db = new Database(':memory:');
    db.exec(CLIENT_ERRORS_DDL);

    let nowMs = 1_700_000_000_000;
    const store = new ClientErrorStore(db, {
      retentionDays: 7,
      maxRows: 3,
      now: () => nowMs,
    });

    const recorded = store.recordBatch(
      [
        {
          ts: nowMs + 999_999_999, // clamped to receivedAt + 5 min skew
          kind: 'react_error',
          message: 'Cannot read properties of undefined',
          name: 'TypeError',
          stack: 'TypeError: ...\n  at App.tsx:10',
          componentStack: '\n    at SettingsPage',
          boundary: 'desktop-tab:settings',
          route: '/#/settings',
          appVersion: 'abc123',
          device: 'desktop',
          viewport: '1440x900@2',
          extra: { online: true },
        },
        {
          ts: nowMs - 1000,
          kind: 'chunk_load_error',
          message: 'Importing a module script failed.',
          device: 'mobile',
          boundary: 'lazy:NotesVaultPage',
        },
      ],
      { fallbackUserAgent: 'Mozilla/5.0 (iPhone)', sessionPrefix: 'abcd1234ef56' },
    );
    expect(recorded).toBe(2);

    const all = store.list();
    expect(all.total).toBe(2);
    expect(all.errors[0]?.ts).toBeLessThanOrEqual(nowMs + 5 * 60_000);
    expect(all.errors[0]?.userAgent).toBe('Mozilla/5.0 (iPhone)');
    expect(all.errors[0]?.sessionPrefix).toBe('abcd1234ef56');

    const mobileOnly = store.list({ device: 'mobile' });
    expect(mobileOnly.total).toBe(1);
    expect(mobileOnly.errors[0]?.kind).toBe('chunk_load_error');

    const reactOnly = store.list({ kind: 'react_error' });
    expect(reactOnly.total).toBe(1);

    // Advance 8 days and add 3 more rows: old 2 expire by age and maxRows=3 keeps newest 3.
    nowMs += 8 * 24 * 60 * 60 * 1000;
    store.recordBatch([
      { ts: nowMs, kind: 'window_error', message: 'e1', device: 'desktop' },
      { ts: nowMs + 1, kind: 'window_error', message: 'e2', device: 'desktop' },
      { ts: nowMs + 2, kind: 'window_error', message: 'e3', device: 'mobile' },
      { ts: nowMs + 3, kind: 'window_error', message: 'e4', device: 'mobile' },
    ]);

    const afterPrune = store.list({ limit: 10 });
    expect(afterPrune.total).toBe(3);
    expect(afterPrune.errors.map((e) => e.message)).toEqual(['e4', 'e3', 'e2']);

    expect(store.clear()).toBe(3);
    expect(store.list().total).toBe(0);
    db.close();
  });
});

describe('server /api/client-errors routes & static asset 404', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function boot(
    opts: { loggerStream?: NodeJS.WritableStream; webDistPath?: string } = {},
  ): Promise<TestApp> {
    const t = await createTestApp(
      opts.webDistPath ? { POCKETAGENT_WEB_DIST: opts.webDistPath } : undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      opts.loggerStream,
    );
    cleanups.push(t.cleanup);
    return t;
  }

  it('requires an authenticated browser cookie session', async () => {
    const t = await boot();

    const unauth = await t.app.inject({
      method: 'POST',
      url: '/api/client-errors',
      payload: {
        events: [{ ts: Date.now(), kind: 'window_error', message: 'boom' }],
      },
    });
    expect(unauth.statusCode).toBe(401);

    const mcpCreated = await t.app.inject({
      method: 'POST',
      url: '/api/mcp/tokens',
      headers: { cookie: t.cookie },
      payload: { label: 'test-client', scopes: ['read'] },
    });
    expect(mcpCreated.statusCode).toBe(201);
    const { token: mcpToken } = mcpCreated.json() as { token: string };

    const viaMcp = await t.app.inject({
      method: 'POST',
      url: '/api/client-errors',
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: {
        events: [{ ts: Date.now(), kind: 'window_error', message: 'boom' }],
      },
    });
    expect(viaMcp.statusCode).toBe(401);
  });

  it('records, lists, exports JSONL, logs a warning, and clears client errors', async () => {
    const chunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const t = await boot({ loggerStream: logStream });

    const postRes = await t.app.inject({
      method: 'POST',
      url: '/api/client-errors',
      headers: {
        cookie: t.cookie,
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      },
      payload: {
        events: [
          {
            ts: Date.now(),
            kind: 'chunk_load_error',
            message: 'Importing a module script failed.',
            boundary: 'lazy:SettingsPage',
            route: '/#/settings',
            appVersion: 'deadbeef',
            device: 'mobile',
          },
        ],
      },
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.json()).toEqual({ recorded: 1 });

    const listRes = await t.app.inject({
      method: 'GET',
      url: '/api/client-errors?device=mobile',
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as ClientErrorListResponse;
    expect(listBody.total).toBe(1);
    expect(listBody.errors[0]).toMatchObject({
      kind: 'chunk_load_error',
      message: 'Importing a module script failed.',
      boundary: 'lazy:SettingsPage',
      device: 'mobile',
    });

    const jsonlRes = await t.app.inject({
      method: 'GET',
      url: '/api/client-errors?format=jsonl',
      headers: { cookie: t.cookie },
    });
    expect(jsonlRes.statusCode).toBe(200);
    expect(jsonlRes.headers['content-type']).toContain('application/x-ndjson');
    const lines = jsonlRes.body.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).message).toBe('Importing a module script failed.');

    const logs = chunks.join('');
    expect(logs).toContain('frontend client error reported');
    expect(logs).toContain('Importing a module script failed.');

    const clearRes = await t.app.inject({
      method: 'DELETE',
      url: '/api/client-errors',
      headers: { cookie: t.cookie },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toEqual({ deleted: 1 });

    const afterClear = await t.app.inject({
      method: 'GET',
      url: '/api/client-errors',
      headers: { cookie: t.cookie },
    });
    expect((afterClear.json() as ClientErrorListResponse).total).toBe(0);
  });

  it('returns 404 instead of index.html for missing /assets/ chunks', async () => {
    const ws = makeWorkspace();
    cleanups.push(async () => ws.cleanup());
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-web-dist-'));
    cleanups.push(async () => fs.rmSync(webDist, { recursive: true, force: true }));
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');

    const config = makeConfig({
      POCKETAGENT_WORKSPACE_ROOTS: ws.root,
      POCKETAGENT_WEB_DIST: webDist,
    });
    const db = openDatabase(':memory:');
    const { app } = await buildApp({
      config,
      db,
      serveStatic: true,
      plannerWorkspacesRoot: path.join(ws.root, 'planner-workspaces'),
      plannerSkillsRoot: path.join(ws.root, 'planner-skills'),
      attachmentStagingDir: path.join(ws.root, 'attachment-staging'),
      docWorkspacesRoot: path.join(ws.root, 'doc-workspaces'),
      enableDocWorkspaceWatchers: false,
      enableNotesSync: false,
      disableAttachmentRetention: true,
      plannerAiTitles: false,
      browserOptions: { findExecutable: () => null },
    });
    cleanups.push(async () => {
      await app.close();
      db.close();
    });

    const missingChunk = await app.inject({
      method: 'GET',
      url: '/assets/SettingsPage-stale123.js',
    });
    expect(missingChunk.statusCode).toBe(404);
    expect(missingChunk.headers['content-type']).not.toContain('text/html');

    const spaRoute = await app.inject({
      method: 'GET',
      url: '/some-spa-path',
    });
    expect(spaRoute.statusCode).toBe(200);
    expect(spaRoute.headers['content-type']).toContain('text/html');
  });
});
