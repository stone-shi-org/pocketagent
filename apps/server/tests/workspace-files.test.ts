import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MCP_SCOPES,
  WORKSPACE_FILE_MAX_BYTES,
  WorkspaceFileListResponse,
  WorkspaceFilePreviewResponse,
} from '@pocketagent/protocol';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import { ARTIFACT_CSP } from '../src/security-headers.js';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

async function createShellSession(t: TestApp, cwd: string): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { cookie: t.cookie },
    payload: { agent: 'shell', cwd, cols: 80, rows: 24 },
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

describe('PA-395: Read-only session/workspace file listing & bounded preview endpoints', () => {
  let t: TestApp;
  let outsideDir: string;

  beforeEach(async () => {
    t = await createTestApp();
    outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-')));
    fs.writeFileSync(path.join(outsideDir, 'secret-outside.txt'), 'TOP_SECRET_OUTSIDE\n', 'utf8');

    fs.mkdirSync(path.join(t.projectDir, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(t.projectDir, '.git', 'refs'), { recursive: true });
    fs.mkdirSync(path.join(t.projectDir, 'node_modules', 'pkg'), { recursive: true });

    fs.writeFileSync(path.join(t.projectDir, 'README.md'), '# Sample Repo\nHello world\n', 'utf8');
    fs.writeFileSync(
      path.join(t.projectDir, 'src', 'index.ts'),
      'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(t.projectDir, 'src', 'nested', 'helper.swift'),
      'public struct Helper {\n    public let id: Int\n}\n',
      'utf8',
    );
    fs.writeFileSync(path.join(t.projectDir, '.env'), 'API_KEY=super-secret-value\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, '.env.local'), 'LOCAL_SECRET=abc\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, '.env.example'), 'API_KEY=replace-me\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, 'private.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, 'preview.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
    fs.writeFileSync(path.join(t.projectDir, 'binary.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  });

  afterEach(async () => {
    await t.cleanup();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('lists directory entries skipping .git/, node_modules/, secret files, and escaping symlinks with Cache-Control: no-store', async () => {
    fs.symlinkSync(path.join(outsideDir, 'secret-outside.txt'), path.join(t.projectDir, 'escape-file.txt'));
    fs.symlinkSync(outsideDir, path.join(t.projectDir, 'escape-dir'));

    const sessionId = await createShellSession(t, t.projectDir);
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/files`,
      headers: { cookie: t.cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = WorkspaceFileListResponse.parse(res.json());
    expect(body.cwd).toBe(fs.realpathSync(t.projectDir));
    expect(body.path).toBe('');
    expect(body.truncated).toBe(false);

    const names = body.entries.map((e) => e.name);
    expect(names).toContain('src');
    expect(names).toContain('README.md');
    expect(names).toContain('.env.example');
    expect(names).not.toContain('.git');
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('.env');
    expect(names).not.toContain('.env.local');
    expect(names).not.toContain('private.pem');
    expect(names).not.toContain('escape-file.txt');
    expect(names).not.toContain('escape-dir');
    // Directories sort before files in non-recursive listings.
    expect(body.entries[0]?.kind).toBe('dir');
    expect(body.entries[0]?.name).toBe('src');

    // Recursive listing with explicit limit caps cleanly and sets `truncated: true`.
    const recRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/files?recursive=1&limit=3`,
      headers: { cookie: t.cookie },
    });
    expect(recRes.statusCode).toBe(200);
    expect(recRes.headers['cache-control']).toBe('no-store');
    const recBody = WorkspaceFileListResponse.parse(recRes.json());
    expect(recBody.entries).toHaveLength(3);
    expect(recBody.truncated).toBe(true);

    // Subdirectory listing works cleanly.
    const subRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/files?path=src/nested`,
      headers: { cookie: t.cookie },
    });
    expect(subRes.statusCode).toBe(200);
    const subBody = WorkspaceFileListResponse.parse(subRes.json());
    expect(subBody.path).toBe('src/nested');
    expect(subBody.entries.map((e) => e.path)).toEqual(['src/nested/helper.swift']);
  });

  it('serves bounded text previews <= 256 KiB, infers language, and keeps inline image serving backward-compatible', async () => {
    const sessionId = await createShellSession(t, t.projectDir);

    // Normal source file preview (no `mode=text` needed).
    const tsRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent('src/index.ts')}`,
      headers: { cookie: t.cookie },
    });
    expect(tsRes.statusCode).toBe(200);
    expect(tsRes.headers['cache-control']).toBe('no-store');
    const tsBody = WorkspaceFilePreviewResponse.parse(tsRes.json());
    expect(tsBody.path).toBe('src/index.ts');
    expect(tsBody.language).toBe('typescript');
    expect(tsBody.truncated).toBe(false);
    expect(tsBody.lineCount).toBe(4);
    expect(tsBody.content).toContain('export function greet');

    // `.env.example` template is allowed.
    const envExampleRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent('.env.example')}`,
      headers: { cookie: t.cookie },
    });
    expect(envExampleRes.statusCode).toBe(200);
    expect(envExampleRes.json().content).toContain('replace-me');

    // Oversized file (> 256 KiB) is strictly bounded to <= 256 KiB with valid UTF-8 boundary.
    const bigContent = `${'é'.repeat(200_000)}\n`; // ~400 KiB UTF-8
    fs.writeFileSync(path.join(t.projectDir, 'large.txt'), bigContent, 'utf8');
    const bigRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=large.txt`,
      headers: { cookie: t.cookie },
    });
    expect(bigRes.statusCode).toBe(200);
    expect(bigRes.headers['cache-control']).toBe('no-store');
    const bigBody = WorkspaceFilePreviewResponse.parse(bigRes.json());
    expect(bigBody.truncated).toBe(true);
    expect(Buffer.byteLength(bigBody.content, 'utf8')).toBeLessThanOrEqual(WORKSPACE_FILE_MAX_BYTES);
    expect(bigBody.content).not.toContain('\uFFFD');

    // Inline SVG image without `mode=text` still streams raw image with ARTIFACT_CSP.
    const svgImgRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=preview.svg`,
      headers: { cookie: t.cookie },
    });
    expect(svgImgRes.statusCode).toBe(200);
    expect(svgImgRes.headers['cache-control']).toBe('no-store');
    expect(svgImgRes.headers['content-type']).toBe('image/svg+xml');
    expect(svgImgRes.headers['content-security-policy']).toBe(ARTIFACT_CSP);

    // SVG with `mode=text` returns JSON source code preview.
    const svgTextRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=preview.svg&mode=text`,
      headers: { cookie: t.cookie },
    });
    expect(svgTextRes.statusCode).toBe(200);
    const svgBody = WorkspaceFilePreviewResponse.parse(svgTextRes.json());
    expect(svgBody.language).toBe('xml');
    expect(svgBody.content).toContain('<svg');
  });

  it('rejects .. traversal, escaping symlinks, secret .env/key files, .git internals, and binary files', async () => {
    fs.symlinkSync(path.join(outsideDir, 'secret-outside.txt'), path.join(t.projectDir, 'escape-link.txt'));
    fs.symlinkSync(outsideDir, path.join(t.projectDir, 'escape-dir'));
    fs.symlinkSync(path.join(t.projectDir, '.env'), path.join(t.projectDir, 'innocent.txt'));

    const sessionId = await createShellSession(t, t.projectDir);

    // Traversal attempts -> 403
    for (const badPath of [
      '../secret-outside.txt',
      'src/../../secret-outside.txt',
      '/etc/passwd',
      'src\\index.ts',
      '.git/config',
      '.env',
      '.env.local',
      '.env.nonexistent', // Must answer 403 even when missing (no existence oracle).
      'private.pem',
      'escape-link.txt',
      'escape-dir/secret-outside.txt',
      'innocent.txt',
    ]) {
      const res = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(badPath)}&mode=text`,
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode, `file ${badPath}`).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).not.toContain('TOP_SECRET_OUTSIDE');
      expect(res.body).not.toContain('super-secret-value');
    }

    // Directory listing traversal & symlink escape -> 403
    for (const badDir of ['..', '../outside', 'src/../..', 'escape-dir', '.git']) {
      const res = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/files?path=${encodeURIComponent(badDir)}`,
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode, `dir ${badDir}`).toBe(403);
      expect(res.headers['cache-control']).toBe('no-store');
    }

    // Binary file rejected with 415 `binary_file`
    const binRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=binary.dat`,
      headers: { cookie: t.cookie },
    });
    expect(binRes.statusCode).toBe(415);
    expect(binRes.headers['cache-control']).toBe('no-store');
    expect(binRes.json().error.code).toBe('binary_file');

    // PNG in `mode=text` is also rejected with 415 `binary_file`
    fs.writeFileSync(path.join(t.projectDir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const pngTextRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=pic.png&mode=text`,
      headers: { cookie: t.cookie },
    });
    expect(pngTextRes.statusCode).toBe(415);
    expect(pngTextRes.json().error.code).toBe('binary_file');
  });

  it('re-validates resolveWorkspacePath after workspace removal (never trusts persisted session cwd)', async () => {
    const extraRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-wf-extra-')));
    try {
      fs.writeFileSync(path.join(extraRepo, 'hello.txt'), 'hello\n', 'utf8');
      const addRes = await t.app.inject({
        method: 'POST',
        url: '/api/workspaces/add',
        headers: { cookie: t.cookie },
        payload: { path: extraRepo },
      });
      expect(addRes.statusCode).toBe(200);
      const sessionId = await createShellSession(t, extraRepo);

      const okList = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/files`,
        headers: { cookie: t.cookie },
      });
      expect(okList.statusCode).toBe(200);

      expect(t.context.workspaces.remove(extraRepo)).toBe(true);

      const deniedList = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/files`,
        headers: { cookie: t.cookie },
      });
      expect(deniedList.statusCode).toBe(403);
      expect(deniedList.headers['cache-control']).toBe('no-store');

      const deniedFile = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/file?path=hello.txt`,
        headers: { cookie: t.cookie },
      });
      expect(deniedFile.statusCode).toBe(403);
      expect(deniedFile.headers['cache-control']).toBe('no-store');
    } finally {
      fs.rmSync(extraRepo, { recursive: true, force: true });
    }
  });

  it('supports /api/workspaces/files and /api/workspaces/file with the same containment rules', async () => {
    const listRes = await t.app.inject({
      method: 'GET',
      url: `/api/workspaces/files?cwd=${encodeURIComponent(t.projectDir)}`,
      headers: { cookie: t.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.headers['cache-control']).toBe('no-store');
    expect(WorkspaceFileListResponse.parse(listRes.json()).entries.some((e) => e.name === 'README.md')).toBe(true);

    const fileRes = await t.app.inject({
      method: 'GET',
      url: `/api/workspaces/file?cwd=${encodeURIComponent(t.projectDir)}&path=${encodeURIComponent('README.md')}`,
      headers: { cookie: t.cookie },
    });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.headers['cache-control']).toBe('no-store');
    expect(WorkspaceFilePreviewResponse.parse(fileRes.json()).content).toContain('# Sample Repo');

    // Unregistered directory is refused with 403
    const outsideRes = await t.app.inject({
      method: 'GET',
      url: `/api/workspaces/files?cwd=${encodeURIComponent(outsideDir)}`,
      headers: { cookie: t.cookie },
    });
    expect(outsideRes.statusCode).toBe(403);
    expect(outsideRes.headers['cache-control']).toBe('no-store');
  });

  it('enforces cookie & bound Hub pah_ auth only, refusing external tokens, MCP principals, and provision routes', async () => {
    const sessionId = await createShellSession(t, t.projectDir);
    const urls = [
      `/api/sessions/${encodeURIComponent(sessionId)}/files`,
      `/api/sessions/${encodeURIComponent(sessionId)}/file?path=README.md`,
      `/api/workspaces/files?cwd=${encodeURIComponent(t.projectDir)}`,
      `/api/workspaces/file?cwd=${encodeURIComponent(t.projectDir)}&path=README.md`,
    ];

    const bindRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'test-hub' },
    });
    expect(bindRes.statusCode).toBe(200);
    const hubToken = bindRes.json().token as string;

    const pam = t.context.mcpTokens.mint('ext-mcp', [...MCP_SCOPES]);
    const pan = t.context.notesMcpAttach.issue(sessionId, 'vault-1');
    const pax = t.context.pageWatchTokens.mint('ext-pw');
    const fakePhm = 'phm_0123456789abcdef0123456789abcdef';
    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;

    for (const url of urls) {
      // Unauthenticated -> 401
      const anon = await t.app.inject({ method: 'GET', url });
      expect(anon.statusCode, `unauth ${url}`).toBe(401);

      // Bound Hub `pah_` -> 200 with Cache-Control: no-store
      const viaHub = await t.app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${hubToken}` },
      });
      expect(viaHub.statusCode, `pah_ ${url}`).toBe(200);
      expect(viaHub.headers['cache-control']).toBe('no-store');

      // External tokens (`pam_`, `pan_`, `pax_`, `phm_`, raw master bearer) -> 401
      for (const token of [pam.token, pan.token, pax.token, fakePhm, TEST_TOKEN]) {
        const res = await t.app.inject({
          method: 'GET',
          url,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode, `external token on ${url}`).toBe(401);
      }

      // In-process MCP principal (`InternalApiClient`) -> 403
      const viaInternalMcp = await internalApi.request<{ error: { code: string } }>(
        { id: 'mcp-1', label: 'MCP Client', scopes: [...MCP_SCOPES] },
        'GET',
        url,
      );
      expect(viaInternalMcp.status, `internal mcp ${url}`).toBe(403);
      expect(viaInternalMcp.body.error.code).toBe('forbidden');

      // Excluded from Hub provision route allowlist
      const pathOnly = url.split('?')[0]!;
      expect(isAllowedProvisionRoute('GET', pathOnly)).toBe(false);
    }
  });
});
