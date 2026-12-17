import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConfigError } from '../src/config/index.js';
import { openDatabase } from '../src/db/index.js';
import { APP_CSP, isValidChromeExtensionId } from '../src/security-headers.js';
import { makeConfig, makeWorkspace } from './helpers.js';

const VALID_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

describe('Chrome extension ID validation and clickjacking protection', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createStaticApp(extensionId?: string) {
    const ws = makeWorkspace();
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ext-web-'));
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
  });

  it('rejects invalid POCKETAGENT_EXTENSION_ID at config load', () => {
    expect(() => makeConfig({ POCKETAGENT_EXTENSION_ID: 'not-a-valid-extension-id' })).toThrow(ConfigError);
  });

  it('keeps every route unframeable (X-Frame-Options: DENY, frame-ancestors none) even when POCKETAGENT_EXTENSION_ID is set', async () => {
    const app = await createStaticApp(VALID_EXT_ID);
    for (const url of ['/', '/health', '/embed', '/embed/', '/api/auth/me']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['content-security-policy'], url).toBe(APP_CSP);
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
    }
  });
});
