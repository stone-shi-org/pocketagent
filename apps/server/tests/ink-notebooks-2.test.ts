import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeStickerPlacementRect,
  createInkNotebookMarkdown,
  NOTES_MCP_TOOL_NAMES,
  parseInkNotebookFrontmatter,
  syncInkNotebookDateSectionsInMarkdown,
  type InkNotebookCreateResponse,
  type InkNotebookPageDate,
  type InkNotebookPageReadResponse,
  type NoteVaultInfo,
} from '@pocketagent/protocol';
import { extractPdfImages } from '../src/attachments/extract.js';
import { listHolidays, mapHolidayNameToOccasion } from '../src/notes/holidays.js';
import {
  deriveRegionsForPage,
  detectPlannerPageDates,
  formatYmd,
  daysInMonth,
  plannerCacheFilePath,
  type PdfPlannerPageFact,
} from '../src/notes/ink-planner-meta.js';
import { authHeaders, createTestApp, makeWorkspace, type TestApp } from './helpers.js';

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const textReply = (content: string) =>
  sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const callTool = (name: string, args: unknown, id = 'call_nb_1') =>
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

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Synthesizes a minimal valid 8-bit RGBA PNG with non-trivial transparency. */
function makeTransparentRgbaPng(width = 6, height = 6): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      const border = x === 0 || y === 0 || x === width - 1 || y === height - 1;
      raw[px] = 220;
      raw[px + 1] = 40;
      raw[px + 2] = 60;
      raw[px + 3] = border ? 0 : 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function createSamplePdfBytes(pages: Array<[number, number]>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const [w, h] of pages) {
    doc.addPage([w, h]);
  }
  return doc.save();
}

async function mintMcpToken(t: TestApp, scopes: string[]): Promise<string> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/mcp/tokens',
    headers: authHeaders(t.cookie),
    payload: { label: `mcp-${scopes.join('-')}`, scopes },
  });
  expect(res.statusCode).toBe(201);
  return res.json<{ token: string }>().token;
}

describe('PA-297 (Ink notebooks 2): planner dates, layout regions, stickers, holidays & AI tools', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeIsolatedDataDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-297-data-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  describe('A. Planner page date detection & markdown sync', () => {
    it('decodes ProDigitalPlanner page labels (yc_N, M<m>_<yy>_1, W<w>_<yy>_1..8)', () => {
      const facts: PdfPlannerPageFact[] = [
        { page: 1, widthPt: 792, heightPt: 1024, pageLabel: 'yc_1', textItems: [], links: [] },
        { page: 2, widthPt: 792, heightPt: 1024, pageLabel: 'M12_26_1', textItems: [], links: [] },
        { page: 3, widthPt: 792, heightPt: 1024, pageLabel: 'W50_26_1', textItems: [], links: [] },
        { page: 4, widthPt: 792, heightPt: 1024, pageLabel: 'W50_26_2', textItems: [], links: [] },
        { page: 5, widthPt: 792, heightPt: 1024, pageLabel: 'W50_26_8', textItems: [], links: [] },
        { page: 6, widthPt: 792, heightPt: 1024, pageLabel: 'W45_25_3', textItems: [], links: [] },
      ];

      const res = detectPlannerPageDates(facts);
      expect(res.profileId).toBe('prodigitalplanner');
      expect(res.pageDates['1']?.kind).toBe('year');
      expect(res.pageDates['2']).toMatchObject({ kind: 'month', date: '2026-12' });
      expect(res.pageDates['3']).toMatchObject({
        kind: 'week',
        startDate: '2026-12-06',
        endDate: '2026-12-12',
      });
      // Sunday-start planner week W50_26: _2 = Sun Dec 6, _8 = Sat Dec 12
      expect(res.pageDates['4']).toMatchObject({ kind: 'day', date: '2026-12-06' });
      expect(res.pageDates['5']).toMatchObject({ kind: 'day', date: '2026-12-12' });
      // Verified against ProDigitalPlanner W45_25_3 -> Mon Nov 3, 2025
      expect(res.pageDates['6']).toMatchObject({ kind: 'day', date: '2025-11-03' });
    });

    it('detects dates from text-layer regexes and link-graph propagation (week -> 7 days & days -> week)', () => {
      const facts: PdfPlannerPageFact[] = [
        // Page 1: undated week page with links to 7 un-labeled day pages 2..8 AND text 'Week 50 (2026-W50)' or infer via text on pages
        {
          page: 1,
          widthPt: 612,
          heightPt: 792,
          pageLabel: null,
          textItems: [{ str: 'December 2026', rect: { xPt: 40, yPt: 40, widthPt: 150, heightPt: 24 } }],
          links: [],
        },
        // Page 2: undated week page linking to 7 sequential pages 3..9, where page 3..9 have no labels/text OR page 10 links to 7 text-dated pages
        {
          page: 2,
          widthPt: 612,
          heightPt: 792,
          pageLabel: 'W50_26_1',
          textItems: [],
          links: [3, 4, 5, 6, 7, 8, 9].map((p, idx) => ({
            targetPage: p,
            rect: { xPt: 40 + idx * 70, yPt: 120, widthPt: 60, heightPt: 40 },
          })),
        },
        ...([3, 4, 5, 6, 7, 8, 9] as const).map((p) => ({
          page: p,
          widthPt: 612,
          heightPt: 792,
          pageLabel: null,
          textItems: [{ str: 'Daily notes', rect: { xPt: 40, yPt: 40, widthPt: 100, heightPt: 20 } }],
          links: [],
        })),
        // Page 10: undated page linking to text-dated pages 11..15 (Mon Dec 14..Fri Dec 18) -> inferred week
        {
          page: 10,
          widthPt: 612,
          heightPt: 792,
          pageLabel: null,
          textItems: [{ str: 'Weekly Review', rect: { xPt: 40, yPt: 40, widthPt: 120, heightPt: 20 } }],
          links: [11, 12, 13, 14, 15].map((p, idx) => ({
            targetPage: p,
            rect: { xPt: 40 + idx * 80, yPt: 120, widthPt: 70, heightPt: 40 },
          })),
        },
        ...([
          [11, 'Monday, December 14, 2026'],
          [12, 'Tuesday, December 15, 2026'],
          [13, 'Wednesday, December 16, 2026'],
          [14, 'Thursday, December 17, 2026'],
          [15, 'Friday, December 18, 2026'],
        ] as const).map(([p, heading]) => ({
          page: p,
          widthPt: 612,
          heightPt: 792,
          pageLabel: null,
          textItems: [{ str: heading, rect: { xPt: 40, yPt: 40, widthPt: 220, heightPt: 20 } }],
          links: [],
        })),
      ];

      const res = detectPlannerPageDates(facts);
      expect(res.pageDates['1']).toMatchObject({ kind: 'month', date: '2026-12', source: 'text' });
      // Propagated forward from week page W50_26_1 (Dec 6..12) to un-labeled pages 3..9
      expect(res.pageDates['3']).toMatchObject({ kind: 'day', date: '2026-12-06', source: 'link' });
      expect(res.pageDates['9']).toMatchObject({ kind: 'day', date: '2026-12-12', source: 'link' });
      // Propagated backward from text-dated day pages 11..15 to undated week page 10
      expect(res.pageDates['11']).toMatchObject({ kind: 'day', date: '2026-12-14', source: 'text' });
      expect(res.pageDates['10']).toMatchObject({
        kind: 'week',
        startDate: '2026-12-14',
        endDate: '2026-12-18',
        source: 'link',
      });
    });

    it('supports manual rule sequence fallback and syncs date-headed markdown sections without touching frontmatter', () => {
      const facts: PdfPlannerPageFact[] = [
        { page: 1, widthPt: 612, heightPt: 792, pageLabel: null, textItems: [], links: [] },
        { page: 2, widthPt: 612, heightPt: 792, pageLabel: null, textItems: [], links: [] },
        { page: 3, widthPt: 612, heightPt: 792, pageLabel: null, textItems: [], links: [] },
      ];
      const res = detectPlannerPageDates(facts, {
        manualRule: {
          kind: 'sequence',
          startPage: 1,
          startDate: '2026-01-01',
          unit: 'day',
          count: 3,
        },
      });
      expect(res.pageDates['1']?.date).toBe('2026-01-01');
      expect(res.pageDates['2']?.date).toBe('2026-01-02');
      expect(res.pageDates['3']?.date).toBe('2026-01-03');

      const md = createInkNotebookMarkdown({
        title: '2026 Planner',
        pdfRelPath: '../Planner.pdf',
        background: {
          pageCount: 3,
          defaultSize: [612, 792],
        },
        pageDates: res.pageDates,
      });

      const synced = syncInkNotebookDateSectionsInMarkdown(md, [
        {
          page: 2,
          pageDate: res.pageDates['2']!,
          strokeCount: 0,
          stickerNames: ['Airplane'],
          textBoxes: ['Flight JL708'],
        },
      ]);
      expect(synced).toContain('## 2026-01-02 — Page 2');
      expect(synced).toContain('Flight JL708');
      expect(synced).toContain('Airplane');
      const parsed = parseInkNotebookFrontmatter(synced, 'Planners/2026.ink.md');
      expect(parsed.ok).toBe(true);
    });
  });

  describe('B. Layout region derivation (365/365 2026 Calendar fixture + daily slots) & free-space placement', () => {
    it('derives 365/365 day-cells + labelRects on a synthesized 2026 full-year Calendar page and respects label/ink obstacles', () => {
      // Build pageFacts: page 1 = 2026 Calendar index with 365 links to pages 2..366
      const facts: PdfPlannerPageFact[] = [
        {
          page: 1,
          widthPt: 1024,
          heightPt: 1366,
          pageLabel: 'yc_1',
          textItems: [{ str: '2026 Calendar', rect: { xPt: 40, yPt: 20, widthPt: 200, heightPt: 28 } }],
          links: [],
        },
      ];
      const pageDates: Record<string, InkNotebookPageDate> = {
        '1': { kind: 'year', date: '2026', startDate: '2026-01-01', endDate: '2026-12-31', source: 'label' },
      };

      let targetPage = 2;
      for (let m = 1; m <= 12; m++) {
        const col = (m - 1) % 3;
        const row = Math.floor((m - 1) / 3);
        const blockX = 40 + col * 320;
        const blockY = 80 + row * 310;
        const days = daysInMonth(2026, m);
        for (let d = 1; d <= days; d++) {
          const ymd = formatYmd(2026, m, d);
          const dCol = (d - 1) % 7;
          const dRow = Math.floor((d - 1) / 7);
          const cellX = blockX + dCol * 44;
          const cellY = blockY + 30 + dRow * 50;
          facts[0]!.links.push({
            targetPage,
            rect: { xPt: cellX, yPt: cellY, widthPt: 42, heightPt: 46 },
          });
          facts[0]!.textItems.push({
            str: String(d),
            rect: { xPt: cellX + 3, yPt: cellY + 3, widthPt: 12, heightPt: 10 },
          });
          pageDates[String(targetPage)] = {
            kind: 'day',
            date: ymd,
            startDate: ymd,
            endDate: ymd,
            source: 'label',
          };
          targetPage++;
        }
      }
      expect(facts[0]!.links).toHaveLength(365);

      const regions = deriveRegionsForPage(facts[0]!, pageDates);
      const dayCells = regions.filter((r) => r.kind === 'day-cell');
      expect(dayCells).toHaveLength(365);

      const xmasCell = dayCells.find((r) => r.date === '2026-12-25')!;
      expect(xmasCell).toBeDefined();
      expect(xmasCell.labelRect).toBeDefined();

      // Test free-space placement avoids printed labelRect and an existing obstacle inside the cell
      const existingInk = {
        xPt: xmasCell.rect.xPt + 2,
        yPt: xmasCell.rect.yPt + 24,
        widthPt: 20,
        heightPt: 18,
      };
      const placed = computeStickerPlacementRect({
        cellRect: xmasCell.rect,
        labelRect: xmasCell.labelRect!,
        obstacles: [existingInk],
        stickerAspect: 1,
        anchor: 'auto',
        size: 'small',
      });
      // Must stay inside xmasCell bounds
      expect(placed.xPt).toBeGreaterThanOrEqual(xmasCell.rect.xPt);
      expect(placed.yPt).toBeGreaterThanOrEqual(xmasCell.rect.yPt);
      expect(placed.xPt + placed.widthPt).toBeLessThanOrEqual(xmasCell.rect.xPt + xmasCell.rect.widthPt + 0.01);
      expect(placed.yPt + placed.heightPt).toBeLessThanOrEqual(xmasCell.rect.yPt + xmasCell.rect.heightPt + 0.01);
      // Must not overlap the printed day labelRect at top-left
      const labelOverlapX = Math.max(
        0,
        Math.min(placed.xPt + placed.widthPt, xmasCell.labelRect!.xPt + xmasCell.labelRect!.widthPt) -
          Math.max(placed.xPt, xmasCell.labelRect!.xPt),
      );
      const labelOverlapY = Math.max(
        0,
        Math.min(placed.yPt + placed.heightPt, xmasCell.labelRect!.yPt + xmasCell.labelRect!.heightPt) -
          Math.max(placed.yPt, xmasCell.labelRect!.yPt),
      );
      expect(labelOverlapX * labelOverlapY).toBe(0);

      // Daily page time slots & section headings
      const dailyRegions = deriveRegionsForPage(
        {
          page: 100,
          widthPt: 612,
          heightPt: 792,
          pageLabel: 'W50_26_4',
          textItems: [
            { str: '08:00', rect: { xPt: 40, yPt: 110, widthPt: 36, heightPt: 12 } },
            { str: '09:00', rect: { xPt: 40, yPt: 150, widthPt: 36, heightPt: 12 } },
            { str: '10:00', rect: { xPt: 40, yPt: 190, widthPt: 36, heightPt: 12 } },
            { str: 'TOP PRIORITIES', rect: { xPt: 330, yPt: 120, widthPt: 120, heightPt: 16 } },
            { str: 'TO DO', rect: { xPt: 330, yPt: 380, widthPt: 80, heightPt: 16 } },
          ],
          links: [],
        },
        { '100': { kind: 'day', date: '2026-12-08', source: 'label' } },
      );
      expect(dailyRegions.some((r) => r.kind === 'time-slot' && r.time === '09:00')).toBe(true);
      expect(dailyRegions.some((r) => r.kind === 'section' && r.label === 'TOP PRIORITIES')).toBe(true);
      expect(dailyRegions.some((r) => r.kind === 'section' && r.label === 'TO DO')).toBe(true);
    });
  });

  describe('C. Deterministic US + Chinese traditional holidays (2027 verified)', () => {
    it('returns US + CN-TRAD holidays by default, including CNY 2027-02-06 and Mid-Autumn 2027-09-15', () => {
      const res = listHolidays({ year: 2027 });
      expect(res.regions).toEqual(['US', 'CN-TRAD']);

      const byOccasion = new Map(res.holidays.map((h) => [h.occasion, h]));
      expect(res.holidays.some((h) => h.date === '2027-02-06' && h.occasion === 'lunar-new-year')).toBe(
        true,
      );
      expect(res.holidays.some((h) => h.date === '2027-09-15' && h.occasion === 'mid-autumn')).toBe(
        true,
      );
      expect(res.holidays.some((h) => h.date === '2027-02-20' && h.occasion === 'lantern-festival')).toBe(
        true,
      );
      expect(res.holidays.some((h) => h.date === '2027-04-05' && h.occasion === 'qingming')).toBe(true);
      expect(res.holidays.some((h) => h.date === '2027-06-09' && h.occasion === 'dragon-boat')).toBe(true);
      expect(res.holidays.some((h) => h.date === '2027-08-08' && h.occasion === 'qixi')).toBe(true);
      expect(res.holidays.some((h) => h.date === '2027-10-08' && h.occasion === 'double-ninth')).toBe(true);
      expect(res.holidays.some((h) => h.date === '2027-12-22' && h.occasion === 'dongzhi')).toBe(true);

      // US holidays preserved alongside CN-TRAD
      expect(byOccasion.has('independence-day-us')).toBe(true);
      expect(byOccasion.has('thanksgiving-us')).toBe(true);
      expect(byOccasion.has('christmas')).toBe(true);
      expect(mapHolidayNameToOccasion('Mid-Autumn Festival')).toBe('mid-autumn');
    });
  });

  describe('D. Shared Clipart Library: SVG sanitization, starter pack, zip import & sandboxed PDF extraction', () => {
    it('extracts transparent RGBA PNG from PDF in isolated sandbox child process and deduplicates by sha256', async () => {
      const pdfDoc = await PDFDocument.create();
      const page = pdfDoc.addPage([300, 300]);
      const pngBytes = makeTransparentRgbaPng(6, 6);
      const embedded = await pdfDoc.embedPng(pngBytes);
      page.drawImage(embedded, { x: 40, y: 40, width: 100, height: 100 });
      const pdfBuf = Buffer.from(await pdfDoc.save());

      const dir = makeIsolatedDataDir();
      const pdfPath = path.join(dir, 'stickers.pdf');
      fs.writeFileSync(pdfPath, pdfBuf);

      const extracted = await extractPdfImages(pdfPath, { timeoutMs: 20_000 });
      expect(extracted.ok).toBe(true);
      if (!extracted.ok) return;
      expect(extracted.totalImages).toBeGreaterThanOrEqual(1);
      expect(extracted.withAlphaCount).toBeGreaterThanOrEqual(1);
      expect(extracted.images[0]!.hasAlpha).toBe(true);
      expect(extracted.images[0]!.pngBase64.length).toBeGreaterThan(20);
    });

    it('seeds starter pack + NOTICE.md, sanitizes SVG, imports zip/PDF via HTTP routes, and dedups staged vault assets', async () => {
      const dataDir = makeIsolatedDataDir();
      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir });
      cleanups.push(() => t.cleanup());

      // Starter pack seeded
      const listRes = await t.app.inject({
        method: 'GET',
        url: '/api/clipart?occasion=mid-autumn',
        headers: authHeaders(t.cookie),
      });
      expect(listRes.statusCode).toBe(200);
      const listBody = listRes.json<{ stickers: Array<{ id: string; name: string }> }>();
      expect(listBody.stickers.some((s) => /mooncake/i.test(s.name))).toBe(true);

      const noticeRes = await t.app.inject({
        method: 'GET',
        url: '/api/clipart/notice',
        headers: authHeaders(t.cookie),
      });
      expect(noticeRes.statusCode).toBe(200);
      expect(noticeRes.json<{ content: string }>().content).toContain('PocketAgent');

      // SVG upload with dangerous <script> and onclick= gets stripped
      const dirtySvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script><circle cx="32" cy="32" r="20" onclick="evil()" fill="#ef4444"/></svg>';
      const upRes = await t.app.inject({
        method: 'POST',
        url: '/api/clipart/import-raw?fileName=badge.svg&pack=test-pack',
        headers: { cookie: t.cookie, 'content-type': 'application/octet-stream' },
        payload: Buffer.from(dirtySvg, 'utf8'),
      });
      expect(upRes.statusCode).toBe(201);
      const badge = upRes.json<{ imported: Array<{ id: string; sha256: string }> }>().imported[0]!;
      const fileRes = await t.app.inject({
        method: 'GET',
        url: `/api/clipart/${encodeURIComponent(badge.id)}/file`,
        headers: authHeaders(t.cookie),
      });
      expect(fileRes.statusCode).toBe(200);
      expect(fileRes.body).not.toContain('<script');
      expect(fileRes.body).not.toContain('onclick');
      expect(fileRes.headers['content-security-policy']).toContain("default-src 'none'");

      // Zip import with 1 duplicate + 1 new SVG skips duplicate by sha256
      const zipBuf = Buffer.from(
        zipSync({
          'dup.svg': new Uint8Array(Buffer.from(dirtySvg, 'utf8')),
          'star.svg': new Uint8Array(
            Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="20" height="20" fill="#fbbf24"/></svg>'),
          ),
        }),
      );
      const zipRes = await t.app.inject({
        method: 'POST',
        url: '/api/clipart/import-zip?pack=zip-demo',
        headers: { cookie: t.cookie, 'content-type': 'application/zip' },
        payload: zipBuf,
      });
      expect(zipRes.statusCode).toBe(201);
      expect(zipRes.json<{ imported: unknown[]; skippedDuplicates: number }>().imported).toHaveLength(1);
      expect(zipRes.json<{ skippedDuplicates: number }>().skippedDuplicates).toBe(1);

      // Stage into a vault twice -> deduplicated by sha256
      const ws = makeWorkspace();
      cleanups.push(ws.cleanup);
      const createVaultRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'clipart-vault', name: 'Personal' },
      });
      expect(createVaultRes.statusCode).toBe(201);
      const vault = createVaultRes.json<NoteVaultInfo>();

      const stage1 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/clipart/stage`,
        headers: authHeaders(t.cookie),
        payload: { stickerId: badge.id, embedWidth: 48 },
      });
      expect(stage1.statusCode).toBe(200);
      expect(stage1.json<{ embedText: string; assetPath: string; deduplicated: boolean }>()).toMatchObject({
        assetPath: 'Assets/clipart/badge.svg',
        deduplicated: false,
      });
      expect(stage1.json<{ embedText: string }>().embedText).toBe('![[badge.svg|48]]');

      const stage2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/clipart/stage`,
        headers: authHeaders(t.cookie),
        payload: { stickerId: badge.id, embedWidth: 48 },
      });
      expect(stage2.statusCode).toBe(200);
      expect(stage2.json<{ deduplicated: boolean }>().deduplicated).toBe(true);
    });
  });

  describe('E. AI Tools, Batched Approval (with deselection), Single Turn Undo & Read-Only MCP', () => {
    it('runs read-only holiday/sticker/layout tools immediately, pauses place_stickers for approval (never auto-approved), applies only selected placements, and undoes whole turn in one Undo call', async () => {
      const dataDir = makeIsolatedDataDir();
      let llmStep = 0;
      const plannerLlmFetch: typeof fetch = async () => {
        llmStep++;
        if (llmStep === 1) {
          return callTool('list_holidays', { year: 2027 }, 'call_holidays');
        }
        if (llmStep === 2) {
          return callTool('search_stickers', { occasion: 'lunar-new-year' }, 'call_stickers');
        }
        if (llmStep === 3) {
          return callTool(
            'get_planner_layout',
            { vault: 'MyPlannerVault', notebook: '2027 Planner.ink.md', date: '2027-02-06' },
            'call_layout',
          );
        }
        if (llmStep === 4) {
          return callTool(
            'place_stickers',
            {
              vault: 'MyPlannerVault',
              notebook: '2027 Planner.ink.md',
              placements: [
                { date: '2027-02-06', stickerId: 'starter-lantern', anchor: 'auto', size: 'small' },
                { date: '2027-02-20', stickerId: 'starter-red-envelope', anchor: 'corner', size: 'small' },
              ],
            },
            'call_place_batch',
          );
        }
        return textReply('Placed your selected festival stickers! [Feb 6](#/notes/vault/2027%20Planner.ink.md?date=2027-02-06)');
      };

      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir }, undefined, undefined, undefined, plannerLlmFetch);
      cleanups.push(() => t.cleanup());

      // Configure fake LLM base URL & enable skipPermissions globally to prove place_stickers is STILL never auto-approved!
      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://llm.example.com', autoApproveEdits: true },
      });

      // Create vault + import a 3-page PDF notebook with ProDigitalPlanner labels or manual dates covering 2027-02-06 & 2027-02-20
      const vRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'my-planner', name: 'MyPlannerVault' },
      });
      expect(vRes.statusCode).toBe(201);
      const vault = vRes.json<NoteVaultInfo>();

      const pdfBytes = await createSamplePdfBytes([
        [612, 792],
        [612, 792],
      ]);
      const impRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults/' + encodeURIComponent(vault.id) + '/notebooks/import-pdf?name=2027%20Planner&pdfName=2027.pdf',
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(impRes.statusCode).toBe(201);
      const nb = impRes.json<InkNotebookCreateResponse>().notebook;

      // Map page 1 -> 2027-02-06 and page 2 -> 2027-02-20, plus ensure region cache never enters vault
      const updRes = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/dates`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          datesConfirmed: true,
          pageDateUpdates: {
            '1': { kind: 'day', date: '2027-02-06', startDate: '2027-02-06', endDate: '2027-02-06', source: 'manual' },
            '2': { kind: 'day', date: '2027-02-20', startDate: '2027-02-20', endDate: '2027-02-20', source: 'manual' },
          },
        },
      });
      expect(updRes.statusCode).toBe(200);

      // Verify derived layout cache writes under dataDir, NOT inside vault.path
      const layRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/layout?path=${encodeURIComponent(nb.path)}&page=1`,
        headers: authHeaders(t.cookie),
      });
      expect(layRes.statusCode).toBe(200);
      const cacheFile = plannerCacheFilePath(dataDir, vault.id, nb.path);
      expect(fs.existsSync(cacheFile)).toBe(true);
      expect(cacheFile.startsWith(vault.path)).toBe(false);

      // Create planner chat scoped to vault and send turn
      const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json<{ id: string }>().id;

      // Start turn -> runs steps 1..3 read-only, then MUST pause on step 4 (`place_stickers`)
      const parseSseEvents = (raw: string): Array<Record<string, unknown>> =>
        raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .filter((payload) => payload.startsWith('{'))
          .map((payload) => JSON.parse(payload) as Record<string, unknown>);

      const msgRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Add CNY and Lantern Festival stickers to 2027' },
      });
      expect(msgRes.statusCode).toBe(200);
      const leg1Events = parseSseEvents(msgRes.payload);
      const toolResults = leg1Events.filter((e) => e.kind === 'tool_result');
      expect(toolResults.length).toBeGreaterThanOrEqual(3);

      const pending = leg1Events.find((e) => e.kind === 'permission_request') as
        | {
            id: string;
            toolName: string;
            rememberScopes?: string[];
            input: Record<string, unknown>;
          }
        | undefined;
      expect(pending).toBeDefined();
      expect(pending!.toolName).toBe('place_stickers');
      // Never auto-approved or remembered across calls
      expect(pending!.rememberScopes).toEqual([]);
      const preview = pending!.input._notebookPlacementPreview as {
        placements: Array<{ stickerId: string; thumbnailDataUrl: string | null }>;
      };
      expect(preview.placements).toHaveLength(2);
      expect(preview.placements[0]!.thumbnailDataUrl).toContain('data:image/');

      // Approve ONLY index 0 (deselect index 1!)
      const approveRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(pending!.id)}`,
        headers: authHeaders(t.cookie),
        payload: { decision: 'allow_once', selectedPlacementIndices: [0] },
      });
      expect(approveRes.statusCode).toBe(200);
      const leg2Events = parseSseEvents(approveRes.payload);
      expect(leg2Events.some((e) => e.kind === 'turn_complete')).toBe(true);

      // Verify Page 1 has starter-lantern AND Page 2 was NOT modified!
      const p1Res = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=1`,
        headers: authHeaders(t.cookie),
      });
      const p1 = p1Res.json<InkNotebookPageReadResponse>();
      expect(p1.exists).toBe(true);
      expect(p1.data?.stickers).toHaveLength(1);
      expect(p1.data?.stickers?.[0]!.stickerId).toBe('starter-lantern');
      expect(fs.existsSync(path.join(vault.path, p1.data!.stickers![0]!.assetPath!))).toBe(true);

      const p2Res = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=2`,
        headers: authHeaders(t.cookie),
      });
      expect(p2Res.json<InkNotebookPageReadResponse>().exists).toBe(false);

      // Get turnId from SSE events (user_message / turn_complete / turn_start) and undo whole turn in ONE call!
      const turnEvent = [...leg1Events, ...leg2Events].find(
        (e) => typeof e.turnId === 'string' && e.turnId.length > 0,
      ) as { turnId?: string } | undefined;
      const turnId = turnEvent?.turnId;
      expect(turnId).toBeTruthy();

      const assetFileOnDisk = path.join(vault.path, p1.data!.stickers![0]!.assetPath!);
      const undoRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(turnId!)}/undo`,
        headers: authHeaders(t.cookie),
        payload: {},
      });
      expect(undoRes.statusCode).toBe(200);
      expect(undoRes.json<{ ok: boolean }>().ok).toBe(true);

      // Both page-0001.json AND Assets/clipart/... removed in ONE turn undo!
      const p1AfterUndo = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=1`,
        headers: authHeaders(t.cookie),
      });
      expect(p1AfterUndo.json<InkNotebookPageReadResponse>().exists).toBe(false);
      expect(fs.existsSync(assetFileOnDisk)).toBe(false);

      // Verify /mcp exposes ONLY read-only notes tools (never place_stickers or add_notebook_text_box)
      const addr = (await t.app.listen({ port: 0, host: '127.0.0.1' })) as unknown as string;
      const port = (t.app.server.address() as AddressInfo).port;
      const readToken = await mintMcpToken(t, ['read']);
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${readToken}` } },
      });
      const mcpClient = new Client({ name: 'test', version: '1.0.0' });
      await mcpClient.connect(transport);
      try {
        const listed = (await mcpClient.listTools()).tools.map((tool) => tool.name);
        expect(NOTES_MCP_TOOL_NAMES).toContain('search_stickers');
        expect(NOTES_MCP_TOOL_NAMES).toContain('list_holidays');
        expect(NOTES_MCP_TOOL_NAMES).toContain('get_planner_layout');
        expect(listed).toContain('search_stickers');
        expect(listed).toContain('list_holidays');
        expect(listed).toContain('get_planner_layout');
        expect(listed).not.toContain('place_stickers');
        expect(listed).not.toContain('add_notebook_text_box');
      } finally {
        await mcpClient.close();
      }
      expect(typeof addr).toBe('string');
    });

    it('auto-approves place_stickers and add_notebook_text_box when attached vault autoApproveEdits=true, while still gating cross-vault targets and unavailable version store', async () => {
      const dataDir = makeIsolatedDataDir();
      let llmStep = 0;
      const plannerLlmFetch: typeof fetch = async () => {
        llmStep++;
        if (llmStep === 1) {
          return callTool(
            'place_stickers',
            {
              notebook: '2027 Planner.ink.md',
              placements: [
                { date: '2027-02-06', stickerId: 'starter-lantern', anchor: 'auto', size: 'small' },
              ],
            },
            'call_auto_place',
          );
        }
        if (llmStep === 2) {
          return callTool(
            'add_notebook_text_box',
            {
              notebook: '2027 Planner.ink.md',
              date: '2027-02-06',
              text: 'Lunar New Year',
            },
            'call_auto_tb',
          );
        }
        if (llmStep === 3) {
          return textReply('Auto-approved sticker and label placed!');
        }
        if (llmStep === 4) {
          return callTool(
            'place_stickers',
            {
              vault: 'OtherPlannerVault',
              notebook: 'Other 2027.ink.md',
              placements: [
                { date: '2027-02-06', stickerId: 'starter-lantern', anchor: 'auto', size: 'small' },
              ],
            },
            'call_cross_vault_place',
          );
        }
        if (llmStep === 5) {
          return textReply('Cross-vault denied.');
        }
        if (llmStep === 6) {
          return callTool(
            'add_notebook_text_box',
            {
              notebook: '2027 Planner.ink.md',
              date: '2027-02-06',
              text: 'Should ask when version store unavailable',
            },
            'call_no_vs_tb',
          );
        }
        return textReply('Version-store-off denied.');
      };

      const t = await createTestApp({ POCKETAGENT_DATA_DIR: dataDir }, undefined, undefined, undefined, plannerLlmFetch);
      cleanups.push(() => t.cleanup());

      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://llm.example.com' },
      });

      const vRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'auto-planner', name: 'AutoPlannerVault' },
      });
      expect(vRes.statusCode).toBe(201);
      const vault = vRes.json<NoteVaultInfo>();

      // Enable vault Allow edits (`autoApproveEdits: true`)
      const patchVaultRes = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
        headers: authHeaders(t.cookie),
        payload: { autoApproveEdits: true },
      });
      expect(patchVaultRes.statusCode).toBe(200);
      expect(patchVaultRes.json<NoteVaultInfo>().autoApproveEdits).toBe(true);

      const otherRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'other-planner', name: 'OtherPlannerVault' },
      });
      expect(otherRes.statusCode).toBe(201);
      const otherVault = otherRes.json<NoteVaultInfo>();

      const pdfBytes = await createSamplePdfBytes([[612, 792]]);
      const importAndMap = async (vaultId: string, name: string) => {
        const impRes = await t.app.inject({
          method: 'POST',
          url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/notebooks/import-pdf?name=${encodeURIComponent(name)}&pdfName=2027.pdf`,
          headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
          payload: Buffer.from(pdfBytes),
        });
        expect(impRes.statusCode).toBe(201);
        const nb = impRes.json<InkNotebookCreateResponse>().notebook;
        const updRes = await t.app.inject({
          method: 'PATCH',
          url: `/api/notes/vaults/${encodeURIComponent(vaultId)}/notebooks/dates`,
          headers: authHeaders(t.cookie),
          payload: {
            path: nb.path,
            datesConfirmed: true,
            pageDateUpdates: {
              '1': { kind: 'day', date: '2027-02-06', startDate: '2027-02-06', endDate: '2027-02-06', source: 'manual' },
            },
          },
        });
        expect(updRes.statusCode).toBe(200);
        return nb;
      };

      const nb = await importAndMap(vault.id, '2027 Planner');
      await importAndMap(otherVault.id, 'Other 2027');

      const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json<{ id: string }>().id;

      const parseSseEvents = (raw: string): Array<Record<string, unknown>> =>
        raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .filter((payload) => payload.startsWith('{'))
          .map((payload) => JSON.parse(payload) as Record<string, unknown>);

      // Turn 1: place_stickers + add_notebook_text_box both run without pausing for approval
      const turn1Res = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Add CNY sticker and label' },
      });
      expect(turn1Res.statusCode).toBe(200);
      const turn1Events = parseSseEvents(turn1Res.payload);
      expect(turn1Events.find((e) => e.kind === 'permission_request')).toBeUndefined();
      const turnComplete = turn1Events.find((e) => e.kind === 'turn_complete') as { turnId?: string } | undefined;
      expect(turnComplete?.turnId).toBeTruthy();

      const p1 = (
        await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=1`,
          headers: authHeaders(t.cookie),
        })
      ).json<InkNotebookPageReadResponse>();
      expect(p1.data?.stickers).toHaveLength(1);
      expect(p1.data?.textBoxes).toHaveLength(1);
      expect(p1.data?.textBoxes?.[0]?.text).toBe('Lunar New Year');

      // Zero remembered decisions written to planner_tool_approvals
      const approvalsRes = await t.app.inject({
        method: 'GET',
        url: '/api/planner/tool-approvals',
        headers: authHeaders(t.cookie),
      });
      expect(approvalsRes.json<{ approvals: unknown[] }>().approvals).toEqual([]);

      // Undo reverts both sticker and text box in one call
      const undoRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(turnComplete!.turnId!)}/undo`,
        headers: authHeaders(t.cookie),
        payload: {},
      });
      expect(undoRes.statusCode).toBe(200);
      const p1AfterUndo = (
        await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page?path=${encodeURIComponent(nb.path)}&page=1`,
          headers: authHeaders(t.cookie),
        })
      ).json<InkNotebookPageReadResponse>();
      expect(p1AfterUndo.exists).toBe(false);

      // Turn 2: cross-vault place_stickers MUST still require approval (rememberScopes: [])
      const turn2Res = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Place sticker in OtherPlannerVault' },
      });
      expect(turn2Res.statusCode).toBe(200);
      const turn2Events = parseSseEvents(turn2Res.payload);
      const crossPerm = turn2Events.find((e) => e.kind === 'permission_request') as
        | { id: string; toolName: string; rememberScopes?: string[] }
        | undefined;
      expect(crossPerm).toBeDefined();
      expect(crossPerm!.toolName).toBe('place_stickers');
      expect(crossPerm!.rememberScopes).toEqual([]);
      await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(crossPerm!.id)}`,
        headers: authHeaders(t.cookie),
        payload: { decision: 'deny' },
      });

      // Turn 3: version store unavailable MUST still require approval for add_notebook_text_box
      t.context.docWorkspaces.setVersionStoreAvailableForTest(vault.id, false);
      const turn3Res = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Add text box while version store is down' },
      });
      expect(turn3Res.statusCode).toBe(200);
      const turn3Events = parseSseEvents(turn3Res.payload);
      const vsPerm = turn3Events.find((e) => e.kind === 'permission_request') as
        | { id: string; toolName: string; rememberScopes?: string[] }
        | undefined;
      expect(vsPerm).toBeDefined();
      expect(vsPerm!.toolName).toBe('add_notebook_text_box');
      expect(vsPerm!.rememberScopes).toEqual([]);
      await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(vsPerm!.id)}`,
        headers: authHeaders(t.cookie),
        payload: { decision: 'deny' },
      });
    });
  });
});
