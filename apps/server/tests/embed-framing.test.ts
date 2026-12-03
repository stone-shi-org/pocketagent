import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConfigError } from '../src/config/index.js';
import { openDatabase } from '../src/db/index.js';
import { APP_CSP, buildEmbedCsp, isValidChromeExtensionId } from '../src/security-headers.js';
import { makeConfig, makeWorkspace } from './helpers.js';

const VALID_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('embed framing security headers (PA-214)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createStaticApp(extensionId?: string) {
    const ws = makeWorkspace();
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-embed-web-'));
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body>PocketAgent</body></html>');
    const config = makeConfig({
      POCKETAGENT_WORKSPACE_ROOTS: ws.root,
      POCKETAGENT_WEB_DIST: webDist,
      ...(extensionId ? { POCKETAGENT_EXTENSION_ID: extensionId } : {}),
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
      fs.rmSync(webDist, { recursive: true, force: true });
      ws.cleanup();
    });
    return app;
  }

  it('validates Chrome extension IDs strictly', () => {
    expect(isValidChromeExtensionId(VALID_EXT_ID)).toBe(true);
    expect(isValidChromeExtensionId('a'.repeat(31))).toBe(false);
    expect(isValidChromeExtensionId('a'.repeat(33))).toBe(false);
    expect(isValidChromeExtensionId('q'.repeat(32))).toBe(false);
    expect(isValidChromeExtensionId('A'.repeat(32))).toBe(false);
    expect(isValidChromeExtensionId(`${VALID_EXT_ID}; script-src *`)).toBe(false);
    expect(() => buildEmbedCsp('bad-id')).toThrow(/Invalid Chrome extension ID/);
  });

  it('rejects invalid POCKETAGENT_EXTENSION_ID at config load', () => {
    expect(() => makeConfig({ POCKETAGENT_EXTENSION_ID: 'not-a-valid-extension-id' })).toThrow(ConfigError);
  });

  it('keeps /embed/ unframeable (fail-closed) when POCKETAGENT_EXTENSION_ID is unset', async () => {
    const app = await createStaticApp();
    for (const url of ['/embed', '/embed/', '/', '/health']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['content-security-policy'], url).toBe(APP_CSP);
    }
  });

  it('allows framing only on /embed and /embed/ for the pinned extension ID', async () => {
    const app = await createStaticApp(VALID_EXT_ID);
    const expectedEmbedCsp = buildEmbedCsp(VALID_EXT_ID);

    for (const url of ['/embed', '/embed/']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['x-frame-options'], url).toBeUndefined();
      expect(res.headers['content-security-policy'], url).toBe(expectedEmbedCsp);
      expect(String(res.headers['content-security-policy'])).toContain(
        `frame-ancestors chrome-extension://${VALID_EXT_ID}`,
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }

    // Every other route keeps X-Frame-Options: DENY and frame-ancestors 'none'.
    for (const url of ['/', '/health', '/api/auth/me', '/embed/other', '/embedded']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['content-security-policy'], url).toBe(APP_CSP);
    }
  });
});
