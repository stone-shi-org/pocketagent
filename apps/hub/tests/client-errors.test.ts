import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientErrorListResponse } from '@pocketagent/protocol';
import {
  createTestHub,
  registerHost,
  startStubBackend,
  type StubBackend,
  type TestHub,
} from './helpers.js';

describe('hub /api/client-errors routes & static asset 404', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('handles /api/client-errors on the Hub origin without proxying to default backend', async () => {
    const backend: StubBackend = await startStubBackend();
    cleanups.push(() => backend.close());
    const hub: TestHub = await createTestHub();
    cleanups.push(() => hub.cleanup());
    registerHost(hub, { id: 'dev01', baseUrl: backend.baseUrl, isDefault: true });

    const unauth = await fetch(`${hub.baseUrl}/api/client-errors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        events: [{ ts: Date.now(), kind: 'react_error', message: 'boom' }],
      }),
    });
    expect(unauth.status).toBe(401);

    const post = await fetch(`${hub.baseUrl}/api/client-errors`, {
      method: 'POST',
      headers: {
        cookie: hub.cookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        events: [
          {
            ts: Date.now(),
            kind: 'react_error',
            message: 'Cannot read properties of null',
            boundary: 'desktop-tab:settings',
            device: 'desktop',
          },
        ],
      }),
    });
    expect(post.status).toBe(200);
    expect(await post.json()).toEqual({ recorded: 1 });
    expect(backend.requests).toHaveLength(0);

    const list = await fetch(`${hub.baseUrl}/api/client-errors`, {
      headers: { cookie: hub.cookie },
    });
    expect(list.status).toBe(200);
    const body = (await list.json()) as ClientErrorListResponse;
    expect(body.total).toBe(1);
    expect(body.errors[0]?.message).toBe('Cannot read properties of null');
    expect(backend.requests).toHaveLength(0);

    const cleared = await fetch(`${hub.baseUrl}/api/client-errors`, {
      method: 'DELETE',
      headers: { cookie: hub.cookie },
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ deleted: 1 });
  });

  it('returns 404 instead of index.html for missing /assets/ chunks on Hub', async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-hub-web-dist-'));
    cleanups.push(async () => fs.rmSync(webDist, { recursive: true, force: true }));
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>Hub</body></html>');

    const hub = await createTestHub({ POCKETAGENT_WEB_DIST: webDist }, { serveStatic: true });
    cleanups.push(() => hub.cleanup());

    const missingChunk = await fetch(`${hub.baseUrl}/assets/HubPage-oldhash.js`);
    expect(missingChunk.status).toBe(404);
    expect(missingChunk.headers.get('content-type')).not.toContain('text/html');
  });
});
