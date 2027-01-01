import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildNewInkNotebookPaths,
  compactExpiredInkPageTombstones,
  createInkNotebookMarkdown,
  INK_PAGE_SCHEMA_VERSION,
  INK_PAGE_TOMBSTONE_RETENTION_MS,
  inkNotebookDirRelPath,
  inkNotebookPageFilename,
  inkNotebookPageRelPath,
  isCompanionInkNotebookDir,
  isInkNotebookPageJsonPath,
  isInkNotebookPath,
  MAX_INK_PAGE_STROKES,
  MCP_SCOPES,
  mergeInkNotebookPages,
  pageSizeForNotebookPage,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageJson,
  parseInkNotebookPageRelPath,
  resolveInkNotebookBackgroundPath,
  serializeInkNotebookPage,
  stripInkNotebookExtension,
  summarizeNotebookPageSizes,
  validateInkNotebookPageData,
  type InkNotebookCreateResponse,
  type InkNotebookPageData,
  type InkNotebookPageReadResponse,
  type InkNotebookPagesListResponse,
  type InkNotebookStroke,
  type NoteVaultInfo,
  type SaveInkNotebookPageResponse,
  type TriggerVaultSyncResponse,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import { createTestApp, type TestApp } from './helpers.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Human',
      GIT_AUTHOR_EMAIL: 'human@example.com',
      GIT_COMMITTER_NAME: 'Test Human',
      GIT_COMMITTER_EMAIL: 'human@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

function configureGitIdentity(repoDir: string, name = 'Test Human', email = 'human@example.com'): void {
  git(repoDir, ['config', 'user.name', name]);
  git(repoDir, ['config', 'user.email', email]);
}

async function createSamplePdfBytes(pages: Array<[number, number]>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const [w, h] of pages) {
    doc.addPage([w, h]);
  }
  return doc.save();
}

function makeStroke(
  id: string,
  overrides: Partial<InkNotebookStroke> = {},
): InkNotebookStroke {
  return {
    id,
    tool: 'pen',
    color: '#111827',
    widthPt: 2.5,
    opacity: 1,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z',
    points: [
      [100, 120, 0.5, 10, -5, 0],
      [140, 150, 0.65, 12, -4, 16],
      [190, 180, 0.55, 11, -6, 32],
    ],
    ...overrides,
  };
}

function makePageData(
  page: number,
  strokes: InkNotebookStroke[] = [],
  tombstones: NonNullable<InkNotebookPageData['tombstones']> = [],
  widthPt = 2048,
  heightPt = 1536,
  updatedAt = '2026-12-10T10:00:00.000Z',
): InkNotebookPageData {
  return {
    version: INK_PAGE_SCHEMA_VERSION,
    page,
    widthPt,
    heightPt,
    strokes,
    ...(tombstones.length > 0 ? { tombstones } : {}),
    updatedAt,
  };
}

async function createLocalVault(
  t: TestApp,
  name = 'Notebook Vault',
  folderName = 'notebook-vault',
): Promise<NoteVaultInfo> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: { cookie: t.cookie, 'content-type': 'application/json' },
    payload: {
      mode: 'new',
      parentDir: t.workspaceRoot,
      folderName,
      name,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json<NoteVaultInfo>();
}

describe('PA-296 (Ink notebooks 1): protocol schema, merge, server API & git sync', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  describe('protocol path helpers, frontmatter & schema v2', () => {
    it('recognizes notebook paths, companion directories, and page JSON filenames', () => {
      expect(isInkNotebookPath('Planners/2026 Planner.ink.md')).toBe(true);
      expect(isInkNotebookPath('Planners/2026 Planner.INK.MD')).toBe(true);
      expect(isInkNotebookPath('Planners/2026 Planner.md')).toBe(false);
      expect(stripInkNotebookExtension('2026 Planner.ink.md')).toBe('2026 Planner');

      expect(inkNotebookDirRelPath('Planners/2026 Planner.ink.md')).toBe('Planners/2026 Planner.ink');
      expect(inkNotebookPageFilename(1)).toBe('page-0001.json');
      expect(inkNotebookPageFilename(137)).toBe('page-0137.json');
      expect(inkNotebookPageRelPath('Planners/2026 Planner.ink.md', 137)).toBe(
        'Planners/2026 Planner.ink/page-0137.json',
      );

      expect(isInkNotebookPageJsonPath('Planners/2026 Planner.ink/page-0137.json')).toBe(true);
      expect(isInkNotebookPageJsonPath('Planners/2026 Planner.ink/page-0000.json')).toBe(false);
      expect(isInkNotebookPageJsonPath('Planners/notes.md')).toBe(false);

      const parsed = parseInkNotebookPageRelPath('Planners/2026 Planner.ink/page-0137.json');
      expect(parsed).toEqual({
        inkDirRelPath: 'Planners/2026 Planner.ink',
        notebookRelPath: 'Planners/2026 Planner.ink.md',
        page: 137,
      });

      const vaultFilesLower = new Set(['planners/2026 planner.ink.md', 'notes/todo.md']);
      expect(isCompanionInkNotebookDir('Planners/2026 Planner.ink', vaultFilesLower)).toBe(true);
      expect(isCompanionInkNotebookDir('Planners/Orphan.ink', vaultFilesLower)).toBe(false);

      expect(buildNewInkNotebookPaths('Planners', '2026 Planner')).toEqual({
        title: '2026 Planner',
        notebookPath: 'Planners/2026 Planner.ink.md',
        inkDirPath: 'Planners/2026 Planner.ink',
        pdfPath: 'Planners/2026 Planner.pdf',
        backgroundFileRef: '2026 Planner.pdf',
      });

      expect(resolveInkNotebookBackgroundPath('Planners/2026 Planner.ink.md', '2026 Planner.pdf')).toBe(
        'Planners/2026 Planner.pdf',
      );
      expect(resolveInkNotebookBackgroundPath('Planners/2026 Planner.ink.md', '../Shared/Base.pdf')).toBe(
        'Shared/Base.pdf',
      );
      expect(resolveInkNotebookBackgroundPath('Planners/2026 Planner.ink.md', '../../etc/passwd')).toBeNull();
    });

    it('round-trips uniform and mixed page sizes in compact .ink.md frontmatter', () => {
      // Uniform 506-page planner -> 0 sparse overrides
      const uniformSizes: Array<[number, number]> = Array.from({ length: 506 }, () => [2048, 1536]);
      const uniformSummary = summarizeNotebookPageSizes(uniformSizes);
      expect(uniformSummary.defaultSize).toEqual([2048, 1536]);
      expect(uniformSummary.pageSizes).toBeUndefined();

      const md = createInkNotebookMarkdown({
        title: '2026 Planner',
        background: {
          kind: 'pdf',
          file: '2026 Planner.pdf',
          pageCount: 506,
          defaultSize: uniformSummary.defaultSize,
        },
      });
      const parsed = parseInkNotebookFrontmatter(md, 'Planners/2026 Planner.ink.md');
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.metadata.background.pageCount).toBe(506);
        expect(parsed.backgroundPath).toBe('Planners/2026 Planner.pdf');
        expect(pageSizeForNotebookPage(parsed.metadata.background, 137)).toEqual([2048, 1536]);
      }

      // Mixed page sizes -> sparse overrides only for non-default pages
      const mixedSummary = summarizeNotebookPageSizes([
        [612, 792],
        [612, 792],
        [792, 612],
      ]);
      expect(mixedSummary.defaultSize).toEqual([612, 792]);
      expect(mixedSummary.pageSizes).toEqual({ '3': [792, 612] });

      const mixedMd = createInkNotebookMarkdown({
        title: 'Mixed',
        background: {
          kind: 'pdf',
          file: 'Mixed.pdf',
          pageCount: 3,
          defaultSize: mixedSummary.defaultSize,
          pageSizes: mixedSummary.pageSizes,
        },
      });
      const parsedMixed = parseInkNotebookFrontmatter(mixedMd, 'Mixed.ink.md');
      expect(parsedMixed.ok).toBe(true);
      if (parsedMixed.ok) {
        expect(pageSizeForNotebookPage(parsedMixed.metadata.background, 1)).toEqual([612, 792]);
        expect(pageSizeForNotebookPage(parsedMixed.metadata.background, 3)).toEqual([792, 612]);
      }
    });

    it('strictly validates schema v2 pages, rejects unknown keys / newer versions, and serializes deterministically', () => {
      const s2 = makeStroke('01J0000000000000000000002', {
        tool: 'highlighter',
        opacity: 0.35,
        widthPt: 22,
        createdAt: '2026-12-10T10:01:00.000Z',
        updatedAt: '2026-12-10T10:01:00.000Z',
      });
      const s1 = makeStroke('01J0000000000000000000001', {
        createdAt: '2026-12-10T10:00:00.000Z',
        updatedAt: '2026-12-10T10:00:00.000Z',
      });
      const page = makePageData(137, [s2, s1], [
        { id: '01J0000000000000000000000', deletedAt: '2026-12-10T11:00:00.000Z' },
      ]);

      const v = validateInkNotebookPageData(page);
      expect(v.ok).toBe(true);
      if (!v.ok) return;

      const text1 = serializeInkNotebookPage(v.value);
      const parsed = parseInkNotebookPageJson(text1);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      // Canonical order preserves createdAt z-order then id
      expect(parsed.page.strokes.map((s) => s.id)).toEqual([s1.id, s2.id]);
      // Idempotent canonical line-per-stroke serialization
      expect(serializeInkNotebookPage(parsed.page)).toBe(text1);

      // Reject unknown field (strict schema)
      const withExtra = parseInkNotebookPageJson(
        JSON.stringify({ ...page, unknownField: 123 }),
      );
      expect(withExtra.ok).toBe(false);

      // Reject newer incompatible schema version
      const newerVersion = parseInkNotebookPageJson(
        JSON.stringify({ ...page, version: 3 }),
      );
      expect(newerVersion.ok).toBe(false);

      // Reject stroke cap overflow
      const tooMany = validateInkNotebookPageData(
        makePageData(
          1,
          Array.from({ length: MAX_INK_PAGE_STROKES + 1 }, (_, i) =>
            makeStroke(`stroke-${String(i).padStart(5, '0')}`),
          ),
        ),
      );
      expect(tooMany.ok).toBe(false);
    });

    it('merges same-page strokes by id with newer-wins, tombstones, compaction, and commutativity', () => {
      const sharedId = 'stroke-shared';
      const deletedId = 'stroke-erased';
      const base = serializeInkNotebookPage(
        makePageData(5, [
          makeStroke(sharedId, { color: '#111827', updatedAt: '2026-12-10T10:00:00.000Z' }),
          makeStroke(deletedId, { updatedAt: '2026-12-10T10:00:00.000Z' }),
        ]),
      );

      // Ours: adds stroke-ours, recolors sharedId at 10:05, keeps deletedId
      const ours = serializeInkNotebookPage(
        makePageData(
          5,
          [
            makeStroke(sharedId, { color: '#1d4ed8', updatedAt: '2026-12-10T10:05:00.000Z' }),
            makeStroke(deletedId, { updatedAt: '2026-12-10T10:00:00.000Z' }),
            makeStroke('stroke-ours', {
              createdAt: '2026-12-10T10:02:00.000Z',
              updatedAt: '2026-12-10T10:02:00.000Z',
            }),
          ],
          [],
          2048,
          1536,
          '2026-12-10T10:05:00.000Z',
        ),
      );

      // Theirs: adds stroke-theirs, recolors sharedId earlier at 10:03, erases deletedId at 10:04
      const theirs = serializeInkNotebookPage(
        makePageData(
          5,
          [
            makeStroke(sharedId, { color: '#dc2626', updatedAt: '2026-12-10T10:03:00.000Z' }),
            makeStroke('stroke-theirs', {
              createdAt: '2026-12-10T10:04:00.000Z',
              updatedAt: '2026-12-10T10:04:00.000Z',
            }),
          ],
          [{ id: deletedId, deletedAt: '2026-12-10T10:04:00.000Z' }],
          2048,
          1536,
          '2026-12-10T10:04:00.000Z',
        ),
      );

      const mergeNowMs = Date.parse('2026-12-10T12:00:00.000Z');
      const ab = mergeInkNotebookPages({ baseRaw: base, oursRaw: ours, theirsRaw: theirs, nowMs: mergeNowMs });
      const ba = mergeInkNotebookPages({ baseRaw: base, oursRaw: theirs, theirsRaw: ours, nowMs: mergeNowMs });
      expect(ab.ok).toBe(true);
      expect(ba.ok).toBe(true);
      if (!ab.ok || !ba.ok) return;

      // Strictly commutative
      expect(ab.serialized).toBe(ba.serialized);
      expect(ab.page.strokes.map((s) => s.id).sort()).toEqual([
        'stroke-ours',
        sharedId,
        'stroke-theirs',
      ]);
      // Newer updatedAt wins on sharedId
      expect(ab.page.strokes.find((s) => s.id === sharedId)?.color).toBe('#1d4ed8');
      // Erased stroke is absent and carries its tombstone
      expect(ab.page.strokes.find((s) => s.id === deletedId)).toBeUndefined();
      expect(ab.page.tombstones).toEqual([{ id: deletedId, deletedAt: '2026-12-10T10:04:00.000Z' }]);

      // Exact timestamp tie-break is also commutative
      const tieA = serializeInkNotebookPage(
        makePageData(5, [
          makeStroke('tie', { color: '#111827', updatedAt: '2026-12-10T12:00:00.000Z' }),
        ]),
      );
      const tieB = serializeInkNotebookPage(
        makePageData(5, [
          makeStroke('tie', { color: '#15803d', updatedAt: '2026-12-10T12:00:00.000Z' }),
        ]),
      );
      const t1 = mergeInkNotebookPages({ baseRaw: null, oursRaw: tieA, theirsRaw: tieB, nowMs: mergeNowMs });
      const t2 = mergeInkNotebookPages({ baseRaw: null, oursRaw: tieB, theirsRaw: tieA, nowMs: mergeNowMs });
      expect(t1.ok && t2.ok && t1.serialized === t2.serialized).toBe(true);

      // Tombstone compaction drops tombstones older than retention window
      const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
      const oldTs = new Date(nowMs - INK_PAGE_TOMBSTONE_RETENTION_MS - 60_000).toISOString();
      const freshTs = new Date(nowMs - 60_000).toISOString();
      const compacted = compactExpiredInkPageTombstones(
        [
          { id: 'old-id', deletedAt: oldTs },
          { id: 'fresh-id', deletedAt: freshTs },
        ],
        nowMs,
      );
      expect(compacted).toEqual([{ id: 'fresh-id', deletedAt: freshTs }]);

      // Corrupt JSON fails cleanly
      const corrupt = mergeInkNotebookPages({ baseRaw: base, oursRaw: ours, theirsRaw: '{not json' });
      expect(corrupt.ok).toBe(false);
    });
  });

  describe('server API, 506-page PDF import, sparse storage & DocWorkspaceService versioning', () => {
    it('imports a 506-page vector PDF quickly, keeps background immutable, stores sparse page files, and tracks versions', async () => {
      const t = await createTestApp();
      cleanups.push(() => t.cleanup());
      const vault = await createLocalVault(t);

      // Generate a real 506-page 2048x1536 landscape planner PDF
      const pdfBytes = await createSamplePdfBytes(
        Array.from({ length: 506 }, () => [2048, 1536]),
      );
      const originalSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');

      const t0 = Date.now();
      const importRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?dir=Planners&name=${encodeURIComponent('2026 Planner')}&filename=${encodeURIComponent('2026 Planner.pdf')}`,
        headers: {
          cookie: t.cookie,
          'content-type': 'application/pdf',
        },
        payload: Buffer.from(pdfBytes),
      });
      const elapsedMs = Date.now() - t0;
      expect(importRes.statusCode).toBe(201);
      // Fast metadata-only import (zero rasterization / text extraction)
      expect(elapsedMs).toBeLessThan(10_000);

      const created = importRes.json<InkNotebookCreateResponse>();
      expect(created.notebook.path).toBe('Planners/2026 Planner.ink.md');
      expect(created.inkDirPath).toBe('Planners/2026 Planner.ink');
      expect(created.pdfPath).toBe('Planners/2026 Planner.pdf');
      expect(created.background.pageCount).toBe(506);
      expect(created.background.defaultSize).toEqual([2048, 1536]);

      // Verify on-disk layout: PDF byte-identical, .ink.md manifest valid, .ink/ empty initially
      const pdfDisk = fs.readFileSync(path.join(vault.path, 'Planners/2026 Planner.pdf'));
      expect(crypto.createHash('sha256').update(pdfDisk).digest('hex')).toBe(originalSha);
      expect(fs.readdirSync(path.join(vault.path, 'Planners/2026 Planner.ink'))).toEqual([]);

      // Reading an untouched page returns { exists: false } and creates no file
      const untouchedRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(created.notebook.path)}&page=200`,
        headers: { cookie: t.cookie },
      });
      expect(untouchedRes.statusCode).toBe(200);
      expect(untouchedRes.json<InkNotebookPageReadResponse>()).toEqual({
        state: 'ok',
        exists: false,
        page: 200,
        path: 'Planners/2026 Planner.ink/page-0200.json',
        version: null,
        data: null,
      });

      // Saving an empty untouched page does NOT create a file (sparse invariant)
      const noopSave = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          path: created.notebook.path,
          page: 200,
          baseVersion: null,
          data: makePageData(200, [], []),
        },
      });
      expect(noopSave.statusCode).toBe(200);
      expect(noopSave.json<SaveInkNotebookPageResponse>().skipped).toBe(true);
      expect(fs.readdirSync(path.join(vault.path, 'Planners/2026 Planner.ink'))).toEqual([]);

      // Write on exactly 3 pages: 1, 137, 506
      const writtenPages = [1, 137, 506];
      const versions = new Map<number, string>();
      for (const pageNum of writtenPages) {
        const saveRes = await t.app.inject({
          method: 'PUT',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
          headers: { cookie: t.cookie, 'content-type': 'application/json' },
          payload: {
            path: created.notebook.path,
            page: pageNum,
            baseVersion: null,
            data: makePageData(pageNum, [makeStroke(`stroke-p${pageNum}`)]),
          },
        });
        expect(saveRes.statusCode).toBe(200);
        const body = saveRes.json<SaveInkNotebookPageResponse>();
        expect(body.version).toBeTruthy();
        versions.set(pageNum, body.version!);
      }

      // Vault gained EXACTLY 3 page files
      const diskPageFiles = fs
        .readdirSync(path.join(vault.path, 'Planners/2026 Planner.ink'))
        .sort();
      expect(diskPageFiles).toEqual(['page-0001.json', 'page-0137.json', 'page-0506.json']);

      // List written pages endpoint matches
      const listRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/pages?path=${encodeURIComponent(created.notebook.path)}`,
        headers: { cookie: t.cookie },
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json<InkNotebookPagesListResponse>().writtenPages.map((p) => p.page)).toEqual([
        1, 137, 506,
      ]);

      // Stale baseVersion triggers 409 version_conflict
      const conflictRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          path: created.notebook.path,
          page: 137,
          baseVersion: 'stale-version-hash-00000000',
          data: makePageData(137, [makeStroke('stroke-conflict')]),
        },
      });
      expect(conflictRes.statusCode).toBe(409);

      // Valid baseVersion succeeds and records a DocWorkspaceService version entry
      const updateRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          path: created.notebook.path,
          page: 137,
          baseVersion: versions.get(137)!,
          data: makePageData(137, [
            makeStroke('stroke-p137'),
            makeStroke('stroke-p137-b', { tool: 'highlighter', opacity: 0.35 }),
          ]),
        },
      });
      expect(updateRes.statusCode).toBe(200);

      const historyRes = await t.app.inject({
        method: 'GET',
        url: `/api/doc-workspaces/${encodeURIComponent(vault.id)}/files/versions?path=${encodeURIComponent('Planners/2026 Planner.ink/page-0137.json')}`,
        headers: { cookie: t.cookie },
      });
      expect(historyRes.statusCode).toBe(200);
      expect(historyRes.json<{ versions: unknown[] }>().versions.length).toBeGreaterThanOrEqual(2);

      // Background PDF remains untouched byte-for-byte
      const pdfDiskAfter = fs.readFileSync(path.join(vault.path, 'Planners/2026 Planner.pdf'));
      expect(crypto.createHash('sha256').update(pdfDiskAfter).digest('hex')).toBe(originalSha);

      // Disallowed MCP bearer principal cannot call notebook endpoints (403)
      const mcpTokenRes = await t.app.inject({
        method: 'POST',
        url: '/api/mcp/tokens',
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: { name: 'test-mcp', scopes: [MCP_SCOPES[0]] },
      });
      if (mcpTokenRes.statusCode === 201) {
        const mcpToken = mcpTokenRes.json<{ token: string }>().token;
        const forbidden = await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/pages?path=${encodeURIComponent(created.notebook.path)}`,
          headers: { authorization: `Bearer ${mcpToken}` },
        });
        expect(forbidden.statusCode).toBe(403);
      }
    });

    it('creates a notebook from an existing vault PDF without modifying it and renames companion .ink/ folder together', async () => {
      const t = await createTestApp();
      cleanups.push(() => t.cleanup());
      const vault = await createLocalVault(t, 'Existing PDF Vault', 'existing-pdf-vault');

      const pdfBytes = await createSamplePdfBytes([
        [612, 792],
        [612, 792],
      ]);
      const originalSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
      fs.mkdirSync(path.join(vault.path, 'Docs'), { recursive: true });
      fs.writeFileSync(path.join(vault.path, 'Docs', 'Spec.pdf'), pdfBytes);

      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          existingPdfPath: 'Docs/Spec.pdf',
          dir: 'Docs',
          name: 'Spec Notes',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<InkNotebookCreateResponse>();
      expect(created.notebook.path).toBe('Docs/Spec Notes.ink.md');

      // Save one page so companion dir has content
      const saveRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          path: created.notebook.path,
          page: 1,
          baseVersion: null,
          data: makePageData(1, [makeStroke('s1')], [], 612, 792),
        },
      });
      expect(saveRes.statusCode).toBe(200);

      // Rename the notebook via DocWorkspaceService rename route -> companion .ink/ moves too
      const renameRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/rename`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          fromPath: 'Docs/Spec Notes.ink.md',
          toPath: 'Docs/Spec Annotated.ink.md',
          updateLinks: true,
        },
      });
      expect(renameRes.statusCode).toBe(200);
      expect(fs.existsSync(path.join(vault.path, 'Docs/Spec Annotated.ink.md'))).toBe(true);
      expect(fs.existsSync(path.join(vault.path, 'Docs/Spec Annotated.ink/page-0001.json'))).toBe(true);
      expect(fs.existsSync(path.join(vault.path, 'Docs/Spec Notes.ink'))).toBe(false);

      // Original PDF is completely untouched
      const afterSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(vault.path, 'Docs', 'Spec.pdf')))
        .digest('hex');
      expect(afterSha).toBe(originalSha);
    });
  });

  describe('git sync: sparse propagation, same-page auto-merge & non-notebook conflict pause', () => {
    it('syncs 3 sparse page files to a second clone, auto-merges concurrent same-page edits, and pauses on non-notebook conflicts', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-ink-sync-'));
      cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

      const bareRemote = path.join(tmpRoot, 'remote.git');
      const peerB = path.join(tmpRoot, 'clone-b');
      fs.mkdirSync(bareRemote, { recursive: true });
      git(bareRemote, ['init', '--bare', '--initial-branch=main']);

      git(tmpRoot, ['clone', bareRemote, peerB]);
      configureGitIdentity(peerB, 'Peer B', 'peerb@example.com');
      fs.writeFileSync(path.join(peerB, 'Welcome.md'), '# Welcome\n\nBase line.\n');
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Initial commit']);
      git(peerB, ['push', '-u', 'origin', 'main']);

      const t = await createTestApp();
      cleanups.push(() => t.cleanup());

      // Clone 1 via PocketAgent vault API
      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          mode: 'clone',
          remoteUrl: bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'clone-a',
          name: 'Planner Sync Vault',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path, 'Peer A', 'peera@example.com');

      // Import a 5-page PDF into Clone 1
      const pdfBytes = await createSamplePdfBytes(
        Array.from({ length: 5 }, () => [612, 792]),
      );
      const importRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?dir=Planners&name=2026&filename=2026.pdf`,
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(importRes.statusCode).toBe(201);
      const nb = importRes.json<InkNotebookCreateResponse>().notebook;

      const syncBaseMs = Date.now() - 24 * 60 * 60 * 1000;
      const atOffsetMin = (mins: number): string =>
        new Date(syncBaseMs + mins * 60 * 1000).toISOString();

      // Write on 3 pages in Clone 1
      for (const pageNum of [1, 2, 4]) {
        const res = await t.app.inject({
          method: 'PUT',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
          headers: { cookie: t.cookie, 'content-type': 'application/json' },
          payload: {
            path: nb.path,
            page: pageNum,
            baseVersion: null,
            data: makePageData(
              pageNum,
              [makeStroke(`base-p${pageNum}`, { createdAt: atOffsetMin(0), updatedAt: atOffsetMin(0) })],
              [],
              612,
              792,
              atOffsetMin(0),
            ),
          },
        });
        expect(res.statusCode).toBe(200);
      }

      // Sync Clone 1 -> pushes to bare remote
      const sync1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: { cookie: t.cookie },
      });
      expect(sync1.statusCode).toBe(200);
      expect(sync1.json<TriggerVaultSyncResponse>().syncStatus.state).not.toBe('conflict');

      // Pull into Clone 2 (peerB) -> receives exactly 3 page files
      git(peerB, ['pull', '--rebase']);
      const peerInkDir = path.join(peerB, 'Planners', '2026.ink');
      expect(fs.readdirSync(peerInkDir).sort()).toEqual([
        'page-0001.json',
        'page-0002.json',
        'page-0004.json',
      ]);

      // --- Concurrent edits to the SAME page (page-0002.json) ---
      // Peer B edits page-0002.json: erases base-p2 + adds stroke-from-peer-b, commits & pushes
      const peerBDeletedAt = atOffsetMin(12);
      const peerBPage2 = makePageData(
        2,
        [
          makeStroke('stroke-from-peer-b', {
            color: '#dc2626',
            createdAt: atOffsetMin(15),
            updatedAt: atOffsetMin(15),
          }),
        ],
        [{ id: 'base-p2', deletedAt: peerBDeletedAt }],
        612,
        792,
        atOffsetMin(15),
      );
      fs.writeFileSync(
        path.join(peerInkDir, 'page-0002.json'),
        serializeInkNotebookPage(peerBPage2),
      );
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B edits page 2']);
      git(peerB, ['push', 'origin', 'main']);

      // Clone 1 concurrently edits page-0002.json via API: adds stroke-from-clone-a
      const readPage2 = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=2`,
        headers: { cookie: t.cookie },
      });
      const currentV = readPage2.json<InkNotebookPageReadResponse>().version!;
      const saveCloneA = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: { cookie: t.cookie, 'content-type': 'application/json' },
        payload: {
          path: nb.path,
          page: 2,
          baseVersion: currentV,
          data: makePageData(
            2,
            [
              makeStroke('base-p2', { createdAt: atOffsetMin(0), updatedAt: atOffsetMin(0) }),
              makeStroke('stroke-from-clone-a', {
                color: '#1d4ed8',
                createdAt: atOffsetMin(14),
                updatedAt: atOffsetMin(14),
              }),
            ],
            [],
            612,
            792,
            atOffsetMin(14),
          ),
        },
      });
      expect(saveCloneA.statusCode).toBe(200);

      // Trigger sync on Clone 1 -> must auto-merge WITHOUT conflict pause!
      const sync2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: { cookie: t.cookie },
      });
      expect(sync2.statusCode).toBe(200);
      const status2: VaultSyncStatus = sync2.json<TriggerVaultSyncResponse>().syncStatus;
      expect(status2.state).not.toBe('conflict');
      expect(status2.paused).toBe(false);

      // Verify merged page-0002.json has BOTH strokes and respects Peer B's tombstone for base-p2
      const mergedDisk = parseInkNotebookPageJson(
        fs.readFileSync(path.join(vault.path, 'Planners/2026.ink/page-0002.json'), 'utf8'),
      );
      expect(mergedDisk.ok).toBe(true);
      if (mergedDisk.ok) {
        expect(mergedDisk.page.strokes.map((s) => s.id).sort()).toEqual([
          'stroke-from-clone-a',
          'stroke-from-peer-b',
        ]);
        expect(mergedDisk.page.tombstones).toEqual([
          { id: 'base-p2', deletedAt: peerBDeletedAt },
        ]);
      }

      // --- Concurrent edits to a non-notebook file MUST still trigger PA-190 conflict pause ---
      git(peerB, ['pull', '--rebase']);
      fs.writeFileSync(path.join(peerB, 'Welcome.md'), '# Welcome\n\nPeer B change.\n');
      git(peerB, ['add', 'Welcome.md']);
      git(peerB, ['commit', '-m', 'Peer B edits Welcome.md']);
      git(peerB, ['push', 'origin', 'main']);

      fs.writeFileSync(path.join(vault.path, 'Welcome.md'), '# Welcome\n\nClone A conflicting change.\n');

      const sync3 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: { cookie: t.cookie },
      });
      expect(sync3.statusCode).toBe(200);
      const status3 = sync3.json<TriggerVaultSyncResponse>().syncStatus;
      expect(status3.state).toBe('conflict');
      expect(status3.paused).toBe(true);
    });
  });
});
