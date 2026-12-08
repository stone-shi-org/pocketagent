import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listSessionArtifacts,
  resolveSessionArtifactFile,
} from '../src/sessions/session-artifacts.js';
import { AgyTranscriptStore } from '../src/conversations/agy.js';
import { ARTIFACT_CSP } from '../src/security-headers.js';
import { createTestApp, type TestApp } from './helpers.js';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('session-artifacts helpers', () => {
  let root: string;
  let artifactDir: string;
  let outsideDir: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-sartifacts-')));
    artifactDir = path.join(root, 'brain', '424134f9-59e4-4f03-93c4-75b73e485d04');
    outsideDir = path.join(root, 'outside');
    fs.mkdirSync(path.join(artifactDir, '.system_generated', 'logs'), { recursive: true });
    fs.mkdirSync(path.join(artifactDir, '.user_uploaded'), { recursive: true });
    fs.mkdirSync(path.join(artifactDir, 'scratch'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(artifactDir, 'implementation_plan.md'), '# Plan\n\nDetails here.\n');
    fs.writeFileSync(
      path.join(artifactDir, 'implementation_plan.md.metadata.json'),
      JSON.stringify({ summary: 'Design plan for sidebar sections', userFacing: true }),
    );
    fs.writeFileSync(path.join(artifactDir, 'choice-a.png'), PNG_BYTES);
    fs.writeFileSync(path.join(artifactDir, 'scratch', 'render.mjs'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n');
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), 'SECRET\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('lists primary and scratch artifacts, enriches sidecar metadata, and skips internal dot dirs', async () => {
    const items = await listSessionArtifacts(artifactDir);
    expect(items.map((i) => i.name)).toEqual([
      'implementation_plan.md',
      'choice-a.png',
      'scratch/render.mjs',
    ]);
    expect(items[0]).toMatchObject({
      name: 'implementation_plan.md',
      kind: 'markdown',
      summary: 'Design plan for sidebar sections',
      userFacing: true,
    });
    expect(items[1]).toMatchObject({
      name: 'choice-a.png',
      kind: 'image',
    });
    expect(items[2]).toMatchObject({
      name: 'scratch/render.mjs',
      kind: 'text',
      scratch: true,
    });
  });

  it('refuses dot-prefixed internal paths, traversal, and escaping symlinks', async () => {
    const dotRes = await resolveSessionArtifactFile(
      artifactDir,
      '.system_generated/logs/transcript.jsonl',
    );
    expect(dotRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const travRes = await resolveSessionArtifactFile(artifactDir, '../outside/secret.md');
    expect(travRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const escapeLink = path.join(artifactDir, 'escape.md');
    fs.symlinkSync(path.join(outsideDir, 'secret.md'), escapeLink);
    const escapeRes = await resolveSessionArtifactFile(artifactDir, 'escape.md');
    expect(escapeRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const dotLink = path.join(artifactDir, 'leak.jsonl');
    fs.symlinkSync(path.join(artifactDir, '.system_generated', 'logs', 'transcript.jsonl'), dotLink);
    const dotLinkRes = await resolveSessionArtifactFile(artifactDir, 'leak.jsonl');
    expect(dotLinkRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });
});

describe('GET /api/sessions/:id/artifacts and /artifacts/file', () => {
  let brainDir: string;
  let testApp: TestApp;
  const convId = '424134f9-59e4-4f03-93c4-75b73e485d04';

  beforeEach(async () => {
    brainDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-agy-art-')));
    fs.mkdirSync(path.join(brainDir, convId, 'scratch'), { recursive: true });
    fs.mkdirSync(path.join(brainDir, convId, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(brainDir, convId, 'walkthrough.md'), '# Walkthrough\n\nLooks great!\n');
    fs.writeFileSync(
      path.join(brainDir, convId, 'walkthrough.md.metadata.json'),
      JSON.stringify({ summary: 'UI walkthrough', userFacing: true }),
    );
    fs.writeFileSync(path.join(brainDir, convId, 'choice-a.png'), PNG_BYTES);
    fs.writeFileSync(path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl'), '{}\n');

    const agyTranscripts = new AgyTranscriptStore({ brainDir });
    testApp = await createTestApp({}, undefined, agyTranscripts);

    const insert = testApp.db.prepare(
      `INSERT INTO sessions (
        id, title, agent, cwd, command, args_json, status, cols, rows,
        created_at, backend, transport, agent_session_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      'agy-sess-1',
      'Design session',
      'agy',
      testApp.projectDir,
      'agy',
      '[]',
      'killed',
      0,
      0,
      Date.now(),
      'direct',
      'structured',
      convId,
    );
    insert.run(
      'claude-sess-1',
      'Claude session',
      'claude',
      testApp.projectDir,
      'claude',
      '[]',
      'killed',
      0,
      0,
      Date.now(),
      'direct',
      'structured',
      'claude-conv-1',
    );
  });

  afterEach(async () => {
    await testApp.cleanup();
    fs.rmSync(brainDir, { recursive: true, force: true });
  });

  it('lists artifacts for agy sessions and reports supported=false for unsupported agents', async () => {
    const agyRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/agy-sess-1/artifacts',
      headers: { cookie: testApp.cookie },
    });
    expect(agyRes.statusCode).toBe(200);
    const agyBody = agyRes.json() as { supported: boolean; artifacts: { name: string; summary?: string }[] };
    expect(agyBody.supported).toBe(true);
    expect(agyBody.artifacts.map((a) => a.name)).toEqual(['walkthrough.md', 'choice-a.png']);
    expect(agyBody.artifacts[0]?.summary).toBe('UI walkthrough');

    const claudeRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/claude-sess-1/artifacts',
      headers: { cookie: testApp.cookie },
    });
    expect(claudeRes.statusCode).toBe(200);
    expect(claudeRes.json()).toEqual({ supported: false, artifacts: [] });
  });

  it('serves markdown and image artifacts with ARTIFACT_CSP and blocks internal logs', async () => {
    const mdRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/agy-sess-1/artifacts/file?name=walkthrough.md',
      headers: { cookie: testApp.cookie },
    });
    expect(mdRes.statusCode).toBe(200);
    expect(mdRes.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(mdRes.headers['content-security-policy']).toBe(ARTIFACT_CSP);
    expect(mdRes.body).toContain('# Walkthrough');

    const dlRes = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/agy-sess-1/artifacts/file?name=choice-a.png&download=1',
      headers: { cookie: testApp.cookie },
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.headers['content-disposition']).toContain('attachment;');
    expect(dlRes.rawPayload).toEqual(PNG_BYTES);

    const blockedRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/agy-sess-1/artifacts/file?name=${encodeURIComponent('.system_generated/logs/transcript.jsonl')}`,
      headers: { cookie: testApp.cookie },
    });
    expect(blockedRes.statusCode).toBe(403);
  });

  it('returns 404 for unknown sessions and 401 without auth', async () => {
    const unauth = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/agy-sess-1/artifacts',
    });
    expect(unauth.statusCode).toBe(401);

    const missing = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/no-such/artifacts',
      headers: { cookie: testApp.cookie },
    });
    expect(missing.statusCode).toBe(404);
  });
});
