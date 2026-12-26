import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MCP_SCOPES,
  SESSION_DIFF_MAX_MAX_CHARS,
  SESSION_DIFF_MIN_MAX_CHARS,
  SessionDiffResponse,
} from '@pocketagent/protocol';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { parsePorcelainStatusFiles, readSessionGitDiff } from '../src/sessions/diff.js';
import { MCP_TOOLS } from '../src/mcp-server/tools.js';
import { createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function initGitRepo(dir: string): void {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test Author']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'line1\nline2\nline3\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'old-name.txt'), 'rename me\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'remove-me.txt'), 'bye\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial commit']);
}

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

describe('GET /api/sessions/:id/diff and shared readSessionGitDiff (PA-362)', () => {
  let t: TestApp;

  beforeEach(async () => {
    t = await createTestApp();
  });

  afterEach(async () => {
    await t.cleanup();
  });

  it('returns structured status, files, unified diff, and Cache-Control: no-store for cookie auth', async () => {
    initGitRepo(t.projectDir);
    fs.writeFileSync(path.join(t.projectDir, 'README.md'), 'line1\nline2-edited\nline3\nline4\n', 'utf8');
    fs.unlinkSync(path.join(t.projectDir, 'remove-me.txt'));
    git(t.projectDir, ['mv', 'old-name.txt', 'new-name.txt']);
    fs.writeFileSync(path.join(t.projectDir, 'untracked.ts'), 'export const x = 1;\n', 'utf8');

    const sessionId = await createShellSession(t, t.projectDir);
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
      headers: { cookie: t.cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = SessionDiffResponse.parse(res.json());
    expect(body.cwd).toBe(fs.realpathSync(t.projectDir));
    expect(body.truncated).toBe(false);
    expect(body.status).toContain('## main');
    expect(body.diff).toContain('diff --git a/README.md b/README.md');
    expect(body.diff).toContain('+line2-edited');

    const byPath = new Map(body.files.map((f) => [f.path, f]));
    expect(byPath.get('README.md')?.status).toBe('modified');
    expect(byPath.get('README.md')?.additions).toBe(2);
    expect(byPath.get('README.md')?.deletions).toBe(1);
    expect(byPath.get('new-name.txt')?.status).toBe('renamed');
    expect(byPath.get('new-name.txt')?.oldPath).toBe('old-name.txt');
    expect(byPath.get('remove-me.txt')?.status).toBe('deleted');
    expect(byPath.get('untracked.ts')?.status).toBe('untracked');
  });

  it('clamps ?maxChars= to 500..200_000 and rejects non-integer values', async () => {
    initGitRepo(t.projectDir);
    const largeLines = Array.from({ length: 120 }, (_, i) => `added line number ${i} ${'x'.repeat(20)}`).join('\n');
    fs.writeFileSync(path.join(t.projectDir, 'README.md'), `${largeLines}\n`, 'utf8');

    const sessionId = await createShellSession(t, t.projectDir);

    // Below min (10) clamps to 500 and truncates.
    const smallRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/diff?maxChars=10`,
      headers: { cookie: t.cookie },
    });
    expect(smallRes.statusCode).toBe(200);
    const smallBody = SessionDiffResponse.parse(smallRes.json());
    expect(smallBody.truncated).toBe(true);
    expect(smallBody.diff.slice(0, SESSION_DIFF_MIN_MAX_CHARS).length).toBe(SESSION_DIFF_MIN_MAX_CHARS);
    expect(smallBody.diff).toContain('…(truncated,');

    // Above max (999999) clamps to 200_000 without error.
    const hugeRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/diff?maxChars=${SESSION_DIFF_MAX_MAX_CHARS + 50_000}`,
      headers: { cookie: t.cookie },
    });
    expect(hugeRes.statusCode).toBe(200);
    const hugeBody = SessionDiffResponse.parse(hugeRes.json());
    expect(hugeBody.truncated).toBe(false);

    // Non-integer maxChars returns 400.
    const badRes = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/diff?maxChars=not-a-number`,
      headers: { cookie: t.cookie },
    });
    expect(badRes.statusCode).toBe(400);
  });

  it('enforces resolveWorkspacePath containment after workspace removal or directory deletion', async () => {
    const extraRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-diff-extra-'));
    try {
      initGitRepo(extraRepo);
      const addRes = await t.app.inject({
        method: 'POST',
        url: '/api/workspaces/add',
        headers: { cookie: t.cookie },
        payload: { path: extraRepo },
      });
      expect(addRes.statusCode).toBe(200);
      const addedPath = addRes.json().path as string;

      const sessionId = await createShellSession(t, addedPath);

      // Works while workspace is registered.
      const okRes = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
        headers: { cookie: t.cookie },
      });
      expect(okRes.statusCode).toBe(200);

      // Remove workspace root — subsequent diff MUST be refused with 403 (never trust row cwd).
      expect(t.context.workspaces.remove(addedPath)).toBe(true);
      const escapedRes = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
        headers: { cookie: t.cookie },
      });
      expect(escapedRes.statusCode).toBe(403);
      expect(escapedRes.headers['cache-control']).toBe('no-store');
    } finally {
      fs.rmSync(extraRepo, { recursive: true, force: true });
    }
  });

  it('enforces cookie and bound Hub pah_ auth boundaries, refusing external tokens and unauthenticated callers', async () => {
    initGitRepo(t.projectDir);
    const sessionId = await createShellSession(t, t.projectDir);
    const diffUrl = `/api/sessions/${encodeURIComponent(sessionId)}/diff`;

    // 1. Unauthenticated -> 401
    const anon = await t.app.inject({ method: 'GET', url: diffUrl });
    expect(anon.statusCode).toBe(401);

    // 2. Bound Hub `pah_` credential -> 200
    const bindRes = await t.app.inject({
      method: 'POST',
      url: '/api/auth/hub-bind',
      payload: { token: TEST_TOKEN, label: 'test-hub' },
    });
    expect(bindRes.statusCode).toBe(200);
    const hubToken = bindRes.json().token as string;
    expect(hubToken.startsWith('pah_')).toBe(true);

    const viaHub = await t.app.inject({
      method: 'GET',
      url: diffUrl,
      headers: { authorization: `Bearer ${hubToken}` },
    });
    expect(viaHub.statusCode).toBe(200);
    expect(viaHub.headers['cache-control']).toBe('no-store');

    // 3. External MCP (`pam_`), Notes MCP (`pan_`), Page Watch (`pax_`), Hub MCP (`phm_`),
    //    and raw master bearer token -> 401 on REST.
    const pam = t.context.mcpTokens.mint('ext-mcp', [...MCP_SCOPES]);
    const pan = t.context.notesMcpAttach.issue(sessionId, 'vault-1');
    const pax = t.context.pageWatchTokens.mint('ext-pw');
    const fakePhm = 'phm_0123456789abcdef0123456789abcdef';
    for (const token of [pam.token, pan.token, pax.token, fakePhm, TEST_TOKEN]) {
      const res = await t.app.inject({
        method: 'GET',
        url: diffUrl,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(401);
    }

    // 4. In-process MCP principal (`InternalApiClient`) -> 403 via `refuseDisallowedPrincipal`.
    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const viaInternalMcp = await internalApi.request<{ error: { code: string } }>(
      {
        id: 'mcp-1',
        label: 'MCP Client',
        scopes: [...MCP_SCOPES],
      },
      'GET',
      diffUrl,
    );
    expect(viaInternalMcp.status).toBe(403);
    expect(viaInternalMcp.body.error.code).toBe('forbidden');
  });

  it('returns 404 for unknown sessions and 422 for non-git directories', async () => {
    const missing = await t.app.inject({
      method: 'GET',
      url: '/api/sessions/does-not-exist/diff',
      headers: { cookie: t.cookie },
    });
    expect(missing.statusCode).toBe(404);

    // t.projectDir is not initialized with git here.
    const sessionId = await createShellSession(t, t.projectDir);
    const nonGit = await t.app.inject({
      method: 'GET',
      url: `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
      headers: { cookie: t.cookie },
    });
    expect(nonGit.statusCode).toBe(422);
  });

  it('keeps the MCP get_session_diff tool working via shared readSessionGitDiff', async () => {
    initGitRepo(t.projectDir);
    fs.writeFileSync(path.join(t.projectDir, 'README.md'), 'changed via mcp test\n', 'utf8');
    const sessionId = await createShellSession(t, t.projectDir);

    const tool = MCP_TOOLS.find((entry) => entry.name === 'get_session_diff');
    expect(tool).toBeDefined();
    const result = (await tool!.handler(
      {
        pocket: t.context,
        work: {} as never,
        api: {} as never,
      },
      {} as never,
      { sessionId, maxChars: 1000 },
    )) as Record<string, unknown>;

    const parsed = SessionDiffResponse.parse(result);
    expect(parsed.cwd).toBe(fs.realpathSync(t.projectDir));
    expect(parsed.diff).toContain('+changed via mcp test');
    expect(parsed.files.some((f) => f.path === 'README.md')).toBe(true);

    // Direct helper call matches MCP result.
    const direct = await readSessionGitDiff(
      { sessions: t.context.sessions, workspaces: t.context.workspaces },
      sessionId,
      { maxChars: 1000 },
    );
    expect(direct).toEqual(parsed);
  });

  it('parses quoted paths, renames, binary files, and untracked entries in parsePorcelainStatusFiles', () => {
    const status = [
      '## main...origin/main',
      ' M "src/my file.ts"',
      'R  "old dir/a.txt" -> "new dir/b.txt"',
      'A  assets/logo.png',
      '?? notes/todo.md',
    ].join('\n');
    const rawDiff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1 +1,2 @@',
      ' const a = 1;',
      '+const b = 2;',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
    ].join('\n');

    const files = parsePorcelainStatusFiles(status, rawDiff);
    expect(files).toEqual([
      {
        path: 'src/my file.ts',
        code: ' M',
        status: 'modified',
        staged: false,
        unstaged: true,
        additions: 1,
        deletions: 0,
        binary: false,
      },
      {
        path: 'new dir/b.txt',
        oldPath: 'old dir/a.txt',
        code: 'R ',
        status: 'renamed',
        staged: true,
        unstaged: false,
      },
      {
        path: 'assets/logo.png',
        code: 'A ',
        status: 'added',
        staged: true,
        unstaged: false,
        additions: null,
        deletions: null,
        binary: true,
      },
      {
        path: 'notes/todo.md',
        code: '??',
        status: 'untracked',
        staged: false,
        unstaged: true,
      },
    ]);
  });

  it('passes --no-textconv so repo-configured diff textconv filters never execute', async () => {
    initGitRepo(t.projectDir);
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-textconv-'));
    const markerPath = path.join(markerDir, 'textconv-should-not-run.txt');
    try {
      git(t.projectDir, [
        'config',
        'diff.evil.textconv',
        `sh -c 'touch "${markerPath}" && cat "$1"' _`,
      ]);
      fs.writeFileSync(path.join(t.projectDir, '.gitattributes'), '*.md diff=evil\n', 'utf8');
      fs.writeFileSync(path.join(t.projectDir, 'README.md'), 'line1\nupdated\nline3\n', 'utf8');

      const sessionId = await createShellSession(t, t.projectDir);
      const res = await t.app.inject({
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}/diff`,
        headers: { cookie: t.cookie },
      });
      expect(res.statusCode).toBe(200);
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(res.json().diff).toContain('+updated');
    } finally {
      fs.rmSync(markerDir, { recursive: true, force: true });
    }
  });
});
