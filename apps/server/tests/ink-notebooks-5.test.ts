import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  generatePaperPageSpec,
  generatePlannerPageSpec,
  INK_PAGE_SCHEMA_VERSION,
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
  type InkNotebookCreateResponse,
  type InkNotebookPageData,
  type InkNotebookPageReadResponse,
  type InkNotebookPageRecognitionResponse,
  type InkNotebookPagesListResponse,
  type InkNotebookPaperBackground,
  type InkNotebookPlannerBackground,
  type InkNotebookRectPt,
  type InkNotebookStroke,
  type ManagePaperNotebookPagesResponse,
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
});
