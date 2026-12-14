import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INK_PAGE_SCHEMA_VERSION,
  NOTES_MCP_TOOL_NAMES,
  clusterInkStrokes,
  formatInkDisplayDate,
  joinInkGroupsWithLayoutRegions,
  parseInkRecognitionLlmResponse,
  stripInkGroupMarkers,
  type ConvertInkToTextResponse,
  type InkNotebookCreateResponse,
  type InkNotebookLayoutRegion,
  type InkNotebookPageData,
  type InkNotebookPageRecognitionResponse,
  type InkNotebookStroke,
  type InkRecognitionStatusResponse,
  type NoteSearchHit,
  type NoteVaultInfo,
  type NotesSearchResponse,
} from '@pocketagent/protocol';
import { rasterizeInkGroupCropPng, renderInkNotebookPagePng } from '../src/notes/ink-rasterizer.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const textReply = (content: string) =>
  sse([{ choices: [{ delta: { content }, finish_reason: 'stop' }] }]);

const callTool = (name: string, args: unknown, id = 'call_ink_1') =>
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

function makeStroke(opts: {
  id: string;
  tool?: 'pen' | 'highlighter';
  color?: string;
  widthPt?: number;
  points: Array<[number, number]>;
  createdAt?: string;
}): InkNotebookStroke {
  const ts = opts.createdAt ?? '2026-04-01T10:00:00.000Z';
  return {
    id: opts.id,
    tool: opts.tool ?? 'pen',
    color: opts.color ?? (opts.tool === 'highlighter' ? '#fde047' : '#111827'),
    opacity: opts.tool === 'highlighter' ? 0.35 : 1,
    widthPt: opts.widthPt ?? (opts.tool === 'highlighter' ? 14 : 2.2),
    points: opts.points.map(([x, y], idx) => [x, y, 0.55, 0, 0, idx * 12]),
    createdAt: ts,
    updatedAt: ts,
  };
}

/** Build a 2-page PDF planner: Page 1 index, Page 2 dated `2026-04-01` with 10:00/11:00/12:00 rows + TO DO section. */
async function buildDayPlannerPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const reg = await doc.embedFont(StandardFonts.Helvetica);

  const p1 = doc.addPage([792, 1024]);
  p1.drawText('2026 Planner Index', { x: 60, y: 950, size: 22, font: bold, color: rgb(0.1, 0.15, 0.25) });

  const p2 = doc.addPage([792, 1024]);
  // PDF coords are bottom-left origin; top-down yPt = 1024 - pdfY.
  p2.drawText('2026-04-01', { x: 60, y: 960, size: 20, font: bold, color: rgb(0.1, 0.15, 0.25) });
  // Time slots along left column:
  // 10:00 at yPt ~ 200 (pdfY = 824)
  // 11:00 at yPt ~ 260 (pdfY = 764)
  // 12:00 at yPt ~ 320 (pdfY = 704)
  // 13:00 at yPt ~ 380 (pdfY = 644)
  for (const [idx, hr] of ['10:00', '11:00', '12:00', '13:00'].entries()) {
    p2.drawText(hr, { x: 60, y: 824 - idx * 60, size: 12, font: reg, color: rgb(0.25, 0.3, 0.4) });
  }
  // TO DO section header on the right half: yPt ~ 200 (pdfY = 824)
  p2.drawText('TO DO', { x: 430, y: 824, size: 14, font: bold, color: rgb(0.1, 0.15, 0.25) });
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

describe('PA-298 (Ink notebooks 3): handwriting recognition, page context, search highlights, convert-to-text & agent read access', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeIsolatedDataDir(): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pa-298-data-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  describe('A. Stroke grouping (position + time clustering, highlighter exclusion, stable hashes)', () => {
    it('clusters adjacent letters and i-dots into one word, separates distinct words and lines, and excludes highlighters', () => {
      const promoStrokes: InkNotebookStroke[] = [
        // Word 1: "Promo" at (140..215, 316..336) written within 2 seconds
        makeStroke({
          id: 's_p1',
          points: [
            [140, 316],
            [140, 336],
            [152, 322],
          ],
          createdAt: '2026-04-01T10:00:00.000Z',
        }),
        makeStroke({
          id: 's_p2',
          points: [
            [158, 322],
            [168, 335],
            [178, 322],
          ],
          createdAt: '2026-04-01T10:00:00.800Z',
        }),
        // Small i-dot right above the word stays glued to the word
        makeStroke({
          id: 's_p_dot',
          points: [
            [164, 312],
            [166, 313],
          ],
          createdAt: '2026-04-01T10:00:01.200Z',
        }),
      ];

      // Word 2 on the same line, far enough to the right + later timestamp
      const rightWordStrokes: InkNotebookStroke[] = [
        makeStroke({
          id: 's_r1',
          points: [
            [450, 318],
            [475, 334],
            [500, 318],
          ],
          createdAt: '2026-04-01T10:05:00.000Z',
        }),
      ];

      // Word 3 on a lower line (CJK mixed with radicals closely spaced)
      const cjkStrokes: InkNotebookStroke[] = [
        makeStroke({
          id: 's_zh1',
          points: [
            [140, 410],
            [154, 410],
            [154, 426],
          ],
          createdAt: '2026-04-01T10:10:00.000Z',
        }),
        makeStroke({
          id: 's_zh2',
          points: [
            [162, 410],
            [176, 410],
            [169, 428],
          ],
          createdAt: '2026-04-01T10:10:00.700Z',
        }),
      ];

      // Highlighter stroke over the 10:00-12:00 block — MUST NOT enter `groups`
      const hlStroke = makeStroke({
        id: 's_hl_1',
        tool: 'highlighter',
        color: '#fde047',
        widthPt: 22,
        points: [
          [130, 200],
          [130, 310],
        ],
        createdAt: '2026-04-01T09:55:00.000Z',
      });

      const all = [...promoStrokes, ...rightWordStrokes, ...cjkStrokes, hlStroke];
      const res = clusterInkStrokes(all);

      expect(res.highlighters).toHaveLength(1);
      expect(res.highlighters[0]!.strokeId).toBe('s_hl_1');
      expect(res.groups).toHaveLength(3);

      // No group ever contains a highlighter stroke
      for (const g of res.groups) {
        expect(g.strokeIds).not.toContain('s_hl_1');
        expect(g.id).toMatch(/^g_[0-9a-f]{10}$/);
        expect(g.contentHash).toMatch(/^[0-9a-f]{64}$/);
      }

      // First line has Promo (word 0) and rightWord (word 1); second line has CJK (line 1)
      expect(res.groups[0]!.strokeIds).toEqual(['s_p1', 's_p2', 's_p_dot'].sort());
      expect(res.groups[0]!.lineIndex).toBe(0);
      expect(res.groups[0]!.wordIndex).toBe(0);
      expect(res.groups[1]!.strokeIds).toEqual(['s_r1']);
      expect(res.groups[1]!.lineIndex).toBe(0);
      expect(res.groups[1]!.wordIndex).toBe(1);
      expect(res.groups[2]!.strokeIds).toEqual(['s_zh1', 's_zh2']);
      expect(res.groups[2]!.lineIndex).toBe(1);

      // Deterministic regardless of input stroke order
      const reversed = clusterInkStrokes([...all].reverse());
      expect(reversed.groups.map((g) => ({ id: g.id, hash: g.contentHash }))).toEqual(
        res.groups.map((g) => ({ id: g.id, hash: g.contentHash })),
      );

      // Editing ONE word changes ONLY its contentHash; untouched words keep identical hashes
      const editedAll = all.map((s) =>
        s.id === 's_p2'
          ? { ...s, points: [...s.points, [182, 330, 0.5, 0, 0, 48] as [number, number, number, number, number, number]] }
          : s,
      );
      const afterEdit = clusterInkStrokes(editedAll);
      expect(afterEdit.groups[0]!.contentHash).not.toBe(res.groups[0]!.contentHash);
      expect(afterEdit.groups[1]!.contentHash).toBe(res.groups[1]!.contentHash);
      expect(afterEdit.groups[2]!.contentHash).toBe(res.groups[2]!.contentHash);
    });
  });

  describe('B. Page context join with PA-297 layout regions & highlighters', () => {
    it('joins ink groups to time-slot, section, day-cell regions and highlighter time blocks', () => {
      const regions: InkNotebookLayoutRegion[] = [
        {
          id: 'ts_10',
          kind: 'time-slot',
          label: '10:00',
          time: '10:00',
          rect: { xPt: 50, yPt: 190, widthPt: 340, heightPt: 60 },
        },
        {
          id: 'ts_11',
          kind: 'time-slot',
          label: '11:00',
          time: '11:00',
          rect: { xPt: 50, yPt: 250, widthPt: 340, heightPt: 60 },
        },
        {
          id: 'ts_12',
          kind: 'time-slot',
          label: '12:00',
          time: '12:00',
          rect: { xPt: 50, yPt: 310, widthPt: 340, heightPt: 60 },
        },
        {
          id: 'sec_todo',
          kind: 'section',
          label: 'TO DO',
          rect: { xPt: 420, yPt: 190, widthPt: 320, heightPt: 400 },
        },
      ];

      const strokes: InkNotebookStroke[] = [
        // Highlighter spanning 10:00 and 11:00 rows -> time block 10:00–12:00
        makeStroke({
          id: 'hl_block',
          tool: 'highlighter',
          widthPt: 20,
          points: [
            [120, 200],
            [120, 302],
          ],
        }),
        // Deep work inside highlighted block
        makeStroke({
          id: 's_deep',
          points: [
            [110, 215],
            [160, 228],
          ],
        }),
        // Promo beside 12:00
        makeStroke({
          id: 's_promo',
          points: [
            [140, 322],
            [200, 336],
          ],
        }),
        // Buy milk inside TO DO section
        makeStroke({
          id: 's_todo',
          points: [
            [450, 240],
            [540, 254],
          ],
        }),
      ];

      const clustered = clusterInkStrokes(strokes);
      const joined = joinInkGroupsWithLayoutRegions({
        groups: clustered.groups,
        highlighters: clustered.highlighters,
        regions,
        pageDate: { kind: 'day', date: '2026-04-01', source: 'text' },
      });

      expect(formatInkDisplayDate('2026-04-01')).toBe('Wed Apr 1 2026');

      const deepGroup = joined.groups.find((j) => j.group.strokeIds.includes('s_deep'))!;
      expect(deepGroup.effectiveDate).toBe('2026-04-01');
      expect(deepGroup.displayDate).toBe('Wed Apr 1 2026');
      expect(deepGroup.highlighters).toHaveLength(1);
      expect(deepGroup.highlighters[0]!.timeRange).toBe('10:00–12:00');
      expect(deepGroup.promptContext).toContain('time block 10:00–12:00');

      const promoGroup = joined.groups.find((j) => j.group.strokeIds.includes('s_promo'))!;
      expect(promoGroup.timeSlot?.time).toBe('12:00');
      expect(promoGroup.contextLabel).toBe('12:00');
      expect(promoGroup.searchContextLabel).toBe('~12:00');
      expect(promoGroup.promptContext).toContain('12:00');

      const todoGroup = joined.groups.find((j) => j.group.strokeIds.includes('s_todo'))!;
      expect(todoGroup.section?.label).toBe('TO DO');
      expect(todoGroup.contextLabel).toBe('TO DO');

      // Day-cell override on a weekly spread
      const weekRegions: InkNotebookLayoutRegion[] = [
        {
          id: 'dc_thu',
          kind: 'day-cell',
          label: 'Thu Apr 2',
          date: '2026-04-02',
          rect: { xPt: 200, yPt: 100, widthPt: 200, heightPt: 300 },
        },
      ];
      const weekCluster = clusterInkStrokes([
        makeStroke({
          id: 's_thu',
          points: [
            [230, 140],
            [290, 155],
          ],
        }),
      ]);
      const weekJoined = joinInkGroupsWithLayoutRegions({
        groups: weekCluster.groups,
        highlighters: [],
        regions: weekRegions,
        pageDate: { kind: 'week', startDate: '2026-03-29', endDate: '2026-04-04', source: 'text' },
      });
      expect(weekJoined.groups[0]!.dayCell?.date).toBe('2026-04-02');
      expect(weekJoined.groups[0]!.effectiveDate).toBe('2026-04-02');
      expect(weekJoined.groups[0]!.displayDate).toBe('Thu Apr 2 2026');
    });
  });

  describe('C. Strict JSON schema parser for EN & mixed EN+ZH recognition', () => {
    it('parses fenced or think-prefixed valid JSON with English and mixed English+Chinese text', () => {
      const raw = `<think>Reading carefully...</think>\n\`\`\`json\n${JSON.stringify({
        groups: [
          { groupId: 'g_1111111111', text: 'Promo', confidence: 0.96, language: 'en' },
          { groupId: 'g_2222222222', text: '买牛奶 Buy milk', confidence: 0.91, language: 'mixed' },
          { groupId: 'g_3333333333', text: '周会', confidence: 0.88, language: 'zh' },
        ],
      })}\n\`\`\``;
      const parsed = parseInkRecognitionLlmResponse(
        raw,
        new Set(['g_1111111111', 'g_2222222222', 'g_3333333333']),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.items).toHaveLength(3);
      expect(parsed.items[0]).toMatchObject({ groupId: 'g_1111111111', text: 'Promo', language: 'en' });
      expect(parsed.items[1]).toMatchObject({
        groupId: 'g_2222222222',
        text: '买牛奶 Buy milk',
        language: 'mixed',
      });
      expect(parsed.items[2]).toMatchObject({ groupId: 'g_3333333333', text: '周会', language: 'zh' });
    });

    it('rejects malformed JSON, out-of-range confidence, extra properties, and filters unknown groupIds', () => {
      const expected = new Set(['g_1111111111']);
      expect(parseInkRecognitionLlmResponse('not json at all', expected).ok).toBe(false);
      expect(
        parseInkRecognitionLlmResponse(
          JSON.stringify({
            groups: [{ groupId: 'g_1111111111', text: 'Promo', confidence: 1.5 }],
          }),
          expected,
        ).ok,
      ).toBe(false);
      const unknownOnly = parseInkRecognitionLlmResponse(
        JSON.stringify({
          groups: [{ groupId: 'g_unknown000', text: 'Promo', confidence: 0.9 }],
        }),
        expected,
      );
      expect(unknownOnly.ok).toBe(true);
      if (unknownOnly.ok) expect(unknownOnly.items).toHaveLength(0);
      expect(
        parseInkRecognitionLlmResponse(
          JSON.stringify({
            groups: [{ groupId: 'g_1111111111', text: 'Promo', confidence: 0.9, extra: true }],
          }),
          expected,
        ).ok,
      ).toBe(false);
    });
  });

  describe('D. Pure-Node ink rasterizer (crop & full page render)', () => {
    it('rasterizes group crops and full notebook pages as capped PNG images with drawn ink pixels', async () => {
      const pdfBytes = await buildDayPlannerPdfBytes();
      const tmpPdf = path.join(makeIsolatedDataDir(), 'planner.pdf');
      fs.writeFileSync(tmpPdf, pdfBytes);

      const pageData: InkNotebookPageData = {
        version: INK_PAGE_SCHEMA_VERSION,
        page: 2,
        widthPt: 792,
        heightPt: 1024,
        strokes: [
          makeStroke({
            id: 's_a',
            color: '#1d4ed8',
            widthPt: 4,
            points: [
              [140, 320],
              [210, 334],
            ],
          }),
        ],
        textBoxes: [
          {
            id: 'tb_1',
            text: 'Promo',
            xPt: 440,
            yPt: 240,
            widthPt: 120,
            heightPt: 28,
            fontSizePt: 14,
            color: '#111827',
            source: 'user',
            createdAt: '2026-04-01T10:00:00.000Z',
            updatedAt: '2026-04-01T10:00:00.000Z',
          },
        ],
        updatedAt: '2026-04-01T10:00:00.000Z',
      };

      const crop = rasterizeInkGroupCropPng({
        strokes: pageData.strokes,
        bbox: { xPt: 140, yPt: 320, widthPt: 70, heightPt: 14 },
      });
      expect(crop.png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
      expect(crop.width).toBeGreaterThan(20);
      expect(crop.height).toBeGreaterThan(10);

      const rendered = await renderInkNotebookPagePng({
        pdfAbsPath: tmpPdf,
        page: 2,
        widthPt: 792,
        heightPt: 1024,
        pageData,
        maxDimPx: 600,
      });
      expect(rendered.png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
      expect(Math.max(rendered.width, rendered.height)).toBeLessThanOrEqual(600);
      expect(rendered.png.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    });
  });

  describe('E. End-to-end privacy, handwriting model validation, backfill, caching, search, convert-to-text & agent tools', () => {
    it('enforces zero model calls when off, validates handwriting model, backfills on opt-in, caches incrementally, never logs ink/text, supports convert-to-text, and exposes render_ink_page in Pocket Agent & /mcp (ephemeral image)', async () => {
      const dataDir = makeIsolatedDataDir();
      const capturedLogs: string[] = [];
      const loggerStream = new Writable({
        write(chunk, _enc, cb) {
          capturedLogs.push(String(chunk));
          cb();
        },
      });

      const visionCalls: Array<{
        url: string;
        groupIds: string[];
        userText: string;
        imageCount: number;
      }> = [];
      let plannerChatStep = 0;

      const plannerLlmFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const bodyRaw = typeof init?.body === 'string' ? init.body : '';
        const parsedBody = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {};
        const messages = Array.isArray(parsedBody.messages)
          ? (parsedBody.messages as Array<{ role?: string; content?: unknown }>)
          : [];

        // Distinguish handwriting recognition requests (sent to our vision provider URL)
        // from Pocket Agent chat turns (sent to our chat provider URL).
        if (url.includes('vision-handwriting.example.test')) {
          const userMsg = messages.find((m) => m.role === 'user');
          const parts = Array.isArray(userMsg?.content)
            ? (userMsg.content as Array<{ type?: string; text?: string; image_url?: { url?: string } }>)
            : [];
          const userText = parts
            .filter((p) => p.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text!)
            .join('\n');
          const imageCount = parts.filter(
            (p) => p.type === 'image_url' && typeof p.image_url?.url === 'string' && p.image_url.url.startsWith('data:image/png;base64,'),
          ).length;

          // Extract groupIds from prompt lines `Group <id> (<w>x<h>px) | Context: ...`
          const groupIds: string[] = [];
          const groups: Array<{ groupId: string; text: string; confidence: number; language: 'en' | 'zh' | 'mixed' }> = [];
          for (const m of userText.matchAll(/Group\s+([a-zA-Z0-9_-]+)\s+\([^)]+\)\s*\|\s*Context:\s*([^\n]*)/g)) {
            const gid = m[1]!;
            const ctx = m[2] ?? '';
            groupIds.push(gid);
            if (ctx.includes('12:00')) {
              // If edited stroke call (second time we see 12:00), return updated text
              const seen12Count = visionCalls.filter((c) => c.userText.includes('12:00')).length;
              groups.push({
                groupId: gid,
                text: seen12Count === 0 ? 'Promo' : 'Promo launch',
                confidence: 0.97,
                language: 'en',
              });
            } else if (ctx.includes('TO DO')) {
              groups.push({
                groupId: gid,
                text: '买牛奶 Buy milk',
                confidence: 0.93,
                language: 'mixed',
              });
            } else {
              groups.push({
                groupId: gid,
                text: 'Custom selection',
                confidence: 0.9,
                language: 'en',
              });
            }
          }

          visionCalls.push({ url, groupIds, userText, imageCount });
          return textReply(JSON.stringify({ groups }));
        }

        // Pocket Agent turn testing `render_ink_page` ephemeral image rule
        plannerChatStep += 1;
        if (plannerChatStep === 1) {
          return callTool(
            'render_ink_page',
            { vault: 'InkVault', notebook: '2026 Planner.ink.md', date: '2026-04-01', maxDimPx: 640 },
            'call_render_ink_1',
          );
        }
        // Assert the follow-up LLM turn actually received the ephemeral PNG image in the user/tool message!
        const sawPngInFollowup = JSON.stringify(messages).includes('data:image/png;base64,');
        return textReply(
          sawPngInFollowup
            ? 'I inspected page 2 (2026-04-01) and saw the handwritten schedule.'
            : 'ERROR: missing ephemeral page image in follow-up LLM turn',
        );
      };

      const t = await createTestApp(
        {
          POCKETAGENT_DATA_DIR: dataDir,
          POCKETAGENT_SETTINGS_ENC_KEY: crypto.randomBytes(32).toString('base64'),
          LOG_LEVEL: 'debug',
          POCKETAGENT_INK_RECOGNITION_DEBOUNCE_MS: '60',
        },
        undefined,
        undefined,
        undefined,
        plannerLlmFetch,
        undefined,
        undefined,
        loggerStream,
      );
      cleanups.push(() => t.cleanup());

      // 1. Configure default chat provider + separate vision provider for Handwriting model
      await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { baseUrl: 'https://chat-llm.example.test/v1' },
      });

      const visionProviderRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/providers',
        headers: authHeaders(t.cookie),
        payload: {
          label: 'Claude Vision Gateway',
          kind: 'openai-compatible',
          baseUrl: 'https://vision-handwriting.example.test/v1',
          apiKey: 'sk-test-vision-key',
        },
      });
      expect(visionProviderRes.statusCode).toBe(201);
      const visionProvider = visionProviderRes.json<{ id: string }>();

      // Create an image-capable Claude model, a text-only model, and an embedding model
      const visionModelRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: {
          providerId: visionProvider.id,
          modelId: 'claude-sonnet-4-5',
          label: 'Claude Sonnet 4.5 (Vision)',
          supportsImages: true,
        },
      });
      expect(visionModelRes.statusCode).toBe(201);
      const visionModel = visionModelRes.json<{ id: string }>();

      const textOnlyModelRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: {
          providerId: visionProvider.id,
          modelId: 'deepseek-chat',
          label: 'Text Only Model',
          supportsImages: false,
        },
      });
      expect(textOnlyModelRes.statusCode).toBe(201);
      const textOnlyModel = textOnlyModelRes.json<{ id: string }>();

      const embedModelRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/models',
        headers: authHeaders(t.cookie),
        payload: {
          providerId: visionProvider.id,
          modelId: 'text-embedding-3-small',
          label: 'Embed Model',
          capabilities: ['embedding'],
        },
      });
      expect(embedModelRes.statusCode).toBe(201);
      const embedModel = embedModelRes.json<{ id: string }>();

      // Reject text-only & embedding models as handwritingModelId
      const badTextRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { handwritingModelId: textOnlyModel.id },
      });
      expect(badTextRes.statusCode).toBe(400);

      const badEmbedRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { handwritingModelId: embedModel.id },
      });
      expect(badEmbedRes.statusCode).toBe(400);

      // Accept image-capable chat model
      const setHwRes = await t.app.inject({
        method: 'PATCH',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
        payload: { handwritingModelId: visionModel.id },
      });
      expect(setHwRes.statusCode).toBe(200);
      expect(setHwRes.json<{ handwritingModelId: string | null }>().handwritingModelId).toBe(visionModel.id);

      // 2. Create vault (MUST default to handwritingRecognitionEnabled: false!) + import dated PDF
      const vRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/vaults',
        headers: authHeaders(t.cookie),
        payload: { mode: 'new', parentDir: t.workspaceRoot, folderName: 'ink-vault', name: 'InkVault' },
      });
      expect(vRes.statusCode).toBe(201);
      const vault = vRes.json<NoteVaultInfo>();
      expect(vault.handwritingRecognitionEnabled).toBe(false);

      const pdfBytes = await buildDayPlannerPdfBytes();
      const impRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/import-pdf?name=2026%20Planner&pdfName=2026-planner.pdf`,
        headers: { cookie: t.cookie, 'content-type': 'application/pdf' },
        payload: Buffer.from(pdfBytes),
      });
      expect(impRes.statusCode).toBe(201);
      const nb = impRes.json<InkNotebookCreateResponse>().notebook;

      // Check recognition status while OFF: configured=true, enabled=false, names provider + baseUrl
      const statusOffRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/recognition-status`,
        headers: authHeaders(t.cookie),
      });
      expect(statusOffRes.statusCode).toBe(200);
      const statusOff = statusOffRes.json<InkRecognitionStatusResponse>();
      expect(statusOff).toMatchObject({
        enabled: false,
        configured: true,
        state: 'off',
        providerLabel: 'Claude Vision Gateway',
        providerBaseUrl: 'https://vision-handwriting.example.test/v1',
        modelLabel: 'Claude Sonnet 4.5 (Vision)',
      });

      // 3. Save handwritten strokes on page 2 while recognition is OFF -> ZERO model calls!
      const promoStroke1 = makeStroke({
        id: 'st_promo_1',
        points: [
          [140, 322],
          [170, 336],
          [200, 322],
        ],
        createdAt: '2026-04-01T10:00:00.000Z',
      });
      const todoStroke1 = makeStroke({
        id: 'st_todo_1',
        points: [
          [450, 240],
          [500, 254],
          [540, 240],
        ],
        createdAt: '2026-04-01T10:02:00.000Z',
      });
      const hlStroke = makeStroke({
        id: 'st_hl_1',
        tool: 'highlighter',
        widthPt: 20,
        points: [
          [120, 200],
          [120, 302],
        ],
        createdAt: '2026-04-01T09:59:00.000Z',
      });

      const page2Data: InkNotebookPageData = {
        version: INK_PAGE_SCHEMA_VERSION,
        page: 2,
        widthPt: 792,
        heightPt: 1024,
        strokes: [promoStroke1, todoStroke1, hlStroke],
        updatedAt: '2026-04-01T10:02:01.000Z',
      };

      const saveOffRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, page: 2, baseVersion: null, data: page2Data },
      });
      expect(saveOffRes.statusCode).toBe(200);
      const page2V1 = saveOffRes.json<{ version: string }>().version;

      // Wait past debounce & assert ZERO model calls!
      await new Promise((r) => setTimeout(r, 200));
      await t.context.notesInkRecognition.waitForIdle(vault.id);
      expect(visionCalls).toHaveLength(0);

      // Direct recognize & uncached convert-to-text MUST return 403 recognition_disabled & 0 calls
      const recOffRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/recognize`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, page: 2 },
      });
      expect(recOffRes.statusCode).toBe(403);
      expect(recOffRes.json<{ error: { code: string } }>().error.code).toBe('recognition_disabled');

      const convOffRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/convert-to-text`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, page: 2, strokeIds: ['st_promo_1'] },
      });
      expect(convOffRes.statusCode).toBe(403);
      expect(convOffRes.json<{ error: { code: string } }>().error.code).toBe('recognition_disabled');
      expect(visionCalls).toHaveLength(0);

      // 4. Enable handwriting recognition on the vault -> triggers background backfill!
      const enableRes = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}`,
        headers: authHeaders(t.cookie),
        payload: { handwritingRecognitionEnabled: true },
      });
      expect(enableRes.statusCode).toBe(200);
      expect(enableRes.json<NoteVaultInfo>().handwritingRecognitionEnabled).toBe(true);

      await t.context.notesInkRecognition.waitForIdle(vault.id);
      expect(visionCalls).toHaveLength(1);
      // 2 ink groups (Promo + TO DO), highlighter excluded!
      expect(visionCalls[0]!.groupIds).toHaveLength(2);
      expect(visionCalls[0]!.imageCount).toBe(2);
      expect(visionCalls[0]!.userText).toContain('12:00');
      expect(visionCalls[0]!.userText).toContain('TO DO');
      expect(visionCalls[0]!.userText).toContain('2026-04-01');

      // 5. Verify `.ink.md` output has date heading + context-tagged lines with group markers
      const noteReadRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/note?path=${encodeURIComponent(nb.path)}`,
        headers: authHeaders(t.cookie),
      });
      expect(noteReadRes.statusCode).toBe(200);
      const md = noteReadRes.json<{ content: string }>().content;
      expect(md).toContain('## 2026-04-01 — Page 2');
      expect(md).toMatch(/- 12:00 · Promo <!-- pa-ink:g_[0-9a-f]{10} -->/);
      expect(md).toMatch(/- TO DO · 买牛奶 Buy milk <!-- pa-ink:g_[0-9a-f]{10} -->/);

      // Verify cached page recognition endpoint returns bbox + strokeIds + text
      const pageRecRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/recognition?path=${encodeURIComponent(nb.path)}&page=2`,
        headers: authHeaders(t.cookie),
      });
      expect(pageRecRes.statusCode).toBe(200);
      const pageRec = pageRecRes.json<InkNotebookPageRecognitionResponse>();
      expect(pageRec.enabled).toBe(true);
      expect(pageRec.groups).toHaveLength(2);
      const promoRec = pageRec.groups.find((g) => g.text === 'Promo')!;
      expect(promoRec.strokeIds).toEqual(['st_promo_1']);
      expect(promoRec.contextLabel).toBe('12:00');
      expect(promoRec.effectiveDate).toBe('2026-04-01');

      // 6. Verify Vault Search returns date + context + groupId + clean snippet (no HTML comment tags)
      const searchRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/search',
        headers: authHeaders(t.cookie),
        payload: { query: 'Promo', vaults: [vault.id], limit: 10 },
      });
      expect(searchRes.statusCode).toBe(200);
      const searchBody = searchRes.json<NotesSearchResponse>();
      const promoHit: NoteSearchHit | undefined = searchBody.results.find((r) => r.path === nb.path);
      expect(promoHit).toBeDefined();
      expect(promoHit!.snippet).not.toContain('<!-- pa-ink:');
      expect(promoHit!.inkMatch).toMatchObject({
        page: 2,
        groupId: promoRec.groupId,
        date: '2026-04-01',
        displayDate: 'Wed Apr 1 2026',
        context: '~12:00',
        matchedText: 'Promo',
        summary: 'Wed Apr 1 2026 · ~12:00 · Promo',
      });

      // Also verify Chinese/mixed query matches!
      const zhSearchRes = await t.app.inject({
        method: 'POST',
        url: '/api/notes/search',
        headers: authHeaders(t.cookie),
        payload: { query: '买牛奶', vaults: [vault.id], limit: 10 },
      });
      expect(zhSearchRes.statusCode).toBe(200);
      expect(zhSearchRes.json<NotesSearchResponse>().results.some((r) => r.path === nb.path)).toBe(true);

      // 7. Convert to text on already-cached strokes -> ZERO extra model calls!
      const callsBeforeConvert = visionCalls.length;
      const convCachedRes = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/convert-to-text`,
        headers: authHeaders(t.cookie),
        payload: { path: nb.path, page: 2, strokeIds: ['st_promo_1'] },
      });
      expect(convCachedRes.statusCode).toBe(200);
      const convCached = convCachedRes.json<ConvertInkToTextResponse>();
      expect(convCached).toMatchObject({ ok: true, text: 'Promo', fromCache: true });
      expect(visionCalls.length).toBe(callsBeforeConvert);

      // 8. Edit ONE word ("Promo") while leaving "买牛奶 Buy milk" untouched -> ONLY 1 group sent to model!
      const editedPromoStroke: InkNotebookStroke = {
        ...promoStroke1,
        points: [...promoStroke1.points, [215, 332, 0.55, 0, 0, 36]],
        updatedAt: '2026-04-01T10:05:00.000Z',
      };
      const saveEditRes = await t.app.inject({
        method: 'PUT',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/notebooks/page`,
        headers: authHeaders(t.cookie),
        payload: {
          path: nb.path,
          page: 2,
          baseVersion: page2V1,
          data: {
            ...page2Data,
            strokes: [editedPromoStroke, todoStroke1, hlStroke],
            updatedAt: '2026-04-01T10:05:01.000Z',
          },
        },
      });
      expect(saveEditRes.statusCode).toBe(200);
      await t.context.notesInkRecognition.waitForIdle(vault.id);

      expect(visionCalls).toHaveLength(2);
      // Incremental caching: ONLY the edited group was sent to the vision model!
      expect(visionCalls[1]!.groupIds).toHaveLength(1);
      expect(visionCalls[1]!.imageCount).toBe(1);
      expect(visionCalls[1]!.userText).toContain('12:00');
      expect(visionCalls[1]!.userText).not.toContain('TO DO');

      // Updated `.ink.md` has both the updated word AND the cached untouched word!
      const noteAfterEditRes = await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${encodeURIComponent(vault.id)}/note?path=${encodeURIComponent(nb.path)}`,
        headers: authHeaders(t.cookie),
      });
      const mdAfterEdit = noteAfterEditRes.json<{ content: string }>().content;
      expect(stripInkGroupMarkers(mdAfterEdit)).toContain('- 12:00 · Promo launch');
      expect(stripInkGroupMarkers(mdAfterEdit)).toContain('- TO DO · 买牛奶 Buy milk');

      // 9. Privacy log check: neither recognized text nor base64 PNGs ever appeared in server logs
      const allLogs = capturedLogs.join('\n');
      expect(allLogs).not.toContain('Promo');
      expect(allLogs).not.toContain('买牛奶');
      expect(allLogs).not.toContain('data:image/png;base64,');
      expect(allLogs).not.toContain('iVBORw0KGgo');

      // 10. Agent read access via Pocket Agent (`render_ink_page` ephemeral image NEVER persisted in transcript!)
      const defaultAgent = t.context.plannerWorkspaces.list()[0]!;
      const chatRes = await t.app.inject({
        method: 'POST',
        url: '/api/planner/chats',
        headers: authHeaders(t.cookie),
        payload: { workspaceId: defaultAgent.id, docWorkspaceId: vault.id, modelId: 'gpt-4o' },
      });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json<{ id: string }>().id;

      const turnRes = await t.app.inject({
        method: 'POST',
        url: `/api/planner/chats/${encodeURIComponent(chatId)}/messages`,
        headers: authHeaders(t.cookie),
        payload: { content: 'Look at my April 1 planner page' },
      });
      expect(turnRes.statusCode).toBe(200);
      expect(turnRes.payload).toContain('I inspected page 2 (2026-04-01)');
      expect(turnRes.payload).not.toContain('ERROR: missing ephemeral page image');

      // Verify transcript JSONL on disk exists and does NOT contain base64 PNG image data!
      const transcriptFile = path.join(defaultAgent.path, '.transcripts', `${chatId}.jsonl`);
      expect(fs.existsSync(transcriptFile)).toBe(true);
      const rawTranscript = fs.readFileSync(transcriptFile, 'utf8');
      expect(rawTranscript.length).toBeGreaterThan(0);
      expect(rawTranscript).toContain('render_ink_page');
      expect(rawTranscript).not.toContain('iVBORw0KGgo');
      expect(rawTranscript).not.toContain('data:image/png;base64');

      // 11. Agent read access via `/mcp` (`search_notes`, `read_note`, `render_ink_page` with read scope)
      await t.app.listen({ port: 0, host: '127.0.0.1' });
      const port = (t.app.server.address() as AddressInfo).port;
      const readToken = await mintMcpToken(t, ['read']);
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${readToken}` } },
      });
      const mcpClient = new Client({ name: 'pa-298-test', version: '1.0.0' });
      await mcpClient.connect(transport);
      try {
        const listed = (await mcpClient.listTools()).tools.map((tool) => tool.name);
        expect(NOTES_MCP_TOOL_NAMES).toContain('render_ink_page');
        expect(listed).toContain('render_ink_page');

        // Agent answers "when did I write Promo?" via search_notes + read_note
        const mcpSearch = await mcpClient.callTool({
          name: 'search_notes',
          arguments: { query: 'Promo', vaults: [vault.id] },
        });
        const mcpSearchText = (mcpSearch.content as Array<{ type: string; text?: string }>)
          .map((c) => c.text ?? '')
          .join('\n');
        expect(mcpSearchText).toContain('2026-04-01');
        expect(mcpSearchText).toContain('Promo launch');

        const mcpRead = await mcpClient.callTool({
          name: 'read_note',
          arguments: { vault: vault.id, path: nb.path },
        });
        const mcpReadText = (mcpRead.content as Array<{ type: string; text?: string }>)
          .map((c) => c.text ?? '')
          .join('\n');
        expect(mcpReadText).toContain('## 2026-04-01 — Page 2');
        expect(mcpReadText).toContain('Promo launch');

        // Agent inspects page via render_ink_page (by date AND by page number)
        const mcpRender = await mcpClient.callTool({
          name: 'render_ink_page',
          arguments: { vault: vault.id, notebook: nb.path, date: '2026-04-01', maxDimPx: 640 },
        });
        const blocks = mcpRender.content as Array<{
          type: string;
          text?: string;
          data?: string;
          mimeType?: string;
        }>;
        const imgBlock = blocks.find((b) => b.type === 'image');
        expect(imgBlock).toBeDefined();
        expect(imgBlock!.mimeType).toBe('image/png');
        const decodedPng = Buffer.from(imgBlock!.data!, 'base64');
        expect(decodedPng.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
        const widthPx = decodedPng.readUInt32BE(16);
        const heightPx = decodedPng.readUInt32BE(20);
        expect(Math.max(widthPx, heightPx)).toBeLessThanOrEqual(640);
      } finally {
        await mcpClient.close();
      }

      // 12. Deleting the vision model auto-clears `handwritingModelId`
      const delModelRes = await t.app.inject({
        method: 'DELETE',
        url: `/api/planner/models/${encodeURIComponent(visionModel.id)}`,
        headers: authHeaders(t.cookie),
      });
      expect(delModelRes.statusCode).toBe(204);
      const settingsAfterDel = await t.app.inject({
        method: 'GET',
        url: '/api/planner/settings',
        headers: authHeaders(t.cookie),
      });
      expect(settingsAfterDel.json<{ handwritingModelId: string | null }>().handwritingModelId).toBeNull();
    });
  });
});
