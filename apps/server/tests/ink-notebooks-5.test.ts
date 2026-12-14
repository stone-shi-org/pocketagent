import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInkNotebookMarkdown,
  generatePaperPageSpec,
  generatePlannerPageSpec,
  indexBlockHasRecognizedText,
  INK_PAGE_SCHEMA_VERSION,
  INK_PAPER_PAGE_ID_RE,
  INK_PLANNER_DEFAULT_SIZE_PT,
  mergeInkNotebookManifests,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageJson,
  parsePlannerDateKey,
  plannerWeekKeyForDate,
  rectOverlapArea,
  resolvePaperSizePt,
  resolvePlannerDateKeyForQuery,
  serializeInkNotebookPage,
  spliceInkNotebookFrontmatter,
  stepPlannerDateKey,
  syncInkNotebookDateSectionsInMarkdown,
  type InkNotebookCreateResponse,
  type InkNotebookLayoutRegion,
  type InkNotebookPageData,
  type InkNotebookPageDate,
  type InkNotebookPageReadResponse,
  type InkNotebookPageRecognitionResponse,
  type InkNotebookPagesListResponse,
  type InkNotebookPaperBackground,
  type InkNotebookPlannerBackground,
  type InkNotebookRectPt,
  type InkNotebookStroke,
  type InkNotebookTextBox,
  type ManagePaperNotebookPagesResponse,
  type ManagePdfNotebookPagesResponse,
  type ToggleNotebookFlagResponse,
  type NotebookDailyCrossLinksResponse,
  type NotebookLayoutResponse,
  type NoteVaultInfo,
  type TriggerVaultSyncResponse,
} from '@pocketagent/protocol';
import { listHolidays } from '../src/notes/holidays.js';
import { renderInkNotebookPagePng } from '../src/notes/ink-rasterizer.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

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

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const textReply = (content: string) =>
  sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const callTool = (name: string, args: unknown, id = 'call_pa300_1') =>
  sse([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]);

function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  return raw
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter((payload) => payload.startsWith('{'))
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);
}

function makeStroke(
  id: string,
  points: Array<[number, number]> = [
    [220, 320],
    [280, 336],
    [340, 324],
  ],
  overrides: Partial<InkNotebookStroke> = {},
): InkNotebookStroke {
  const ts = overrides.createdAt ?? '2027-12-14T10:00:00.000Z';
  return {
    id,
    tool: 'pen',
    color: '#111827',
    widthPt: 2.5,
    opacity: 1,
    createdAt: ts,
    updatedAt: ts,
    points: points.map(([x, y], idx) => [x, y, 0.55, 8, -4, idx * 14]),
    ...overrides,
  };
}

function makePageData(opts: {
  page: number;
  pageKey?: string;
  widthPt?: number;
  heightPt?: number;
  strokes?: InkNotebookStroke[];
  updatedAt?: string;
}): InkNotebookPageData {
  return {
    version: INK_PAGE_SCHEMA_VERSION,
    page: opts.page,
    ...(opts.pageKey ? { pageKey: opts.pageKey } : {}),
    widthPt: opts.widthPt ?? 2048,
    heightPt: opts.heightPt ?? 1536,
    strokes: opts.strokes ?? [],
    updatedAt: opts.updatedAt ?? '2027-12-14T10:00:00.000Z',
  };
}

async function createSamplePdfBytes(pages: Array<[number, number]>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const [w, h] of pages) {
    doc.addPage([w, h]);
  }
  return doc.save();
}

/** Decode PNG dimensions + count non-white pixels (verifies template/ink pixels actually rendered). */
function inspectPngBuffer(buf: Buffer): { width: number; height: number; nonWhitePixels: number } {
  expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  let offset = 8;
  const idatChunks: Buffer[] = [];
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    if (type === 'IDAT') {
      idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
    }
    offset += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  let nonWhitePixels = 0;
  const stride = 1 + width * 4;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      const r = raw[px]!;
      const g = raw[px + 1]!;
      const b = raw[px + 2]!;
      if (r < 250 || g < 250 || b < 250) {
        nonWhitePixels++;
      }
    }
  }
  return { width, height, nonWhitePixels };
}

function isRectInside(inner: InkNotebookRectPt, outer: InkNotebookRectPt, tol = 1.5): boolean {
  return (
    inner.xPt >= outer.xPt - tol &&
    inner.yPt >= outer.yPt - tol &&
    inner.xPt + inner.widthPt <= outer.xPt + outer.widthPt + tol &&
    inner.yPt + inner.heightPt <= outer.yPt + outer.heightPt + tol
  );
}

const DEFAULT_PLANNER_OPTS = {
  template: 'pro-daily' as const,
  weekStart: 'sunday' as const,
  widthPt: INK_PLANNER_DEFAULT_SIZE_PT[0],
  heightPt: INK_PLANNER_DEFAULT_SIZE_PT[1],
};

describe('PA-300 (Ink notebooks 5): generated planner templates, blank/paper notebooks & sparse sync', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeIsolatedDataDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-300-data-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function createLocalVault(t: TestApp, name = 'PA300Vault', folderName = 'pa300-vault'): Promise<NoteVaultInfo> {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'new', parentDir: t.workspaceRoot, folderName, name },
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  describe('A. Pure generated planner & paper template engine (protocol)', () => {
    it('generates year/month/week/day specs with exact regions, labelRects, month tab strip & open-ended rollover', () => {
      const year2027 = generatePlannerPageSpec('2027', DEFAULT_PLANNER_OPTS);
      expect(year2027.widthPt).toBe(INK_PLANNER_DEFAULT_SIZE_PT[0]);
      expect(year2027.heightPt).toBe(INK_PLANNER_DEFAULT_SIZE_PT[1]);
      expect(year2027.pageDate).toMatchObject({ kind: 'year', date: '2027' });

      // 365 day-cells + 12 month-blocks for non-leap 2027
      const dayCells2027 = year2027.regions.filter((r) => r.kind === 'day-cell');
      const monthBlocks2027 = year2027.regions.filter((r) => r.kind === 'month-block');
      expect(dayCells2027).toHaveLength(365);
      expect(monthBlocks2027).toHaveLength(12);
      for (const cell of dayCells2027) {
        expect(cell.source).toBe('template');
        expect(cell.labelRect).toBeDefined();
        expect(isRectInside(cell.labelRect!, cell.rect)).toBe(true);
      }

      // Leap year 2028 has 366 day-cells
      const year2028 = generatePlannerPageSpec('2028', DEFAULT_PLANNER_OPTS);
      expect(year2028.regions.filter((r) => r.kind === 'day-cell')).toHaveLength(366);
      expect(year2028.regions.some((r) => r.date === '2028-02-29')).toBe(true);

      // Links include prev/next year, 13 tab-strip items (Year + 12 months), and 365 day links
      expect(year2027.links.some((l) => l.targetKey === '2026')).toBe(true);
      expect(year2027.links.some((l) => l.targetKey === '2028')).toBe(true);
      expect(year2027.links.some((l) => l.targetKey === '2027-12')).toBe(true);
      expect(year2027.links.some((l) => l.targetKey === '2027-12-14')).toBe(true);

      // Open-ended date stepping across year boundaries
      expect(stepPlannerDateKey('2027', 1, 'sunday')).toBe('2028');
      expect(stepPlannerDateKey('2027-12', 1, 'sunday')).toBe('2028-01');
      expect(stepPlannerDateKey('2027-12-31', 1, 'sunday')).toBe('2028-01-01');
      expect(stepPlannerDateKey('2028-01-01', -1, 'sunday')).toBe('2027-12-31');

      // Sunday vs Monday week start produces distinct week ranges
      const wkSunKey = plannerWeekKeyForDate('2027-12-14', 'sunday');
      const wkMonKey = plannerWeekKeyForDate('2027-12-14', 'monday');
      const wkSun = generatePlannerPageSpec(wkSunKey, { ...DEFAULT_PLANNER_OPTS, weekStart: 'sunday' });
      const wkMon = generatePlannerPageSpec(wkMonKey, { ...DEFAULT_PLANNER_OPTS, weekStart: 'monday' });
      expect(wkSun.pageDate.startDate).toBe('2027-12-12'); // Sunday
      expect(wkSun.pageDate.endDate).toBe('2027-12-18'); // Saturday
      expect(wkMon.pageDate.startDate).toBe('2027-12-13'); // Monday
      expect(wkMon.pageDate.endDate).toBe('2027-12-19'); // Sunday
      expect(wkSun.regions.filter((r) => r.kind === 'day-cell')).toHaveLength(7);

      // Pro Daily day view emits SCHEDULE time-slots (06:00..22:00) + TOP PRIORITIES + TO DO + NOTES
      const daySpec = generatePlannerPageSpec('2027-12-14', DEFAULT_PLANNER_OPTS);
      expect(daySpec.pageDate).toMatchObject({ kind: 'day', date: '2027-12-14' });
      const timeSlots = daySpec.regions.filter((r) => r.kind === 'time-slot');
      expect(timeSlots.length).toBeGreaterThanOrEqual(17);
      expect(timeSlots.some((r) => r.time === '09:00')).toBe(true);
      expect(timeSlots.some((r) => r.time === '12:00')).toBe(true);
      expect(timeSlots.some((r) => r.time === '22:00')).toBe(true);
      const sectionLabels = daySpec.regions.filter((r) => r.kind === 'section').map((r) => r.label);
      expect(sectionLabels).toEqual(expect.arrayContaining(['TOP PRIORITIES', 'TO DO', 'NOTES']));

      // Query resolution helper maps (date, view) cleanly
      expect(resolvePlannerDateKeyForQuery({ date: '2027-12-14', view: 'year', startYear: 2027, weekStart: 'sunday' })).toBe('2027');
      expect(resolvePlannerDateKeyForQuery({ date: '2027-12-14', view: 'month', startYear: 2027, weekStart: 'sunday' })).toBe('2027-12');
      expect(resolvePlannerDateKeyForQuery({ date: '2027-12-14', view: 'week', startYear: 2027, weekStart: 'sunday' })).toBe(wkSunKey);
      expect(resolvePlannerDateKeyForQuery({ date: '2027-12-14', view: 'day', startYear: 2027, weekStart: 'sunday' })).toBe('2027-12-14');
      expect(parsePlannerDateKey('2027-02-29')).toBeNull();
      expect(parsePlannerDateKey('2028-02-29')?.kind).toBe('day');
    });

    it('generates blank, lined, grid, and dotted paper templates in A4, Letter, and custom sizes', () => {
      expect(resolvePaperSizePt({ preset: 'a4', orientation: 'portrait' })).toEqual([595.28, 841.89]);
      expect(resolvePaperSizePt({ preset: 'letter', orientation: 'landscape' })).toEqual([792, 612]);
      expect(resolvePaperSizePt({ preset: 'custom', customSize: [900, 1200] })).toEqual([900, 1200]);

      const blank = generatePaperPageSpec({ template: 'blank', widthPt: 595.28, heightPt: 841.89 });
      const lined = generatePaperPageSpec({ template: 'lined', widthPt: 595.28, heightPt: 841.89 });
      const grid = generatePaperPageSpec({ template: 'grid', widthPt: 595.28, heightPt: 841.89 });
      const dotted = generatePaperPageSpec({ template: 'dotted', widthPt: 595.28, heightPt: 841.89 });

      expect(blank.drawOps.filter((op) => op.kind === 'line')).toHaveLength(0);
      expect(lined.drawOps.filter((op) => op.kind === 'line').length).toBeGreaterThan(20);
      expect(grid.drawOps.filter((op) => op.kind === 'line').length).toBeGreaterThan(40);
      expect(dotted.drawOps.filter((op) => op.kind === 'circle').length).toBeGreaterThan(200);
    });
  });

  describe('B. Generated 2027 planner API, sparse storage, PA-297 placement, rasterizer & recognition', () => {
    it('creates a sparse 2027 planner (0 files initially), creates exactly 1 file when writing on 2027-12-14, and surfaces in daily-links', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const vault = await createLocalVault(t, 'Planner2027Vault', 'planner-2027');

      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'planner',
          name: '2027 Generated Planner',
          startYear: 2027,
          weekStart: 'sunday',
          template: 'pro-daily',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<InkNotebookCreateResponse>();
      expect(created.pdfPath).toBeNull();
      expect(created.notebook.path).toBe('2027 Generated Planner.ink.md');
      expect(created.background.kind).toBe('planner');
      const bg = created.background as InkNotebookPlannerBackground;
      expect(bg.startYear).toBe(2027);
      expect(bg.weekStart).toBe('sunday');
      expect(bg.template).toBe('pro-daily');
      expect(bg.defaultSize).toEqual([2048, 1536]);

      // 0 files in .ink/ directory initially
      const inkDir = path.join(vault.path, '2027 Generated Planner.ink');
      const listInkFiles = () => (fs.existsSync(inkDir) ? fs.readdirSync(inkDir) : []);
      expect(listInkFiles()).toEqual([]);

      // Reading empty pages across year / month / week / day creates 0 files!
      for (const dk of ['2027', '2027-12', '2027-W50', '2027-12-14', '2028']) {
        const r = await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(created.notebook.path)}&pageKey=${encodeURIComponent(dk)}`,
          headers: authHeaders(t.cookie),
        });
        expect(r.statusCode).toBe(200);
        expect(r.json<InkNotebookPageReadResponse>().exists).toBe(false);
      }
      expect(listInkFiles()).toEqual([]);

      // Saving an empty page keeps it sparse (still 0 files)
      const saveEmpty = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: created.notebook.path,
          page: 1,
          pageKey: '2027-12-14',
          baseVersion: null,
          data: makePageData({ page: 1, pageKey: '2027-12-14', strokes: [] }),
        },
      });
      expect(saveEmpty.statusCode).toBe(200);
      expect(listInkFiles()).toEqual([]);

      // Write 1 stroke on 2027-12-14 -> EXACTLY 1 file (`2027-12-14.json`) created on disk!
      const saveWritten = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: created.notebook.path,
          page: 1,
          pageKey: '2027-12-14',
          baseVersion: null,
          data: makePageData({
            page: 1,
            pageKey: '2027-12-14',
            strokes: [makeStroke('s_dec14')],
          }),
        },
      });
      expect(saveWritten.statusCode).toBe(200);
      expect(fs.existsSync(inkDir)).toBe(true);
      expect(fs.readdirSync(inkDir)).toEqual(['2027-12-14.json']);

      // List written pages reports pageKey '2027-12-14'
      const listRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/pages?path=${encodeURIComponent(created.notebook.path)}`,
        headers: authHeaders(t.cookie),
      });
      expect(listRes.statusCode).toBe(200);
      const written = listRes.json<InkNotebookPagesListResponse>().writtenPages;
      expect(written).toHaveLength(1);
      expect(written[0]!.pageKey).toBe('2027-12-14');

      // Markdown .ink.md synced the ## 2027-12-14 section
      const mdText = fs.readFileSync(path.join(vault.path, created.notebook.path), 'utf8');
      expect(mdText).toContain('## 2027-12-14');

      // Daily cross-links return this generated planner for 2027-12-14 AND even for an unwritten date in 2028
      const dlWritten = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/daily-links?date=2027-12-14`,
        headers: authHeaders(t.cookie),
      });
      expect(dlWritten.statusCode).toBe(200);
      const matches14 = dlWritten.json<NotebookDailyCrossLinksResponse>().plannerMatches;
      expect(matches14).toHaveLength(1);
      expect(matches14[0]).toMatchObject({
        notebookPath: created.notebook.path,
        pageKey: '2027-12-14',
        kind: 'day',
        date: '2027-12-14',
      });

      const dlUnwritten = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/daily-links?date=2028-03-10`,
        headers: authHeaders(t.cookie),
      });
      expect(dlUnwritten.statusCode).toBe(200);
      expect(dlUnwritten.json<NotebookDailyCrossLinksResponse>().plannerMatches[0]).toMatchObject({
        notebookPath: created.notebook.path,
        pageKey: '2028-03-10',
        kind: 'day',
        date: '2028-03-10',
      });

      // Layout API returns native template regions with zero detection cache needed
      const layoutRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/layout?path=${encodeURIComponent(created.notebook.path)}&date=2027-12-25&view=year`,
        headers: authHeaders(t.cookie),
      });
      expect(layoutRes.statusCode).toBe(200);
      const layout = layoutRes.json<NotebookLayoutResponse>();
      expect(layout.pageKey).toBe('2027');
      expect(layout.regions.filter((r) => r.kind === 'day-cell')).toHaveLength(365);
    });

    it('re-runs PA-297 holiday placement with view=year on a generated 2027 planner: every sticker lands inside its day-cell without overlapping labelRect, plus add_notebook_text_box & render_ink_page', async () => {
      const dataDir = makeIsolatedDataDir();
      const us2027 = listHolidays({ year: 2027, regions: ['US'] }).holidays.slice(0, 6);
      expect(us2027.length).toBeGreaterThanOrEqual(6);

      const placementsArg = us2027.map((h) => ({
        date: h.date,
        view: 'year',
        stickerId: 'starter-lantern',
        anchor: 'auto',
        size: 'small',
      }));

      let llmStep = 0;
      let sawRenderedPngInFollowup = false;
      const plannerLlmFetch: typeof fetch = async (_url, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { messages?: unknown[] }) : {};
        llmStep++;
        if (llmStep === 1) {
          return callTool(
            'get_planner_layout',
            { vault: 'GenPlacementVault', notebook: '2027 Yearly.ink.md', date: '2027-07-04', view: 'year' },
            'call_layout_2027',
          );
        }
        if (llmStep === 2) {
          return callTool(
            'place_stickers',
            {
              vault: 'GenPlacementVault',
              notebook: '2027 Yearly.ink.md',
              placements: placementsArg,
            },
            'call_place_2027_year',
          );
        }
        if (llmStep === 3) {
          return callTool(
            'add_notebook_text_box',
            {
              vault: 'GenPlacementVault',
              notebook: '2027 Yearly.ink.md',
              date: '2027-12-14',
              view: 'day',
              region: 'TO DO',
              text: 'Ship PA-300 release',
            },
            'call_tb_2027_day',
          );
        }
        if (llmStep === 4) {
          return callTool(
            'render_ink_page',
            {
              vault: 'GenPlacementVault',
              notebook: '2027 Yearly.ink.md',
              date: '2027-07-04',
              view: 'year',
              maxDimPx: 640,
            },
            'call_render_2027_year',
          );
        }
        sawRenderedPngInFollowup = JSON.stringify(body.messages ?? []).includes('data:image/png;base64,');
        return textReply('Placed all 2027 holiday stickers, added TO DO box, and verified rendered year view!');
      };

      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir }, undefined, undefined, undefined, plannerLlmFetch);
      cleanups.push(() => t.cleanup());

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://llm.example.test', autoApproveEdits: true },
      });

      const vault = await createLocalVault(t, 'GenPlacementVault', 'gen-placement');
      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'planner',
          name: '2027 Yearly',
          startYear: 2027,
          weekStart: 'sunday',
          template: 'pro-daily',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const nb = createRes.json<InkNotebookCreateResponse>().notebook;

      const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json<{ id: string }>().id;

      // Leg 1: get_planner_layout runs read-only, pauses on place_stickers approval
      const leg1 = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Add 2027 US holiday stickers on the year view and a TO DO on Dec 14' },
      });
      expect(leg1.statusCode).toBe(200);
      const leg1Events = parseSseEvents(leg1.payload);
      const placeReq = leg1Events.find((e) => e.kind === 'permission_request' && e.toolName === 'place_stickers') as
        | { id: string; input: Record<string, unknown> }
        | undefined;
      expect(placeReq).toBeDefined();

      // Approve all placements -> runs place_stickers, then pauses on add_notebook_text_box
      const leg2 = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(placeReq!.id)}`,
        headers: authHeaders(t.cookie),
        payload: { decision: 'allow_once' },
      });
      expect(leg2.statusCode).toBe(200);
      const leg2Events = parseSseEvents(leg2.payload);
      const tbReq = leg2Events.find((e) => e.kind === 'permission_request' && e.toolName === 'add_notebook_text_box') as
        | { id: string }
        | undefined;
      expect(tbReq).toBeDefined();

      // Approve text box -> runs add_notebook_text_box + render_ink_page -> turn_complete
      const leg3 = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(tbReq!.id)}`,
        headers: authHeaders(t.cookie),
        payload: { decision: 'allow_once' },
      });
      expect(leg3.statusCode).toBe(200);
      const leg3Events = parseSseEvents(leg3.payload);
      expect(leg3Events.some((e) => e.kind === 'turn_complete')).toBe(true);
      expect(sawRenderedPngInFollowup).toBe(true);

      // Verify disk: EXACTLY 2 sparse files created (`2027.json` and `2027-12-14.json`)
      const inkDir = path.join(vault.path, '2027 Yearly.ink');
      expect(fs.readdirSync(inkDir).sort()).toEqual(['2027-12-14.json', '2027.json']);

      // Verify EVERY sticker on 2027.json landed inside its corresponding day-cell AND did NOT overlap labelRect!
      const yearSpec = generatePlannerPageSpec('2027', DEFAULT_PLANNER_OPTS);
      const yearPageRead = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&pageKey=2027`,
        headers: authHeaders(t.cookie),
      });
      expect(yearPageRead.statusCode).toBe(200);
      const stickers = yearPageRead.json<InkNotebookPageReadResponse>().data?.stickers ?? [];
      expect(stickers).toHaveLength(us2027.length);

      for (let i = 0; i < us2027.length; i++) {
        const holiday = us2027[i]!;
        const s = stickers[i]!;
        const cell = yearSpec.regions.find((r) => r.kind === 'day-cell' && r.date === holiday.date)!;
        expect(cell).toBeDefined();
        const stickerRect: InkNotebookRectPt = {
          xPt: s.xPt,
          yPt: s.yPt,
          widthPt: s.widthPt,
          heightPt: s.heightPt,
        };
        expect(isRectInside(stickerRect, cell.rect, 2)).toBe(true);
        if (cell.labelRect) {
          expect(rectOverlapArea(stickerRect, cell.labelRect)).toBeLessThan(1);
        }
      }

      // Verify TO DO text box landed inside the native TO DO section on 2027-12-14
      const daySpec = generatePlannerPageSpec('2027-12-14', DEFAULT_PLANNER_OPTS);
      const todoSection = daySpec.regions.find((r) => r.kind === 'section' && r.label === 'TO DO')!;
      const dayRead = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&pageKey=2027-12-14`,
        headers: authHeaders(t.cookie),
      });
      const textBoxes = dayRead.json<InkNotebookPageReadResponse>().data?.textBoxes ?? [];
      expect(textBoxes).toHaveLength(1);
      expect(textBoxes[0]!.text).toBe('Ship PA-300 release');
      expect(
        isRectInside(
          {
            xPt: textBoxes[0]!.xPt,
            yPt: textBoxes[0]!.yPt,
            widthPt: textBoxes[0]!.widthPt,
            heightPt: textBoxes[0]!.heightPt,
          },
          todoSection.rect,
          4,
        ),
      ).toBe(true);

      // Verify server-side rasterizer draws non-white template pixels for planner year, day, and paper grid
      const yearPng = await renderInkNotebookPagePng({
        widthPt: yearSpec.widthPt,
        heightPt: yearSpec.heightPt,
        pageData: yearPageRead.json<InkNotebookPageReadResponse>().data,
        templateDrawOps: yearSpec.drawOps,
        maxDimPx: 640,
      });
      const yearImg = inspectPngBuffer(yearPng.png);
      expect(yearImg.width).toBe(640);
      expect(yearImg.nonWhitePixels).toBeGreaterThan(2_000);

      const gridSpec = generatePaperPageSpec({ template: 'grid', widthPt: 595.28, heightPt: 841.89 });
      const gridPng = await renderInkNotebookPagePng({
        widthPt: gridSpec.widthPt,
        heightPt: gridSpec.heightPt,
        pageData: null,
        templateDrawOps: gridSpec.drawOps,
        maxDimPx: 400,
      });
      expect(inspectPngBuffer(gridPng.png).nonWhitePixels).toBeGreaterThan(500);
    });

    it('runs handwriting recognition on a generated planner day page using native time-slot & section regions', async () => {
      const dataDir = makeIsolatedDataDir();
      const observedContexts: string[] = [];

      const plannerLlmFetch: typeof fetch = async (url, init) => {
        const u = String(url);
        if (u.includes('vision-pa300.example.test')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            messages?: Array<{ role?: string; content?: unknown }>;
          };
          const userMsg = parsed.messages?.find((m) => m.role === 'user');
          const parts = Array.isArray(userMsg?.content)
            ? (userMsg.content as Array<{ type?: string; text?: string }>)
            : [];
          const userText = parts
            .filter((p) => p.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text!)
            .join('\n');
          const groups: Array<{ groupId: string; text: string; confidence: number; language: 'en' }> = [];
          for (const m of userText.matchAll(/Group\s+([a-zA-Z0-9_-]+)\s+\([^)]+\)\s*\|\s*Context:\s*([^\n]*)/g)) {
            const gid = m[1]!;
            const ctx = m[2] ?? '';
            observedContexts.push(ctx);
            groups.push({
              groupId: gid,
              text: ctx.includes('10:00') ? 'Architecture sync' : 'Write release notes',
              confidence: 0.96,
              language: 'en',
            });
          }
          return textReply(JSON.stringify({ groups }));
        }
        return textReply('ok');
      };

      const t = await createTestApp(
        {
          POCKETAGENT_DATA_DIR: dataDir,
          POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
          POCKETAGENT_INK_RECOGNITION_DEBOUNCE_MS: '40',
        },
        undefined,
        undefined,
        undefined,
        plannerLlmFetch,
      );
      cleanups.push(() => t.cleanup());

      const provRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: {
          label: 'Vision Test',
          kind: 'openai-compatible',
          baseUrl: 'https://vision-pa300.example.test/v1',
          apiKey: 'sk-test-pa300',
        },
      });
      expect(provRes.statusCode).toBe(201);
      const provId = provRes.json<{ id: string }>().id;

      const modelRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: {
          providerId: provId,
          modelId: 'vision-1',
          label: 'Vision 1',
          supportsImages: true,
        },
      });
      expect(modelRes.statusCode).toBe(201);
      const modelId = modelRes.json<{ id: string }>().id;

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { handwritingModelId: modelId },
      });

      const vault = await createLocalVault(t, 'RecogVault', 'recog-vault');
      const enableRes = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
        headers: authHeaders(t.cookie),
        payload: { handwritingRecognitionEnabled: true },
      });
      expect(enableRes.statusCode).toBe(200);

      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'planner',
          name: '2027 Daily',
          startYear: 2027,
          weekStart: 'sunday',
          template: 'pro-daily',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const nb = createRes.json<InkNotebookCreateResponse>().notebook;

      const daySpec = generatePlannerPageSpec('2027-12-14', DEFAULT_PLANNER_OPTS);
      const slot10 = daySpec.regions.find((r) => r.kind === 'time-slot' && r.time === '10:00')!;
      expect(slot10).toBeDefined();

      const saveRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 1,
          pageKey: '2027-12-14',
          baseVersion: null,
          data: makePageData({
            page: 1,
            pageKey: '2027-12-14',
            strokes: [
              makeStroke('s_slot10', [
                [slot10.rect.xPt + 120, slot10.rect.yPt + 24],
                [slot10.rect.xPt + 240, slot10.rect.yPt + 28],
                [slot10.rect.xPt + 310, slot10.rect.yPt + 22],
              ]),
            ],
          }),
        },
      });
      expect(saveRes.statusCode).toBe(200);

      const recRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/recognize`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, page: 1, pageKey: '2027-12-14', force: true },
      });
      expect(recRes.statusCode).toBe(200);
      expect(observedContexts.some((c) => c.includes('10:00'))).toBe(true);

      const getRec = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/recognition?path=${encodeURIComponent(nb.path)}&pageKey=2027-12-14`,
        headers: authHeaders(t.cookie),
      });
      expect(getRec.statusCode).toBe(200);
      const recBody = getRec.json<InkNotebookPageRecognitionResponse>();
      expect(recBody.groups).toHaveLength(1);
      expect(recBody.groups[0]!.text).toBe('Architecture sync');
      expect(recBody.groups[0]!.contextLabel).toContain('10:00');

      const md = fs.readFileSync(path.join(vault.path, nb.path), 'utf8');
      expect(md).toContain('Architecture sync');
    });
  });

  describe('C. Blank & paper notebooks: templates, page management, sparse storage & git-sync reorder merge', () => {
    it('supports A4/Letter/custom sizes, sparse page creation, add/set_template/duplicate/reorder/delete without renaming page files', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const vault = await createLocalVault(t, 'PaperVault', 'paper-vault');

      // 1. Create A4 lined notebook with 2 initial pages
      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'paper',
          name: 'Meeting Notes',
          template: 'lined',
          sizePreset: 'a4',
          orientation: 'portrait',
          initialPages: 2,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<InkNotebookCreateResponse>();
      expect(created.pdfPath).toBeNull();
      const bg1 = created.background as InkNotebookPaperBackground;
      expect(bg1.kind).toBe('paper');
      expect(bg1.defaultTemplate).toBe('lined');
      expect(bg1.defaultSize).toEqual([595.28, 841.89]);
      expect(bg1.pages).toHaveLength(2);
      const [pageA, pageB] = bg1.pages;

      // Sparse: 0 page files on disk initially
      const inkDir = path.join(vault.path, 'Meeting Notes.ink');
      expect(fs.existsSync(inkDir) ? fs.readdirSync(inkDir) : []).toEqual([]);

      // 2. Write a stroke onto pageA -> creates ONLY `p_<idA>.json`
      const saveA = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: created.notebook.path,
          page: 1,
          pageKey: pageA!.id,
          baseVersion: null,
          data: makePageData({
            page: 1,
            pageKey: pageA!.id,
            widthPt: 595.28,
            heightPt: 841.89,
            strokes: [makeStroke('s_note_a')],
          }),
        },
      });
      expect(saveA.statusCode).toBe(200);
      expect(fs.readdirSync(inkDir)).toEqual([`${pageA!.id}.json`]);

      // 3. Add a dotted page & change pageB's template to grid
      const addRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'add', template: 'dotted' } },
      });
      expect(addRes.statusCode).toBe(200);
      const afterAdd = addRes.json<ManagePaperNotebookPagesResponse>();
      expect(afterAdd.background.pages).toHaveLength(3);
      const pageC = afterAdd.background.pages[2]!;
      expect(pageC.template).toBe('dotted');

      const tmplRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: {
          path: created.notebook.path,
          action: { op: 'set_template', pageId: pageB!.id, template: 'grid' },
        },
      });
      expect(tmplRes.statusCode).toBe(200);
      expect(
        tmplRes.json<ManagePaperNotebookPagesResponse>().background.pages.find((p) => p.id === pageB!.id)?.template,
      ).toBe('grid');

      // 4. Duplicate unwritten pageB -> stays sparse; duplicate written pageA -> copies strokes with fresh stroke IDs
      const dupUnwritten = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'duplicate', pageId: pageB!.id } },
      });
      expect(dupUnwritten.statusCode).toBe(200);
      const dupBId = dupUnwritten.json<ManagePaperNotebookPagesResponse>().addedPageId!;
      expect(fs.readdirSync(inkDir)).toEqual([`${pageA!.id}.json`]); // still only 1 file!

      const dupWritten = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'duplicate', pageId: pageA!.id } },
      });
      expect(dupWritten.statusCode).toBe(200);
      const dupAId = dupWritten.json<ManagePaperNotebookPagesResponse>().addedPageId!;
      expect(fs.readdirSync(inkDir).sort()).toEqual([`${pageA!.id}.json`, `${dupAId}.json`].sort());

      const dupARead = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(created.notebook.path)}&pageKey=${encodeURIComponent(dupAId)}`,
        headers: authHeaders(t.cookie),
      });
      const dupAData = dupARead.json<InkNotebookPageReadResponse>().data!;
      expect(dupAData.strokes).toHaveLength(1);
      expect(dupAData.strokes[0]!.id).not.toBe('s_note_a'); // fresh stroke ID

      // 5. Reorder pages: move pageC first, pageA last -> `.ink/` files are NEVER renamed!
      const newOrder = [pageC.id, pageB!.id, dupBId, dupAId, pageA!.id];
      const reorderRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'reorder', pageIds: newOrder } },
      });
      expect(reorderRes.statusCode).toBe(200);
      expect(reorderRes.json<ManagePaperNotebookPagesResponse>().background.pages.map((p) => p.id)).toEqual(newOrder);
      expect(fs.readdirSync(inkDir).sort()).toEqual([`${pageA!.id}.json`, `${dupAId}.json`].sort());

      // 6. Delete duplicated pageA -> removes its .ink file; deleting down to last page refuses deleting the final page
      const delDupA = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'delete', pageId: dupAId } },
      });
      expect(delDupA.statusCode).toBe(200);
      expect(fs.readdirSync(inkDir)).toEqual([`${pageA!.id}.json`]);

      for (const pid of [pageC.id, pageB!.id, dupBId]) {
        const d = await t.app.inject({
          method: 'POST',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
          headers: authHeaders(t.cookie),
          payload: { path: created.notebook.path, action: { op: 'delete', pageId: pid } },
        });
        expect(d.statusCode).toBe(200);
      }
      const delLast = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: created.notebook.path, action: { op: 'delete', pageId: pageA!.id } },
      });
      expect(delLast.statusCode).toBe(400);

      // 7. Custom size paper notebook
      const customRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'paper',
          name: 'Sketchpad',
          template: 'blank',
          sizePreset: 'custom',
          customSize: [900, 1200],
        },
      });
      expect(customRes.statusCode).toBe(201);
      expect((customRes.json<InkNotebookCreateResponse>().background as InkNotebookPaperBackground).defaultSize).toEqual([
        900, 1200,
      ]);
    });

    it('auto-merges concurrent paper notebook page reorders, page additions, and strokes over git sync while pausing on conflicting user prose', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());

      // Set up local bare git remote + initial commit + peerB clone
      const gitRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-300-git-')));
      cleanups.push(() => fs.rmSync(gitRoot, { recursive: true, force: true }));
      const bareRemote = path.join(gitRoot, 'remote.git');
      const seedDir = path.join(gitRoot, 'seed');
      const peerB = path.join(gitRoot, 'peer-b');
      fs.mkdirSync(bareRemote);
      git(bareRemote, ['init', '--bare', '-b', 'main']);
      git(gitRoot, ['clone', bareRemote, seedDir]);
      configureGitIdentity(seedDir, 'Seed', 'seed@example.com');
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# Notes Vault\n');
      git(seedDir, ['add', '-A']);
      git(seedDir, ['commit', '-m', 'Initial vault']);
      git(seedDir, ['push', '-u', 'origin', 'main']);
      git(gitRoot, ['clone', bareRemote, peerB]);
      configureGitIdentity(peerB, 'Peer B', 'peerb@example.com');

      // Clone 1 via PocketAgent API
      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'clone',
          remoteUrl: bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'clone-a',
          name: 'Paper Sync Vault',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path, 'Clone A', 'clonea@example.com');

      // Create 2-page paper notebook and write a base stroke on pageA
      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'paper',
          name: 'Lab Book',
          template: 'grid',
          sizePreset: 'letter',
          initialPages: 2,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<InkNotebookCreateResponse>();
      const nb = created.notebook;
      const bg = created.background as InkNotebookPaperBackground;
      const [pageA, pageB] = bg.pages;

      const saveBase = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 1,
          pageKey: pageA!.id,
          baseVersion: null,
          data: makePageData({
            page: 1,
            pageKey: pageA!.id,
            widthPt: 612,
            heightPt: 792,
            strokes: [makeStroke('s_base', [[100, 100], [180, 140]], { updatedAt: '2027-01-01T10:00:00.000Z' })],
            updatedAt: '2027-01-01T10:00:00.000Z',
          }),
        },
      });
      expect(saveBase.statusCode).toBe(200);

      // Push initial notebook from Clone 1 and pull into Peer B
      const sync1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync1.statusCode).toBe(200);
      expect(sync1.json<TriggerVaultSyncResponse>().syncStatus.state).not.toBe('conflict');
      git(peerB, ['pull', '--rebase']);

      // --- Concurrent edits ---
      // Peer B: adds a new page `p_peer_new` to Lab Book.ink.md AND adds a stroke to pageA.json
      const peerMdPath = path.join(peerB, nb.path);
      const peerMd = fs.readFileSync(peerMdPath, 'utf8');
      const peerParsed = parseInkNotebookFrontmatter(peerMd);
      expect(peerParsed.ok).toBe(true);
      if (!peerParsed.ok || peerParsed.metadata.background.kind !== 'paper') {
        throw new Error('Expected paper frontmatter in Peer B');
      }
      const peerUpdatedMd = spliceInkNotebookFrontmatter(peerMd, {
        background: {
          ...peerParsed.metadata.background,
          pages: [...peerParsed.metadata.background.pages, { id: 'p_peer_new', template: 'dotted' }],
        },
      });
      expect(peerUpdatedMd).not.toBe(peerMd);
      fs.writeFileSync(peerMdPath, peerUpdatedMd);

      const peerPageAPath = path.join(peerB, 'Lab Book.ink', `${pageA!.id}.json`);
      const peerPageAData = makePageData({
        page: 1,
        pageKey: pageA!.id,
        widthPt: 612,
        heightPt: 792,
        strokes: [
          makeStroke('s_base', [[100, 100], [180, 140]], { updatedAt: '2027-01-01T10:00:00.000Z' }),
          makeStroke('s_peer_b', [[220, 220], [300, 260]], {
            color: '#dc2626',
            createdAt: '2027-01-01T10:15:00.000Z',
            updatedAt: '2027-01-01T10:15:00.000Z',
          }),
        ],
        updatedAt: '2027-01-01T10:15:00.000Z',
      });
      fs.writeFileSync(peerPageAPath, serializeInkNotebookPage(peerPageAData));
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B adds page and stroke']);
      git(peerB, ['push', 'origin', 'main']);

      // Clone 1 concurrently: reorders [pageB, pageA] AND adds `s_clone_a` to pageA.json
      const reorderRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, action: { op: 'reorder', pageIds: [pageB!.id, pageA!.id] } },
      });
      expect(reorderRes.statusCode).toBe(200);

      const readA = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&pageKey=${encodeURIComponent(pageA!.id)}`,
        headers: authHeaders(t.cookie),
      });
      const currentV = readA.json<InkNotebookPageReadResponse>().version!;
      const saveCloneA = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 2,
          pageKey: pageA!.id,
          baseVersion: currentV,
          data: makePageData({
            page: 2,
            pageKey: pageA!.id,
            widthPt: 612,
            heightPt: 792,
            strokes: [
              makeStroke('s_base', [[100, 100], [180, 140]], { updatedAt: '2027-01-01T10:00:00.000Z' }),
              makeStroke('s_clone_a', [[350, 350], [420, 390]], {
                color: '#1d4ed8',
                createdAt: '2027-01-01T10:14:00.000Z',
                updatedAt: '2027-01-01T10:14:00.000Z',
              }),
            ],
            updatedAt: '2027-01-01T10:14:00.000Z',
          }),
        },
      });
      expect(saveCloneA.statusCode).toBe(200);

      // Sync Clone 1 -> MUST auto-merge both Lab Book.ink.md AND Lab Book.ink/<pageA>.json!
      const sync2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync2.statusCode).toBe(200);
      const status2 = sync2.json<TriggerVaultSyncResponse>().syncStatus;
      expect(status2.state).not.toBe('conflict');
      expect(status2.paused).toBe(false);

      // Merged manifest has Clone 1's reorder [pageB, pageA] PLUS Peer B's new page `p_peer_new`!
      const mergedMd = fs.readFileSync(path.join(vault.path, nb.path), 'utf8');
      const parsedFm = parseInkNotebookFrontmatter(mergedMd);
      expect(parsedFm.ok).toBe(true);
      if (parsedFm.ok) {
        expect(parsedFm.metadata.background.kind).toBe('paper');
        const mergedPages = (parsedFm.metadata.background as InkNotebookPaperBackground).pages;
        expect(mergedPages.map((p) => p.id)).toEqual([pageB!.id, pageA!.id, 'p_peer_new']);
      }
      // Rebuilt index block reflects pageA's new position (Page 2) AND all 3 merged strokes!
      expect(mergedMd).toContain('## Page 2');
      expect(mergedMd).toContain('- 3 ink strokes');

      // Merged pageA JSON has ALL 3 strokes (s_base, s_clone_a, s_peer_b)
      const mergedPage = parseInkNotebookPageJson(
        fs.readFileSync(path.join(vault.path, 'Lab Book.ink', `${pageA!.id}.json`), 'utf8'),
      );
      expect(mergedPage.ok).toBe(true);
      if (mergedPage.ok) {
        expect(mergedPage.page.strokes.map((s) => s.id).sort()).toEqual(['s_base', 's_clone_a', 's_peer_b']);
      }

      // Direct unit check on mergeInkNotebookManifests: conflicting user prose outside managed markers returns ok: false
      const baseDoc = mergedMd + '\nMy manual paragraph.\n';
      const oursDoc = mergedMd + '\nClone A edited paragraph.\n';
      const theirsDoc = mergedMd + '\nPeer B edited paragraph.\n';
      const proseConflict = mergeInkNotebookManifests({ baseRaw: baseDoc, oursRaw: oursDoc, theirsRaw: theirsDoc });
      expect(proseConflict.ok).toBe(false);
    });
  });

  describe('D. Regression: PDF-backed notebooks continue working unchanged', () => {
    it('imports a PDF notebook, saves sparse page-0001.json without pageKey field, and serves layout', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const vault = await createLocalVault(t, 'PdfRegressionVault', 'pdf-reg');

      const pdfBytes = await createSamplePdfBytes([
        [612, 792],
        [612, 792],
      ]);
      const impRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=Legacy%20PDF&pdfName=legacy.pdf`,
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(impRes.statusCode).toBe(201);
      const created = impRes.json<InkNotebookCreateResponse>();
      expect(created.background.kind).toBe('pdf');
      const nb = created.notebook;

      const saveRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 1,
          baseVersion: null,
          data: makePageData({ page: 1, widthPt: 612, heightPt: 792, strokes: [makeStroke('s_pdf1')] }),
        },
      });
      expect(saveRes.statusCode).toBe(200);
      const p1Path = path.join(vault.path, 'Legacy PDF.ink', 'page-0001.json');
      expect(fs.existsSync(p1Path)).toBe(true);
      const rawJson = JSON.parse(fs.readFileSync(p1Path, 'utf8')) as Record<string, unknown>;
      expect(rawJson.page).toBe(1);
      expect(rawJson.pageKey).toBeUndefined();
    });
  });

  describe('E. Safe 3-way .ink.md manifest merge, index block rebuild & lowercase page IDs', () => {
    function makeTextBox(id: string, text: string, yPt = 140): InkNotebookTextBox {
      const ts = '2027-02-01T10:00:00.000Z';
      return {
        id,
        text,
        xPt: 80,
        yPt,
        widthPt: 260,
        heightPt: 40,
        fontSizePt: 14,
        color: '#1f2937',
        source: 'user',
        createdAt: ts,
        updatedAt: ts,
      };
    }

    function makeRegion(id: string, label: string, yPt = 100): InkNotebookLayoutRegion {
      return {
        id,
        kind: 'section',
        label,
        rect: { xPt: 40, yPt, widthPt: 300, heightPt: 120 },
        source: 'manual',
      };
    }

    function setupBareGitRepo(): { bareRemote: string; peerB: string } {
      const gitRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-300-merge-git-')));
      cleanups.push(() => fs.rmSync(gitRoot, { recursive: true, force: true }));
      const bareRemote = path.join(gitRoot, 'remote.git');
      const seedDir = path.join(gitRoot, 'seed');
      const peerB = path.join(gitRoot, 'peer-b');
      fs.mkdirSync(bareRemote);
      git(bareRemote, ['init', '--bare', '-b', 'main']);
      git(gitRoot, ['clone', bareRemote, seedDir]);
      configureGitIdentity(seedDir, 'Seed', 'seed@example.com');
      fs.writeFileSync(path.join(seedDir, 'README.md'), '# Vault\n');
      git(seedDir, ['add', '-A']);
      git(seedDir, ['commit', '-m', 'Initial commit']);
      git(seedDir, ['push', '-u', 'origin', 'main']);
      git(gitRoot, ['clone', bareRemote, peerB]);
      configureGitIdentity(peerB, 'Peer B', 'peerb@example.com');
      return { bareRemote, peerB };
    }

    it('enforces strictly lowercase paper page IDs to prevent case-insensitive filesystem collisions', () => {
      expect(INK_PAPER_PAGE_ID_RE.test('p_01m9rxj9w5nn7rwmwra59mw87j')).toBe(true);
      expect(INK_PAPER_PAGE_ID_RE.test('p_page_1-a')).toBe(true);
      expect(INK_PAPER_PAGE_ID_RE.test('p_01M9RXJ9')).toBe(false);
      expect(INK_PAPER_PAGE_ID_RE.test('p_Upper')).toBe(false);
    });

    it('merges disjoint pageDates, regionOverrides, datesConfirmed, unrecognised keys & paper reorder without loss, and declines every same-field conflict', () => {
      const basePaper = createInkNotebookMarkdown({
        title: 'Field Book',
        background: {
          kind: 'paper',
          defaultTemplate: 'lined',
          defaultSize: [595.28, 841.89],
          pageCount: 2,
          pages: [{ id: 'p_alpha' }, { id: 'p_beta' }],
        },
      });

      const d1: InkNotebookPageDate = { kind: 'day', date: '2027-03-01', source: 'manual' };
      const d2: InkNotebookPageDate = { kind: 'day', date: '2027-03-02', source: 'manual' };
      const d1Conflict: InkNotebookPageDate = { kind: 'day', date: '2027-03-09', source: 'manual' };
      const r1 = [makeRegion('r_a', 'GOALS', 80)];
      const r2 = [makeRegion('r_b', 'NOTES', 220)];
      const r1Conflict = [makeRegion('r_a2', 'DIFFERENT', 120)];

      const addCustomKey = (md: string, line: string) => md.replace('\n---\n', `\n${line}\n---\n`);

      // Disjoint edits on BOTH sides:
      // Ours: reorder [p_beta, p_alpha], set pageDates["1"], regionOverrides["1"], custom `icon: book`
      const oursDisjoint = addCustomKey(
        spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 2,
            pages: [{ id: 'p_beta' }, { id: 'p_alpha', template: 'grid' }],
          },
          pageDates: { '1': d1 },
          regionOverrides: { '1': r1 },
        }),
        'icon: book',
      );
      // Theirs: add p_gamma, set pageDates["2"], regionOverrides["2"], datesConfirmed: true, custom `tags: [field]`
      const theirsDisjoint = addCustomKey(
        spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 3,
            pages: [{ id: 'p_alpha' }, { id: 'p_beta' }, { id: 'p_gamma', template: 'dotted' }],
          },
          datesConfirmed: true,
          pageDates: { '2': d2 },
          regionOverrides: { '2': r2 },
        }),
        'tags: [field]',
      );

      const merged = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: oursDisjoint,
        theirsRaw: theirsDisjoint,
      });
      expect(merged.ok).toBe(true);
      if (merged.ok) {
        const parsed = parseInkNotebookFrontmatter(merged.serialized);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(parsed.metadata.datesConfirmed).toBe(true);
          expect(parsed.metadata.pageDates).toEqual({ '1': d1, '2': d2 });
          expect(parsed.metadata.regionOverrides).toEqual({ '1': r1, '2': r2 });
          const bg = parsed.metadata.background as InkNotebookPaperBackground;
          expect(bg.pages.map((p) => p.id)).toEqual(['p_beta', 'p_alpha', 'p_gamma']);
          expect(bg.pages.find((p) => p.id === 'p_alpha')?.template).toBe('grid');
          expect(bg.pages.find((p) => p.id === 'p_gamma')?.template).toBe('dotted');
        }
        // Unrecognised custom frontmatter keys from BOTH sides preserved
        expect(merged.serialized).toContain('icon: book');
        expect(merged.serialized).toContain('tags: [field]');
      }

      // Same pageDates key changed differently -> MUST decline
      const pdConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: spliceInkNotebookFrontmatter(basePaper, { pageDates: { '1': d1 } }),
        theirsRaw: spliceInkNotebookFrontmatter(basePaper, { pageDates: { '1': d1Conflict } }),
      });
      expect(pdConflict).toEqual({ ok: false, reason: 'page_dates_conflict' });

      // Same regionOverrides key changed differently -> MUST decline
      const roConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: spliceInkNotebookFrontmatter(basePaper, { regionOverrides: { '1': r1 } }),
        theirsRaw: spliceInkNotebookFrontmatter(basePaper, { regionOverrides: { '1': r1Conflict } }),
      });
      expect(roConflict).toEqual({ ok: false, reason: 'region_overrides_conflict' });

      // datesConfirmed changed differently -> MUST decline
      const dcConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: spliceInkNotebookFrontmatter(basePaper, { datesConfirmed: true }),
        theirsRaw: spliceInkNotebookFrontmatter(basePaper, { datesConfirmed: false }),
      });
      expect(dcConflict).toEqual({ ok: false, reason: 'dates_confirmed_conflict' });

      // Format version / minReaderVersion changed differently -> MUST decline
      const fvConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: basePaper.replace('pa-ink-notebook: "1.0"', 'pa-ink-notebook: "1.1"'),
        theirsRaw: basePaper.replace('pa-ink-notebook: "1.0"', 'pa-ink-notebook: "1.2"'),
      });
      expect(fvConflict).toEqual({ ok: false, reason: 'format_version_conflict' });

      const futureMin = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: basePaper.replace('pa-ink-notebook-min: "1.0"', 'pa-ink-notebook-min: "2.0"'),
        theirsRaw: basePaper,
      });
      expect(futureMin).toEqual({ ok: false, reason: 'unsupported_format_version' });

      // Same unrecognised custom key changed differently -> MUST decline
      const customConflict = mergeInkNotebookManifests({
        baseRaw: addCustomKey(basePaper, 'icon: star'),
        oursRaw: addCustomKey(basePaper, 'icon: moon'),
        theirsRaw: addCustomKey(basePaper, 'icon: sun'),
      });
      expect(customConflict).toEqual({ ok: false, reason: 'unknown_frontmatter_key_conflict' });

      // Same paper page template edited differently -> MUST decline
      const tplConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 2,
            pages: [{ id: 'p_alpha', template: 'grid' }, { id: 'p_beta' }],
          },
        }),
        theirsRaw: spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 2,
            pages: [{ id: 'p_alpha', template: 'dotted' }, { id: 'p_beta' }],
          },
        }),
      });
      expect(tplConflict).toEqual({ ok: false, reason: 'paper_page_template_conflict' });

      // Paper page delete vs modify -> MUST decline
      const delModConflict = mergeInkNotebookManifests({
        baseRaw: basePaper,
        oursRaw: spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 1,
            pages: [{ id: 'p_beta' }],
          },
        }),
        theirsRaw: spliceInkNotebookFrontmatter(basePaper, {
          background: {
            kind: 'paper',
            defaultTemplate: 'lined',
            defaultSize: [595.28, 841.89],
            pageCount: 2,
            pages: [{ id: 'p_alpha', template: 'grid' }, { id: 'p_beta' }],
          },
        }),
      });
      expect(delModConflict).toEqual({ ok: false, reason: 'paper_page_delete_modify_conflict' });

      // Non-paper backgrounds (PDF & generated planner):
      // 1) Identical background + disjoint frontmatter edits -> merges field-wise without loss
      const basePdf = createInkNotebookMarkdown({
        title: 'Annual PDF',
        background: { kind: 'pdf', file: 'Annual.pdf', pageCount: 10, defaultSize: [612, 792] },
      });
      const pdfOurs = addCustomKey(
        spliceInkNotebookFrontmatter(basePdf, { pageDates: { '1': d1 }, regionOverrides: { '1': r1 } }),
        'icon: calendar',
      );
      const pdfTheirs = spliceInkNotebookFrontmatter(basePdf, {
        datesConfirmed: true,
        pageDates: { '2': d2 },
        regionOverrides: { '2': r2 },
      });
      const pdfMerged = mergeInkNotebookManifests({ baseRaw: basePdf, oursRaw: pdfOurs, theirsRaw: pdfTheirs });
      expect(pdfMerged.ok).toBe(true);
      if (pdfMerged.ok) {
        expect(pdfMerged.metadata.datesConfirmed).toBe(true);
        expect(pdfMerged.metadata.pageDates).toEqual({ '1': d1, '2': d2 });
        expect(pdfMerged.metadata.regionOverrides).toEqual({ '1': r1, '2': r2 });
        expect(pdfMerged.serialized).toContain('icon: calendar');
      }

      // 2) Non-paper background modified on one side -> MUST decline (never silently drop!)
      const pdfBgChanged = mergeInkNotebookManifests({
        baseRaw: basePdf,
        oursRaw: spliceInkNotebookFrontmatter(basePdf, {
          background: { kind: 'pdf', file: 'Annual-v2.pdf', pageCount: 10, defaultSize: [612, 792] },
        }),
        theirsRaw: pdfTheirs,
      });
      expect(pdfBgChanged).toEqual({ ok: false, reason: 'non_paper_background_changed' });

      const basePlanner = createInkNotebookMarkdown({
        title: '2027 Plan',
        background: {
          kind: 'planner',
          template: 'pro-daily',
          startYear: 2027,
          weekStart: 'sunday',
          defaultSize: [2048, 1536],
        },
      });
      const plannerBgChanged = mergeInkNotebookManifests({
        baseRaw: basePlanner,
        oursRaw: spliceInkNotebookFrontmatter(basePlanner, {
          background: {
            kind: 'planner',
            template: 'pro-daily',
            startYear: 2027,
            weekStart: 'monday',
            defaultSize: [2048, 1536],
          },
        }),
        theirsRaw: spliceInkNotebookFrontmatter(basePlanner, { datesConfirmed: true }),
      });
      expect(plannerBgChanged).toEqual({ ok: false, reason: 'non_paper_background_changed' });

      // 3) Managed index block safety: conflicting index blocks decline without allowRebuildManagedIndex,
      //    AND decline even WITH allowRebuildManagedIndex when recognized handwriting text is present!
      const idxA = syncInkNotebookDateSectionsInMarkdown(basePdf, [
        { page: 1, strokeCount: 1, stickerNames: [], textBoxes: ['From A'] },
      ]);
      const idxB = syncInkNotebookDateSectionsInMarkdown(basePdf, [
        { page: 2, strokeCount: 1, stickerNames: [], textBoxes: ['From B'] },
      ]);
      expect(
        mergeInkNotebookManifests({ baseRaw: basePdf, oursRaw: idxA, theirsRaw: idxB }),
      ).toEqual({ ok: false, reason: 'managed_index_block_conflict' });

      const idxAllowed = mergeInkNotebookManifests({
        baseRaw: basePdf,
        oursRaw: idxA,
        theirsRaw: idxB,
        allowRebuildManagedIndex: true,
      });
      expect(idxAllowed.ok).toBe(true);
      if (idxAllowed.ok) {
        expect(idxAllowed.needsIndexRebuild).toBe(true);
      }

      const idxRecA = syncInkNotebookDateSectionsInMarkdown(basePdf, [
        {
          page: 1,
          strokeCount: 1,
          stickerNames: [],
          textBoxes: [],
          recognizedGroups: [{ groupId: 'g_aaaa111122', text: 'Standup', contextLabel: '09:00' }],
        },
      ]);
      expect(indexBlockHasRecognizedText(idxRecA.slice(idxRecA.indexOf('<!-- pa-ink-pages:start -->')))).toBe(true);
      expect(
        mergeInkNotebookManifests({
          baseRaw: basePdf,
          oursRaw: idxRecA,
          theirsRaw: idxB,
          allowRebuildManagedIndex: true,
        }),
      ).toEqual({ ok: false, reason: 'managed_index_has_recognized_text' });
    });

    it('git-sync: merges paper notebook pageDates, regionOverrides, reorder & concurrent different-page text boxes with rebuilt index block', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const { bareRemote, peerB } = setupBareGitRepo();

      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'clone',
          remoteUrl: bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'clone-paper-meta',
          name: 'Paper Meta Sync',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path, 'Clone A', 'clonea@example.com');

      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: { kind: 'paper', name: 'Project Log', template: 'lined', sizePreset: 'a4', initialPages: 2 },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json<InkNotebookCreateResponse>();
      const nb = created.notebook;
      const [pageA, pageB] = (created.background as InkNotebookPaperBackground).pages;
      expect(pageA!.id).toMatch(INK_PAPER_PAGE_ID_RE);
      expect(pageB!.id).toMatch(INK_PAPER_PAGE_ID_RE);

      // Push initial notebook & pull into Peer B
      const sync1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync1.statusCode).toBe(200);
      git(peerB, ['pull', '--rebase']);

      const d1: InkNotebookPageDate = { kind: 'day', date: '2027-04-01', source: 'manual' };
      const d2: InkNotebookPageDate = { kind: 'day', date: '2027-04-02', source: 'manual' };
      const r1 = [makeRegion('r_p1', 'TASKS', 60)];
      const r2 = [makeRegion('r_p2', 'IDEAS', 180)];

      // Peer B: writes text box on pageB, sets pageDates["2"] + regionOverrides["2"] + datesConfirmed: true, adds p_peer_c
      const peerMdPath = path.join(peerB, nb.path);
      const peerMdBase = fs.readFileSync(peerMdPath, 'utf8');
      const peerParsed = parseInkNotebookFrontmatter(peerMdBase);
      if (!peerParsed.ok || peerParsed.metadata.background.kind !== 'paper') throw new Error('bad peer paper');
      const peerPageBData: InkNotebookPageData = {
        ...makePageData({ page: 2, pageKey: pageB!.id, widthPt: 595.28, heightPt: 841.89 }),
        textBoxes: [makeTextBox('tb_peer_b', 'Agenda from Peer B')],
      };
      fs.mkdirSync(path.join(peerB, 'Project Log.ink'), { recursive: true });
      fs.writeFileSync(
        path.join(peerB, 'Project Log.ink', `${pageB!.id}.json`),
        serializeInkNotebookPage(peerPageBData),
      );
      let peerMdNext = spliceInkNotebookFrontmatter(peerMdBase, {
        background: {
          ...peerParsed.metadata.background,
          pages: [...peerParsed.metadata.background.pages, { id: 'p_peer_c', template: 'dotted' }],
        },
        datesConfirmed: true,
        pageDates: { '2': d2 },
        regionOverrides: { '2': r2 },
      });
      peerMdNext = syncInkNotebookDateSectionsInMarkdown(peerMdNext, [
        { page: 2, pageKey: pageB!.id, pageDate: d2, strokeCount: 0, stickerNames: [], textBoxes: ['Agenda from Peer B'] },
      ]);
      fs.writeFileSync(peerMdPath, peerMdNext);
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B adds page, metadata, and text box']);
      git(peerB, ['push', 'origin', 'main']);

      // Clone A concurrently: writes text box on pageA, reorders [pageB, pageA], sets pageDates["1"] + regionOverrides["1"]
      const saveA = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 1,
          pageKey: pageA!.id,
          baseVersion: null,
          data: {
            ...makePageData({ page: 1, pageKey: pageA!.id, widthPt: 595.28, heightPt: 841.89 }),
            textBoxes: [makeTextBox('tb_clone_a', 'Decisions from Clone A')],
          },
        },
      });
      expect(saveA.statusCode).toBe(200);

      const reorderRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, action: { op: 'reorder', pageIds: [pageB!.id, pageA!.id] } },
      });
      expect(reorderRes.statusCode).toBe(200);

      const updDatesRes = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/dates`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          pageDateUpdates: { '1': d1 },
          regionOverrideUpdates: { '1': r1 },
        },
      });
      expect(updDatesRes.statusCode).toBe(200);

      // Sync Clone A -> must merge WITHOUT conflict pause and preserve ALL metadata + BOTH text boxes!
      const sync2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync2.statusCode).toBe(200);
      const status2 = sync2.json<TriggerVaultSyncResponse>().syncStatus;
      expect(status2.state).not.toBe('conflict');
      expect(status2.paused).toBe(false);

      const mergedMd = fs.readFileSync(path.join(vault.path, nb.path), 'utf8');
      const mergedFm = parseInkNotebookFrontmatter(mergedMd);
      expect(mergedFm.ok).toBe(true);
      if (mergedFm.ok) {
        expect(mergedFm.metadata.datesConfirmed).toBe(true);
        expect(mergedFm.metadata.pageDates).toEqual({ '1': d1, '2': d2 });
        expect(mergedFm.metadata.regionOverrides).toEqual({ '1': r1, '2': r2 });
        expect((mergedFm.metadata.background as InkNotebookPaperBackground).pages.map((p) => p.id)).toEqual([
          pageB!.id,
          pageA!.id,
          'p_peer_c',
        ]);
      }
      // Index block rebuilt deterministically from merged page files + new order + merged pageDates!
      expect(mergedMd).toContain('## 2027-04-01 — Page 1');
      expect(mergedMd).toContain('- Agenda from Peer B');
      expect(mergedMd).toContain('## 2027-04-02 — Page 2');
      expect(mergedMd).toContain('- Decisions from Clone A');
    });

    it('git-sync: PDF notebook merges disjoint frontmatter + different-page index blocks, and PAUSES on conflicting frontmatter, background change, or recognized text conflict', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const { bareRemote, peerB } = setupBareGitRepo();

      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'clone',
          remoteUrl: bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'clone-pdf-sync',
          name: 'PDF Manifest Sync',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path, 'Clone A', 'clonea@example.com');

      const pdfBytes = await createSamplePdfBytes([
        [612, 792],
        [612, 792],
      ]);
      const impRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=Shared%20PDF&pdfName=shared.pdf`,
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(impRes.statusCode).toBe(201);
      const nb = impRes.json<InkNotebookCreateResponse>().notebook;

      // Initial push + pull into Peer B
      const sync1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync1.statusCode).toBe(200);
      git(peerB, ['pull', '--rebase']);

      const d1: InkNotebookPageDate = { kind: 'day', date: '2026-06-01', source: 'manual' };
      const d2: InkNotebookPageDate = { kind: 'day', date: '2026-06-02', source: 'manual' };

      // --- Part 1: Disjoint PDF frontmatter + different-page text boxes -> merges cleanly! ---
      const peerMdPath = path.join(peerB, nb.path);
      fs.mkdirSync(path.join(peerB, 'Shared PDF.ink'), { recursive: true });
      fs.writeFileSync(
        path.join(peerB, 'Shared PDF.ink', 'page-0002.json'),
        serializeInkNotebookPage({
          ...makePageData({ page: 2, widthPt: 612, heightPt: 792 }),
          textBoxes: [makeTextBox('tb_pdf_b', 'PDF Note Beta')],
        }),
      );
      let peerMd1 = spliceInkNotebookFrontmatter(fs.readFileSync(peerMdPath, 'utf8'), {
        datesConfirmed: true,
        pageDates: { '2': d2 },
      });
      peerMd1 = syncInkNotebookDateSectionsInMarkdown(peerMd1, [
        { page: 2, pageDate: d2, strokeCount: 0, stickerNames: [], textBoxes: ['PDF Note Beta'] },
      ]);
      fs.writeFileSync(peerMdPath, peerMd1);
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B edits page 2 and date 2']);
      git(peerB, ['push', 'origin', 'main']);

      // Clone A concurrently writes text box on Page 1 and sets pageDates["1"]
      const savePdfA = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 1,
          baseVersion: null,
          data: {
            ...makePageData({ page: 1, widthPt: 612, heightPt: 792 }),
            textBoxes: [makeTextBox('tb_pdf_a', 'PDF Note Alpha')],
          },
        },
      });
      expect(savePdfA.statusCode).toBe(200);
      const updPdfA = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/dates`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, pageDateUpdates: { '1': d1 } },
      });
      expect(updPdfA.statusCode).toBe(200);

      const syncDisjoint = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(syncDisjoint.statusCode).toBe(200);
      expect(syncDisjoint.json<TriggerVaultSyncResponse>().syncStatus.state).not.toBe('conflict');

      const mergedPdfMd = fs.readFileSync(path.join(vault.path, nb.path), 'utf8');
      const parsedPdfFm = parseInkNotebookFrontmatter(mergedPdfMd);
      expect(parsedPdfFm.ok).toBe(true);
      if (parsedPdfFm.ok) {
        expect(parsedPdfFm.metadata.datesConfirmed).toBe(true);
        expect(parsedPdfFm.metadata.pageDates).toEqual({ '1': d1, '2': d2 });
      }
      expect(mergedPdfMd).toContain('- PDF Note Alpha');
      expect(mergedPdfMd).toContain('- PDF Note Beta');

      // --- Part 2: Conflicting PDF frontmatter (same pageDates["1"] edited differently) -> MUST pause! ---
      git(peerB, ['pull', '--rebase']);
      const peerConflictMd = spliceInkNotebookFrontmatter(fs.readFileSync(peerMdPath, 'utf8'), {
        pageDates: { '1': { kind: 'day', date: '2026-06-10', source: 'manual' }, '2': d2 },
      });
      fs.writeFileSync(peerMdPath, peerConflictMd);
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B changes page 1 date to June 10']);
      git(peerB, ['push', 'origin', 'main']);

      const updPdfConflictA = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/dates`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          pageDateUpdates: { '1': { kind: 'day', date: '2026-06-20', source: 'manual' } },
        },
      });
      expect(updPdfConflictA.statusCode).toBe(200);

      const syncConflict = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(syncConflict.statusCode).toBe(200);
      const conflictStatus = syncConflict.json<TriggerVaultSyncResponse>().syncStatus;
      expect(conflictStatus.state).toBe('conflict');
      expect(conflictStatus.paused).toBe(true);
    });

    it('git-sync: pauses on concurrent recognized-text index block conflict and non-paper background change without losing data', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());
      const { bareRemote, peerB } = setupBareGitRepo();

      const cloneRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: {
          mode: 'clone',
          remoteUrl: bareRemote,
          parentDir: t.workspaceRoot,
          folderName: 'clone-recog-pause',
          name: 'Recog Pause Vault',
        },
      });
      expect(cloneRes.statusCode).toBe(201);
      const vault = cloneRes.json<NoteVaultInfo>();
      configureGitIdentity(vault.path, 'Clone A', 'clonea@example.com');

      const createRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks`,
        headers: authHeaders(t.cookie),
        payload: {
          kind: 'planner',
          name: '2027 Sync Plan',
          startYear: 2027,
          weekStart: 'sunday',
          template: 'pro-daily',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const nb = createRes.json<InkNotebookCreateResponse>().notebook;

      const sync1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(sync1.statusCode).toBe(200);
      git(peerB, ['pull', '--rebase']);

      // Peer B adds recognized handwriting line for 2027-01-02 into `.ink.md`
      const peerMdPath = path.join(peerB, nb.path);
      const peerWithRec = syncInkNotebookDateSectionsInMarkdown(fs.readFileSync(peerMdPath, 'utf8'), [
        {
          page: 1,
          pageKey: '2027-01-02',
          pageDate: { kind: 'day', date: '2027-01-02', source: 'rule' },
          strokeCount: 1,
          stickerNames: [],
          textBoxes: [],
          recognizedGroups: [{ groupId: 'g_peer222222', text: 'Dentist appointment', contextLabel: '14:00' }],
        },
      ]);
      fs.writeFileSync(peerMdPath, peerWithRec);
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B writes recognized text for Jan 2']);
      git(peerB, ['push', 'origin', 'main']);

      // Clone A concurrently adds recognized handwriting line for 2027-01-01 into `.ink.md`
      const cloneMdPath = path.join(vault.path, nb.path);
      const cloneWithRec = syncInkNotebookDateSectionsInMarkdown(fs.readFileSync(cloneMdPath, 'utf8'), [
        {
          page: 1,
          pageKey: '2027-01-01',
          pageDate: { kind: 'day', date: '2027-01-01', source: 'rule' },
          strokeCount: 1,
          stickerNames: [],
          textBoxes: [],
          recognizedGroups: [{ groupId: 'g_clone11111', text: 'New Year brunch', contextLabel: '11:00' }],
        },
      ]);
      fs.writeFileSync(cloneMdPath, cloneWithRec);

      // Sync MUST pause so neither device's recognized handwriting is dropped!
      const syncRecConflict = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(syncRecConflict.statusCode).toBe(200);
      const recStatus = syncRecConflict.json<TriggerVaultSyncResponse>().syncStatus;
      expect(recStatus.state).toBe('conflict');
      expect(recStatus.paused).toBe(true);

      // Resolve that conflict by keeping remote so we can also assert non-paper background change pauses in git sync
      const resolveRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync/conflicts/resolve`,
        headers: authHeaders(t.cookie),
        payload: {
          resolutions: [{ path: nb.path, choice: 'remote' }],
          resumeSync: true,
        },
      });
      expect(resolveRes.statusCode).toBe(200);
      git(peerB, ['pull', '--rebase']);

      // Peer B and Clone A both edit the planner's non-paper background on the same lines
      // (guaranteed git conflict -> mergeInkNotebookManifests MUST decline `non_paper_background_changed`!)
      const peerBgChanged = spliceInkNotebookFrontmatter(fs.readFileSync(peerMdPath, 'utf8'), {
        background: {
          kind: 'planner',
          template: 'pro-daily',
          startYear: 2027,
          weekStart: 'monday',
          defaultSize: [1536, 2048],
        },
      });
      fs.writeFileSync(peerMdPath, peerBgChanged);
      git(peerB, ['add', '-A']);
      git(peerB, ['commit', '-m', 'Peer B changes planner background']);
      git(peerB, ['push', 'origin', 'main']);

      const cloneBgChanged = spliceInkNotebookFrontmatter(fs.readFileSync(cloneMdPath, 'utf8'), {
        background: {
          kind: 'planner',
          template: 'pro-daily',
          startYear: 2027,
          weekStart: 'sunday',
          defaultSize: [1200, 900],
        },
        datesConfirmed: true,
      });
      fs.writeFileSync(cloneMdPath, cloneBgChanged);

      const syncBgConflict = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/sync`,
        headers: authHeaders(t.cookie),
      });
      expect(syncBgConflict.statusCode).toBe(200);
      const bgStatus = syncBgConflict.json<TriggerVaultSyncResponse>().syncStatus;
      expect(bgStatus.state).toBe('conflict');
      expect(bgStatus.paused).toBe(true);
    });

    it('hides and restores PDF notebook pages in view without modifying the PDF file or page ink', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());

      const vaultRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'pdf-hide-vault', name: 'PDF Hide Test Vault' },
      });
      expect(vaultRes.statusCode).toBe(201);
      const vault = vaultRes.json<NoteVaultInfo>();

      const pdfBytes = await createSamplePdfBytes([
        [612, 792],
        [612, 792],
        [612, 792],
      ]);
      const impRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=Deck&pdfName=deck.pdf`,
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(impRes.statusCode).toBe(201);
      const created = impRes.json<InkNotebookCreateResponse>();
      const nbPath = created.notebook.path;
      const pdfAbsPath = path.join(vault.path, created.pdfPath!);
      const origPdfBytes = fs.readFileSync(pdfAbsPath);

      // Write ink on page 2 before hiding it
      const saveP2 = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nbPath,
          page: 2,
          baseVersion: null,
          data: {
            ...makePageData({ page: 2, widthPt: 612, heightPt: 792 }),
            textBoxes: [makeTextBox('tb_hide_p2', 'Preserved note on hidden page 2')],
          },
        },
      });
      expect(saveP2.statusCode).toBe(200);

      // Hide page 2 and page 3
      const hide2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pdf-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, action: { op: 'hide', page: 2 } },
      });
      expect(hide2.statusCode).toBe(200);
      expect(hide2.json<ManagePdfNotebookPagesResponse>().background.hiddenPages).toEqual([2]);

      const hide3 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pdf-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, action: { op: 'hide', page: 3 } },
      });
      expect(hide3.statusCode).toBe(200);
      expect(hide3.json<ManagePdfNotebookPagesResponse>().background.hiddenPages).toEqual([2, 3]);

      // Refuses hiding the last remaining visible page (page 1)
      const hideLast = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pdf-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, action: { op: 'hide', page: 1 } },
      });
      expect(hideLast.statusCode).toBe(400);

      // Underlying PDF bytes and page 2 ink JSON remain completely untouched
      expect(Buffer.compare(fs.readFileSync(pdfAbsPath), origPdfBytes)).toBe(0);
      const readP2 = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nbPath)}&page=2`,
        headers: authHeaders(t.cookie),
      });
      expect(readP2.statusCode).toBe(200);
      expect(readP2.json<{ exists: boolean }>().exists).toBe(true);

      // Manifest frontmatter parses hiddenPages back cleanly
      const mdAfterHide = fs.readFileSync(path.join(vault.path, nbPath), 'utf8');
      const parsedAfterHide = parseInkNotebookFrontmatter(mdAfterHide, nbPath);
      expect(parsedAfterHide.ok).toBe(true);
      if (parsedAfterHide.ok && parsedAfterHide.metadata.background.kind === 'pdf') {
        expect(parsedAfterHide.metadata.background.hiddenPages).toEqual([2, 3]);
      }

      // 3-way manifest merge combines disjoint hiddenPages edits cleanly
      const baseMd = createInkNotebookMarkdown({
        title: 'Deck',
        background: { kind: 'pdf', file: 'deck.pdf', pageCount: 4, defaultSize: [612, 792], hiddenPages: [2] },
      });
      const oursMd = createInkNotebookMarkdown({
        title: 'Deck',
        background: { kind: 'pdf', file: 'deck.pdf', pageCount: 4, defaultSize: [612, 792], hiddenPages: [3] },
      });
      const theirsMd = createInkNotebookMarkdown({
        title: 'Deck',
        background: { kind: 'pdf', file: 'deck.pdf', pageCount: 4, defaultSize: [612, 792], hiddenPages: [2, 4] },
      });
      const merged = mergeInkNotebookManifests({ baseRaw: baseMd, oursRaw: oursMd, theirsRaw: theirsMd });
      expect(merged.ok).toBe(true);
      if (merged.ok) {
        const mergedFm = parseInkNotebookFrontmatter(merged.serialized, nbPath);
        expect(mergedFm.ok).toBe(true);
        if (mergedFm.ok && mergedFm.metadata.background.kind === 'pdf') {
          expect(mergedFm.metadata.background.hiddenPages).toEqual([3, 4]);
        }
      }

      // Restore single page (2), then restore_all
      const restore2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pdf-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, action: { op: 'restore', page: 2 } },
      });
      expect(restore2.statusCode).toBe(200);
      expect(restore2.json<ManagePdfNotebookPagesResponse>().background.hiddenPages).toEqual([3]);

      const restoreAll = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/manage-pdf-pages`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, action: { op: 'restore_all' } },
      });
      expect(restoreAll.statusCode).toBe(200);
      expect(restoreAll.json<ManagePdfNotebookPagesResponse>().background.hiddenPages).toBeUndefined();

      // Flag & unflag pages via /notebooks/flag-page and verify 3-way merge of flaggedPages
      const flag1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/flag-page`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, pageKey: '1', flagged: true },
      });
      expect(flag1.statusCode).toBe(200);
      expect(flag1.json<ToggleNotebookFlagResponse>().flaggedPages).toEqual(['1']);

      const flag3 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/flag-page`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, pageKey: '3', flagged: true },
      });
      expect(flag3.statusCode).toBe(200);
      expect(flag3.json<ToggleNotebookFlagResponse>().flaggedPages).toEqual(['1', '3']);

      const unflag1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/flag-page`,
        headers: authHeaders(t.cookie),
        payload: { path: nbPath, pageKey: '1', flagged: false },
      });
      expect(unflag1.statusCode).toBe(200);
      expect(unflag1.json<ToggleNotebookFlagResponse>().flaggedPages).toEqual(['3']);

      const fmFlagged = parseInkNotebookFrontmatter(fs.readFileSync(path.join(vault.path, nbPath), 'utf8'), nbPath);
      expect(fmFlagged.ok).toBe(true);
      if (fmFlagged.ok) {
        expect(fmFlagged.metadata.flaggedPages).toEqual(['3']);
      }

      const fBase = spliceInkNotebookFrontmatter(baseMd, { flaggedPages: ['1'] });
      const fOurs = spliceInkNotebookFrontmatter(baseMd, { flaggedPages: ['2'] });
      const fTheirs = spliceInkNotebookFrontmatter(baseMd, { flaggedPages: ['1', '3'] });
      const fMerged = mergeInkNotebookManifests({ baseRaw: fBase, oursRaw: fOurs, theirsRaw: fTheirs });
      expect(fMerged.ok).toBe(true);
      if (fMerged.ok) {
        expect(fMerged.metadata.flaggedPages).toEqual(['2', '3']);
      }
    });
  });
});
