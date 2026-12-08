import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSessionImagePath } from '../src/sessions/session-files.js';
import { AgyTranscriptStore } from '../src/conversations/agy.js';
import { ARTIFACT_CSP } from '../src/security-headers.js';
import { createTestApp, type TestApp } from './helpers.js';

/** Minimal valid 1x1 PNG bytes. */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('resolveSessionImagePath', () => {
  let root: string;
  let cwd: string;
  let sibling: string;
  let agyDir: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-sfiles-')));
    cwd = path.join(root, 'repo');
    sibling = path.join(root, 'repo-evil');
    agyDir = path.join(root, 'brain', '424134f9-59e4-4f03-93c4-75b73e485d04');
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'docs', 'diagram.png'), PNG_BYTES);
    fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(sibling, 'leak.png'), PNG_BYTES);
    fs.writeFileSync(path.join(agyDir, 'choice-a-sticky-bars.png'), PNG_BYTES);
    fs.writeFileSync(path.join(agyDir, 'notes.txt'), 'not an image');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('allows images inside cwd by absolute or relative path', async () => {
    const abs = await resolveSessionImagePath({
      requestedPath: path.join(cwd, 'docs', 'diagram.png'),
      cwd,
    });
    expect(abs).toEqual({
      ok: true,
      filePath: path.join(cwd, 'docs', 'diagram.png'),
      mimeType: 'image/png',
      size: PNG_BYTES.length,
    });

    const rel = await resolveSessionImagePath({
      requestedPath: './docs/diagram.png',
      cwd,
    });
    expect(rel).toEqual(abs);
  });

  it('allows images inside the agy conversation artifact directory', async () => {
    const target = path.join(agyDir, 'choice-a-sticky-bars.png');
    const res = await resolveSessionImagePath({
      requestedPath: target,
      cwd,
      agyArtifactDir: agyDir,
    });
    expect(res).toEqual({
      ok: true,
      filePath: target,
      mimeType: 'image/png',
      size: PNG_BYTES.length,
    });
  });

  it('refuses non-image files inside cwd and agy artifact dir', async () => {
    const envRes = await resolveSessionImagePath({
      requestedPath: path.join(cwd, '.env'),
      cwd,
    });
    expect(envRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const txtRes = await resolveSessionImagePath({
      requestedPath: path.join(agyDir, 'notes.txt'),
      cwd,
      agyArtifactDir: agyDir,
    });
    expect(txtRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });

  it('refuses images outside allowed roots, including prefix-matching siblings and traversal', async () => {
    const siblingRes = await resolveSessionImagePath({
      requestedPath: path.join(sibling, 'leak.png'),
      cwd,
      agyArtifactDir: agyDir,
    });
    expect(siblingRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const traversalRes = await resolveSessionImagePath({
      requestedPath: '../repo-evil/leak.png',
      cwd,
    });
    expect(traversalRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });

  it('refuses symlinks that escape allowed roots or target non-image files', async () => {
    const escapeLink = path.join(cwd, 'escape.png');
    fs.symlinkSync(path.join(sibling, 'leak.png'), escapeLink);
    const escapeRes = await resolveSessionImagePath({
      requestedPath: escapeLink,
      cwd,
    });
    expect(escapeRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });

    const secretLink = path.join(cwd, 'secret.png');
    fs.symlinkSync(path.join(cwd, '.env'), secretLink);
    const secretRes = await resolveSessionImagePath({
      requestedPath: secretLink,
      cwd,
    });
    expect(secretRes).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });

  it('returns 404 only inside allowed roots and 403 for missing paths outside them', async () => {
    const insideMissing = await resolveSessionImagePath({
      requestedPath: path.join(cwd, 'missing.png'),
      cwd,
    });
    expect(insideMissing).toMatchObject({ ok: false, status: 404, code: 'not_found' });

    const outsideMissing = await resolveSessionImagePath({
      requestedPath: path.join(sibling, 'missing.png'),
      cwd,
    });
    expect(outsideMissing).toMatchObject({ ok: false, status: 403, code: 'forbidden' });
  });
});

describe('GET /api/sessions/:id/file', () => {
  let brainDir: string;
  let testApp: TestApp;
  const convId = '424134f9-59e4-4f03-93c4-75b73e485d04';
  const otherConvId = '99999999-59e4-4f03-93c4-75b73e485d04';

  beforeEach(async () => {
    brainDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-agy-brain-')));
    fs.mkdirSync(path.join(brainDir, convId), { recursive: true });
    fs.mkdirSync(path.join(brainDir, otherConvId), { recursive: true });
    fs.writeFileSync(path.join(brainDir, convId, 'choice-a-sticky-bars.png'), PNG_BYTES);
    fs.writeFileSync(path.join(brainDir, otherConvId, 'other.png'), PNG_BYTES);

    const agyTranscripts = new AgyTranscriptStore({ brainDir });
    testApp = await createTestApp({}, undefined, agyTranscripts);

    fs.writeFileSync(path.join(testApp.projectDir, 'preview.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(testApp.projectDir, '.env'), 'SECRET=1\n');

    // Insert a finished/killed agy session row matching a real historical session.
    testApp.db
      .prepare(
        `INSERT INTO sessions (
          id, title, agent, cwd, command, args_json, status, cols, rows,
          created_at, backend, transport, agent_session_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'QCwi4qPCAp11',
        'Left Panel Section Design Improvement',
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
  });

  afterEach(async () => {
    await testApp.cleanup();
    fs.rmSync(brainDir, { recursive: true, force: true });
  });

  it('requires authentication', async () => {
    const imgPath = path.join(brainDir, convId, 'choice-a-sticky-bars.png');
    const res = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent(imgPath)}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('serves a PNG from the agy session brain directory with sandboxed CSP', async () => {
    const imgPath = path.join(brainDir, convId, 'choice-a-sticky-bars.png');
    const res = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent(imgPath)}`,
      headers: { cookie: testApp.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toContain('inline;');
    expect(res.headers['content-security-policy']).toBe(ARTIFACT_CSP);
    expect(res.rawPayload).toEqual(PNG_BYTES);
  });

  it('serves an SVG from the session cwd by relative path with sandboxed CSP', async () => {
    const res = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent('preview.svg')}`,
      headers: { cookie: testApp.cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/svg+xml');
    expect(res.headers['content-security-policy']).toBe(ARTIFACT_CSP);
  });

  it('refuses images from a different agy conversation and non-image files in cwd', async () => {
    const otherImg = path.join(brainDir, otherConvId, 'other.png');
    const otherRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent(otherImg)}`,
      headers: { cookie: testApp.cookie },
    });
    expect(otherRes.statusCode).toBe(403);

    const envRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/sessions/QCwi4qPCAp11/file?path=${encodeURIComponent('.env')}`,
      headers: { cookie: testApp.cookie },
    });
    expect(envRes.statusCode).toBe(403);
  });

  it('returns 404 for unknown sessions and 400 when path is missing', async () => {
    const missingSession = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/does-not-exist/file?path=preview.svg',
      headers: { cookie: testApp.cookie },
    });
    expect(missingSession.statusCode).toBe(404);

    const missingParam = await testApp.app.inject({
      method: 'GET',
      url: '/api/sessions/QCwi4qPCAp11/file',
      headers: { cookie: testApp.cookie },
    });
    expect(missingParam.statusCode).toBe(400);

    const missingConv = await testApp.app.inject({
      method: 'GET',
      url: '/api/conversations/does-not-exist/file?path=preview.svg',
      headers: { cookie: testApp.cookie },
    });
    expect(missingConv.statusCode).toBe(404);
  });
});
