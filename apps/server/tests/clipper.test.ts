import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserClipResponse,
  BrowserContextConfigResponse,
  ClipUrlResponse,
  MCP_SCOPES,
  type NoteVaultInfo,
} from '@pocketagent/protocol';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import {
  buildClippedMarkdown,
  canonicalizeClipUrl,
  convertHtmlFragmentToMarkdown,
  countWords,
  extractFirstHeading,
  extractHtmlToMarkdown,
  extractNonMathImagesFromHtml,
  extractNonMathImageUrlsFromHtml,
  normalizeExtractedText,
  parseArxivAtomMetadata,
  parseArxivUrl,
  slugifyClipTitle,
} from '../src/notes/clipper.js';
import { SafeFetchError, type SafeFetchResponse } from '../src/net/safe-fetch.js';
import {
  writePlannerUrlFetchApiKey,
  writePlannerUrlFetchBaseUrl,
  writePlannerUrlFetchEnabled,
} from '../src/planner/store.js';
import { authHeaders, createTestApp, TEST_TOKEN, type TestApp } from './helpers.js';

/**
 * PA-330 (Notes Knowledge Studio, Phase 4):
 * - URL canonicalization, arXiv ID detection, filename slug sanitization
 * - Firecrawl (`urlFetch`) extraction path + SSRF pre-check before Firecrawl
 * - arXiv Atom metadata + PDF download + `pdftotext` extraction (mocked & real binary)
 * - Direct SSRF-safe Readability HTML -> Markdown fallback
 * - URL deduplication (raw/ frontmatter scan + `note_knowledge_meta` table)
 * - Write-lock, containment, `.gitignore`/dot-folder refusal, symlink escape refusal,
 *   `doc_file_versions` recording, `notesSync.syncVault`, and zero-content logging
 * - Auth boundary: browser cookie + CSRF / bound Hub `pah_` allowed;
 *   `pam_`, `pan_`, `phm_`, `pax_`, in-process MCP principal, and `isAllowedProvisionRoute` refused
 */

const SAMPLE_ARXIV_ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need</title>
    <summary>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <arxiv:primary_category term="cs.CL"/>
  </entry>
</feed>`;

const SAMPLE_BLOG_HTML = `<!doctype html>
<html lang="en">
  <head>
    <title>Building Reliable LLM Inference Engines</title>
    <style>body { color: red; } .ad { display: block; }</style>
    <script>window.__SECRET_SCRIPT_MARKER__ = "never-in-markdown";</script>
  </head>
  <body>
    <header><nav><a href="/home">Home</a><a href="/pricing">Pricing</a></nav></header>
    <main>
      <article>
        <h1>Building Reliable LLM Inference Engines</h1>
        <p>PagedAttention and continuous batching dramatically improve GPU utilization when serving autoregressive transformer models under variable prompt lengths and concurrent traffic spikes.</p>
        <p>In production systems, KV cache fragmentation is the primary bottleneck that limits maximum batch size and increases tail latency across long-context workloads. See our <a href="/docs/kv-cache">KV cache guide</a> for benchmarks.</p>
        <pre><code class="language-ts">export function kvBlocks(tokens: number, blockSize: number): number {
  return Math.ceil(tokens / blockSize);
}</code></pre>
        <table>
          <thead><tr><th>Engine</th><th>Throughput</th></tr></thead>
          <tbody><tr><td>vLLM</td><td>3200 tok/s</td></tr></tbody>
        </table>
      </article>
    </main>
    <footer>Copyright 2026</footer>
  </body>
</html>`;

async function makeMinimalPdfBuffer(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText(text, { x: 50, y: 340, size: 14, font });
  const bytes = await doc.save();
  return Buffer.from(bytes);
}

function makeFakeSafeResponse(
  url: string,
  body: Buffer | string,
  opts?: { status?: number; contentType?: string },
): SafeFetchResponse {
  const ct = opts?.contentType ?? 'text/html';
  return {
    url,
    finalUrl: url,
    status: opts?.status ?? 200,
    statusText: 'OK',
    headers: { 'content-type': ct },
    contentType: ct,
    body: Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'),
    pinnedAddress: '93.184.216.34',
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Clipper Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Clipper Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

describe('PA-330 URL canonicalization, arXiv parser, HTML extraction, and slug helpers', () => {
  it('canonicalizes URLs by stripping tracking params, fragments, trailing slashes, and normalizing arXiv links', () => {
    expect(
      canonicalizeClipUrl(
        'https://Blog.Example.com/posts/kv-cache/?utm_source=hn&b=2&utm_medium=social&a=1&fbclid=xyz#section-3',
      ),
    ).toBe('https://blog.example.com/posts/kv-cache?a=1&b=2');

    expect(canonicalizeClipUrl('https://arxiv.org/pdf/1706.03762.pdf?utm_source=x')).toBe(
      'https://arxiv.org/abs/1706.03762',
    );
    expect(canonicalizeClipUrl('https://arxiv.org/abs/1706.03762v7/')).toBe(
      'https://arxiv.org/abs/1706.03762v7',
    );
    expect(canonicalizeClipUrl('https://export.arxiv.org/html/2401.12345')).toBe(
      'https://arxiv.org/abs/2401.12345',
    );
  });

  it('detects modern and legacy arXiv URLs and parses Atom metadata XML', () => {
    expect(parseArxivUrl('https://arxiv.org/abs/1706.03762')).toEqual({
      arxivId: '1706.03762',
      canonicalAbsUrl: 'https://arxiv.org/abs/1706.03762',
      pdfUrl: 'https://arxiv.org/pdf/1706.03762.pdf',
      apiUrl: 'https://export.arxiv.org/api/query?id_list=1706.03762',
    });
    expect(parseArxivUrl('https://arxiv.org/pdf/hep-th/9901001.pdf')?.arxivId).toBe(
      'hep-th/9901001',
    );
    expect(parseArxivUrl('https://example.com/abs/1706.03762')).toBeNull();

    const meta = parseArxivAtomMetadata(SAMPLE_ARXIV_ATOM);
    expect(meta).toEqual({
      title: 'Attention Is All You Need',
      authors: ['Ashish Vaswani', 'Noam Shazeer'],
      abstract:
        'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.',
      published: '2017-06-12',
      primaryCategory: 'cs.CL',
    });
  });

  it('preserves exact arXiv Atom metadata when XML contains length-expanding Unicode characters like İ (U+0130), ß, and ǅ', () => {
    const unicodeAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title>arXiv Query: İstanbul Benchmarks</title>
  <ENTRY>
    <id>http://arxiv.org/abs/2501.00001v1</id>
    <PUBLISHED>2025-01-15T12:00:00Z</PUBLISHED>
    <TITLE>İstanbul Attention: Scaling ß-VAE &amp; ǅ-Models</TITLE>
    <SUMMARY>Studying İstanbul tokenizers with İnce optimization, ß-divergences, and ǅ-embeddings across multilingual corpora.</SUMMARY>
    <AUTHOR><NAME>İlker İnce</NAME></AUTHOR>
    <author><name>Jane Doe</name></author>
    <author><name>John Roe</name></author>
    <arxiv:primary_category scheme="http://arxiv.org/schemas/İstanbul" TERM="cs.LG"/>
  </ENTRY>
</feed>`;

    expect(parseArxivAtomMetadata(unicodeAtom)).toEqual({
      title: 'İstanbul Attention: Scaling ß-VAE & ǅ-Models',
      authors: ['İlker İnce', 'Jane Doe', 'John Roe'],
      abstract:
        'Studying İstanbul tokenizers with İnce optimization, ß-divergences, and ǅ-embeddings across multilingual corpora.',
      published: '2025-01-15',
      primaryCategory: 'cs.LG',
    });
  });

  it('sanitizes filenames cleanly including Unicode, punctuation, and Windows reserved names', () => {
    expect(slugifyClipTitle('Café: Understanding Transformers (v2) / Scaling!')).toBe(
      'cafe-understanding-transformers-v2-scaling',
    );
    expect(slugifyClipTitle('CON')).toBe('clip');
    expect(slugifyClipTitle('!!!', 'https://example.com/posts/deep-dive.html')).toBe('deep-dive');
  });

  it('extracts clean Markdown from HTML while stripping scripts, styles, and nav chrome', () => {
    const out = extractHtmlToMarkdown(SAMPLE_BLOG_HTML, 'https://eng.example.com/posts/llm');
    expect(out.title).toBe('Building Reliable LLM Inference Engines');
    expect(out.markdown).toContain('PagedAttention and continuous batching');
    expect(out.markdown).toContain('https://eng.example.com/docs/kv-cache');
    expect(out.markdown).toContain('```ts');
    expect(out.markdown).toContain('| Engine | Throughput |');
    expect(out.markdown).not.toContain('__SECRET_SCRIPT_MARKER__');
    expect(out.markdown).not.toContain('color: red');
  });

  it('handles adversarial 2 MiB whitespace, heading, slug, and malformed XML inputs in linear time (anti-ReDoS)', () => {
    const twoMib = 2 * 1024 * 1024;
    const spacesNoNewline = ' '.repeat(twoMib);
    const tabsNoNewline = '\t'.repeat(twoMib);
    const prefixPlusSpaces = `hello${' '.repeat(twoMib)}`;
    const trailingLines = 'line1   \t \r\n\r\n\r\n\r\nline2\t\t\n\fline3  ';

    const t0 = performance.now();
    expect(normalizeExtractedText(spacesNoNewline)).toBe('');
    expect(normalizeExtractedText(tabsNoNewline)).toBe('');
    expect(normalizeExtractedText(prefixPlusSpaces)).toBe('hello');
    expect(normalizeExtractedText(trailingLines)).toBe('line1\n\nline2\n\n---\n\nline3');

    // Adversarial newline+space alternation for `extractFirstHeading` (previously quadratic with `/^\s*#\s+(.+)$/m`).
    expect(extractFirstHeading('\n '.repeat(250_000))).toBeNull();
    expect(extractFirstHeading('   # Valid Heading\r\nbody')).toBe('Valid Heading');

    // Adversarial long dash run for `slugifyClipTitle`.
    expect(slugifyClipTitle(`${'-'.repeat(200_000)}a`)).toBe('a');

    // Adversarial unclosed XML / CDATA tags for `parseArxivAtomMetadata`.
    expect(parseArxivAtomMetadata('<entry><author>'.repeat(50_000))).toBeNull();
    expect(parseArxivAtomMetadata(`<entry><title>${'<![CDATA['.repeat(50_000)}</title></entry>`)?.title).toBeTruthy();

    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe('PA-330 NotesClipperService & POST /api/notes/vaults/:id/clip', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.cleanup();
    }
  });

  async function createVault(ta: TestApp, name = 'Knowledge Vault'): Promise<NoteVaultInfo> {
    const res = await ta.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(ta.cookie),
      payload: { mode: 'new', name, parentDir: ta.workspaceRoot },
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('clips via Firecrawl when urlFetch is enabled, lands YAML frontmatter into raw/, records doc_file_versions, and enforces SSRF pre-check', async () => {
    const firecrawlCalls: Array<{ url: string; body: string; auth: string | null }> = [];
    const firecrawlFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      firecrawlCalls.push({
        url,
        body: String(init?.body ?? ''),
        auth: headers.get('authorization'),
      });
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            markdown: '# Deep Dive into KV Cache\n\nDetailed breakdown of memory layouts.',
            metadata: { title: 'Deep Dive into KV Cache' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          firecrawlFetchImpl: firecrawlFetch,
          now: () => new Date('2026-12-20T18:30:00.000Z'),
        },
      },
    );
    apps.push(ta);

    writePlannerUrlFetchEnabled(ta.db, true);
    writePlannerUrlFetchBaseUrl(ta.db, 'http://firecrawl.local:3002');
    writePlannerUrlFetchApiKey(ta.db, 'fc-secret-key');

    const vault = await createVault(ta);
    const res = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: {
        url: 'https://eng.example.com/kv-cache/?utm_source=newsletter',
        sourceTier: 'primary',
        note: 'Great reference for inference sizing',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = ClipUrlResponse.parse(res.json());
    expect(body).toMatchObject({
      path: 'raw/2026-12-20-deep-dive-into-kv-cache.md',
      title: 'Deep Dive into KV Cache',
      deduplicated: false,
      extractor: 'firecrawl',
    });
    expect(body.wordCount).toBeGreaterThan(5);
    expect(firecrawlCalls).toHaveLength(1);
    expect(firecrawlCalls[0]!.url).toBe('http://firecrawl.local:3002/v2/scrape');
    expect(firecrawlCalls[0]!.auth).toBe('Bearer fc-secret-key');
    expect(JSON.parse(firecrawlCalls[0]!.body)).toEqual({
      url: 'https://eng.example.com/kv-cache',
    });

    const onDisk = fs.readFileSync(path.join(vault.path, body.path), 'utf8');
    expect(onDisk).toContain('type: raw');
    expect(onDisk).toContain('title: "Deep Dive into KV Cache"');
    expect(onDisk).toContain('source_url: "https://eng.example.com/kv-cache"');
    expect(onDisk).toContain('clipped_at: "2026-12-20T18:30:00.000Z"');
    expect(onDisk).toContain('source_tier: primary');
    expect(onDisk).toMatch(/content_sha256: "[0-9a-f]{64}"/);
    expect(onDisk).toContain('ingested: false');
    expect(onDisk).toContain('## Note\n\nGreat reference for inference sizing');
    expect(onDisk).toContain('Detailed breakdown of memory layouts.');

    // Version store recorded the creation in `doc_file_versions`.
    const versionRow = ta.db
      .prepare(`SELECT rel_path, actor FROM doc_file_versions WHERE workspace_id = ? AND rel_path = ?`)
      .get(vault.id, body.path) as { rel_path: string; actor: string } | undefined;
    expect(versionRow).toEqual({ rel_path: body.path, actor: 'user' });

    // SSRF target URL must be blocked BEFORE reaching Firecrawl!
    const ssrfRes = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    expect(ssrfRes.statusCode).toBe(403);
    expect(firecrawlCalls).toHaveLength(1);
  });

  it('clips arXiv abstract/PDF via safe-fetch + pdftotext (sanitized child env), deduplicates /pdf vs /abs, and reports missing pdftotext cleanly', async () => {
    const fakePdf = await makeMinimalPdfBuffer('Transformers replace recurrence with multi-head self-attention.');
    const fetchedUrls: string[] = [];
    let capturedEnv: Record<string, string> | null = null;

    const prevToken = process.env.POCKETAGENT_TEST_CANARY_SECRET;
    process.env.POCKETAGENT_TEST_CANARY_SECRET = 'must-never-reach-pdftotext';

    try {
      const ta = await createTestApp(
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          notesClipperOptions: {
            now: () => new Date('2026-12-20T19:00:00.000Z'),
            safeFetchImpl: async (url) => {
              fetchedUrls.push(url);
              if (url.startsWith('https://export.arxiv.org/api/query')) {
                return makeFakeSafeResponse(url, SAMPLE_ARXIV_ATOM, {
                  contentType: 'application/atom+xml',
                });
              }
              if (url === 'https://arxiv.org/pdf/1706.03762.pdf') {
                return makeFakeSafeResponse(url, fakePdf, { contentType: 'application/pdf' });
              }
              throw new SafeFetchError('network_error', `Unexpected URL: ${url}`);
            },
            pdftotextRunner: async (pdfPath, opts) => {
              capturedEnv = opts.env;
              expect(fs.existsSync(pdfPath)).toBe(true);
              return 'Section 1 Introduction\n\nMulti-head attention allows the model to jointly attend to information.';
            },
          },
        },
      );
      apps.push(ta);

      const vault = await createVault(ta, 'Paper Vault');
      const res = await ta.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/clip`,
        headers: authHeaders(ta.cookie),
        payload: { url: 'https://arxiv.org/abs/1706.03762', sourceTier: 'primary' },
      });
      expect(res.statusCode).toBe(201);
      const clipped = ClipUrlResponse.parse(res.json());
      expect(clipped).toMatchObject({
        path: 'raw/2026-12-20-attention-is-all-you-need.md',
        title: 'Attention Is All You Need',
        deduplicated: false,
        extractor: 'arxiv_pdf',
      });
      expect(fetchedUrls).toEqual([
        'https://export.arxiv.org/api/query?id_list=1706.03762',
        'https://arxiv.org/pdf/1706.03762.pdf',
      ]);
      expect(capturedEnv).not.toBeNull();
      expect(
        Object.keys(capturedEnv!).some((k) => k.startsWith('POCKETAGENT_')),
      ).toBe(false);

      const content = fs.readFileSync(path.join(vault.path, clipped.path), 'utf8');
      expect(content).toContain('arxiv_id: "1706.03762"');
      expect(content).toContain('Ashish Vaswani, Noam Shazeer');
      expect(content).toContain('## Abstract');
      expect(content).toContain('## Full Text');
      expect(content).toContain('Multi-head attention allows the model');

      // Re-clipping the PDF link deduplicates to the exact same note with ZERO network calls.
      const dedupRes = await ta.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/clip`,
        headers: authHeaders(ta.cookie),
        payload: { url: 'https://arxiv.org/pdf/1706.03762.pdf?utm_campaign=paper' },
      });
      expect(dedupRes.statusCode).toBe(200);
      expect(dedupRes.json()).toMatchObject({
        path: clipped.path,
        title: 'Attention Is All You Need',
        deduplicated: true,
        extractor: 'arxiv_pdf',
      });
      expect(fetchedUrls).toHaveLength(2);
    } finally {
      if (prevToken === undefined) {
        delete process.env.POCKETAGENT_TEST_CANARY_SECRET;
      } else {
        process.env.POCKETAGENT_TEST_CANARY_SECRET = prevToken;
      }
    }

    // Missing pdftotext returns actionable 503 error.
    const missingTa = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          pdftotextBin: '/nonexistent/path/to/pdftotext-missing-bin',
          safeFetchImpl: async (url) =>
            makeFakeSafeResponse(url, fakePdf, { contentType: 'application/pdf' }),
        },
      },
    );
    apps.push(missingTa);
    const v2 = await createVault(missingTa, 'Missing PDF Vault');
    const missingRes = await missingTa.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${v2.id}/clip`,
      headers: authHeaders(missingTa.cookie),
      payload: { url: 'https://example.com/whitepaper.pdf' },
    });
    expect(missingRes.statusCode).toBe(503);
    expect(missingRes.json()).toMatchObject({
      error: {
        code: 'pdftotext_missing',
        message: expect.stringContaining('poppler-utils'),
      },
    });
  });

  it('falls back to direct Readability HTML->Markdown, respects vault.json knowledge.folders.raw, collision-suffixes, and never logs clipped content', async () => {
    const canary = 'CLIPPED_PAGE_CANARY_DO_NOT_LOG_987654';
    const logChunks: string[] = [];
    const loggerStream = new PassThrough();
    loggerStream.on('data', (chunk: Buffer) => logChunks.push(chunk.toString('utf8')));

    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      loggerStream,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          now: () => new Date('2026-12-20T20:00:00.000Z'),
          safeFetchImpl: async (url) =>
            makeFakeSafeResponse(
              url,
              SAMPLE_BLOG_HTML.replace('PagedAttention', `PagedAttention ${canary}`),
              { contentType: 'text/html; charset=utf-8' },
            ),
        },
      },
    );
    apps.push(ta);

    const vault = await createVault(ta, 'Direct Fallback Vault');
    // Configure custom `knowledge.folders.raw` in vault.json.
    const patchRes = await ta.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(ta.cookie),
      payload: {
        baseVersion: null,
        patch: { knowledge: { enabled: true, folders: { raw: 'sources/raw' } } },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    const first = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: {
        url: 'https://eng.example.com/posts/llm-1',
        sourceTier: 'commentary',
      },
    });
    expect(first.statusCode).toBe(201);
    const firstBody = ClipUrlResponse.parse(first.json());
    expect(firstBody.path).toBe('sources/raw/2026-12-20-building-reliable-llm-inference-engines.md');
    expect(firstBody.extractor).toBe('readability');
    expect(firstBody.deduplicated).toBe(false);

    // Different URL with identical title collides on filename -> gets `-2` suffix cleanly.
    const second = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://eng.example.com/posts/llm-2' },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json<ClipUrlResponse>().path).toBe(
      'sources/raw/2026-12-20-building-reliable-llm-inference-engines-2.md',
    );

    // Re-clipping first URL with tracking params deduplicates cleanly.
    const dup = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://eng.example.com/posts/llm-1?utm_medium=email#top' },
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({
      path: firstBody.path,
      deduplicated: true,
    });

    // Clipped page contents must never appear anywhere in server logs.
    const allLogs = logChunks.join('');
    expect(allLogs).not.toContain(canary);
    expect(allLogs).not.toContain('continuous batching');
  });

  it('deduplicates against note_knowledge_meta table when present in SQLite', async () => {
    const safeFetchSpy = vi.fn();
    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          safeFetchImpl: safeFetchSpy,
        },
      },
    );
    apps.push(ta);

    const vault = await createVault(ta, 'Meta Dedup Vault');
    const relPath = 'raw/2026-12-19-existing-source.md';
    fs.mkdirSync(path.join(vault.path, 'raw'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, relPath),
      '---\ntype: raw\ntitle: "Indexed Source"\nsource_url: "https://example.com/indexed"\nextractor: firecrawl\n---\n\n# Indexed Source\n\nExisting body words here.\n',
      'utf8',
    );

    ta.db
      .prepare(`INSERT OR REPLACE INTO note_knowledge_meta (vault_id, rel_path, source_url) VALUES (?, ?, ?)`)
      .run(vault.id, relPath, 'https://example.com/indexed');

    const res = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://example.com/indexed?utm_source=test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      path: relPath,
      title: 'Indexed Source',
      deduplicated: true,
      extractor: 'firecrawl',
    });
    expect(safeFetchSpy).not.toHaveBeenCalled();
  });

  it('enforces containment, refuses .obsidian/.annotations/.git/.gitignore/symlinks, uses vault write lock, and triggers notesSync.syncVault', async () => {
    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          safeFetchImpl: async (url) => makeFakeSafeResponse(url, SAMPLE_BLOG_HTML),
        },
      },
    );
    apps.push(ta);

    const vault = await createVault(ta, 'Containment Vault');

    // Initialize git + .gitignore blocking `ignored-raw/`.
    git(vault.path, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(vault.path, '.gitignore'), 'ignored-raw/\n', 'utf8');

    for (const badFolder of ['.obsidian', '.annotations', '.git', '.pocketagent-notes', '../escape', 'raw/../secret']) {
      const res = await ta.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/clip`,
        headers: authHeaders(ta.cookie),
        payload: { url: 'https://eng.example.com/post', folder: badFolder },
      });
      expect(res.statusCode, `folder "${badFolder}" should be rejected`).toBe(400);
    }

    // Gitignored target folder must be refused.
    const ignoredRes = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://eng.example.com/post', folder: 'ignored-raw' },
    });
    expect(ignoredRes.statusCode).toBe(400);

    // Symlink target directory escaping the vault must be refused with 403.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-clip-escape-'));
    try {
      fs.symlinkSync(outsideDir, path.join(vault.path, 'sym-raw'));
      const symRes = await ta.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/clip`,
        headers: authHeaders(ta.cookie),
        payload: { url: 'https://eng.example.com/post', folder: 'sym-raw' },
      });
      expect(symRes.statusCode).toBe(403);
      expect(fs.readdirSync(outsideDir)).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }

    // Verify withVaultWriteLock and syncVault are invoked on successful clip.
    const lockSpy = vi.spyOn(ta.context.notesSync, 'withVaultWriteLock');
    const syncSpy = vi.spyOn(ta.context.notesSync, 'syncVault');

    const okRes = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://eng.example.com/post-sync' },
    });
    expect(okRes.statusCode).toBe(201);
    expect(lockSpy).toHaveBeenCalledWith(vault.id, expect.any(Function));
    expect(syncSpy).toHaveBeenCalledWith(vault.id, 'capture');
  });

  it('enforces auth boundaries: accepts browser cookie+CSRF and bound Hub pah_, refuses pam_/pan_/phm_/pax_, MCP internal client, and isAllowedProvisionRoute', async () => {
    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          safeFetchImpl: async (url) => makeFakeSafeResponse(url, SAMPLE_BLOG_HTML),
        },
      },
    );
    apps.push(ta);

    const vault = await createVault(ta, 'Auth Vault');
    const clipUrl = `/api/notes/vaults/${vault.id}/clip`;

    // Excluded from Hub/MCP provisioning allowlist.
    expect(isAllowedProvisionRoute('POST', clipUrl)).toBe(false);

    // Unauthenticated -> 401.
    const unauth = await ta.app.inject({
      method: 'POST',
      url: clipUrl,
      payload: { url: 'https://eng.example.com/a' },
    });
    expect(unauth.statusCode).toBe(401);

    // Cookie without matching Origin (CSRF) -> 403.
    const badCsrf = await ta.app.inject({
      method: 'POST',
      url: clipUrl,
      headers: { cookie: ta.cookie, origin: 'https://evil.example.com' },
      payload: { url: 'https://eng.example.com/a' },
    });
    expect(badCsrf.statusCode).toBe(403);

    // External MCP client token (`pam_`), ephemeral Notes MCP token (`pan_`),
    // Hub MCP token (`phm_`), Page Watch token (`pax_`), and raw master bearer -> 401.
    const pam = ta.context.mcpTokens.mint('test-mcp', [...MCP_SCOPES]);
    const pan = ta.context.notesMcpAttach.issue('sess-1', 'Auth Vault');
    const pax = ta.context.pageWatchTokens.mint('ext-1');
    const fakePhm = 'phm_0123456789abcdef0123456789abcdef';
    for (const tok of [pam.token, pan.token, pax.token, fakePhm, TEST_TOKEN]) {
      const tokRes = await ta.app.inject({
        method: 'POST',
        url: clipUrl,
        headers: { authorization: `Bearer ${tok}` },
        payload: { url: 'https://eng.example.com/a' },
      });
      expect(tokRes.statusCode).toBe(401);
    }

    // In-process MCP principal (`InternalApiClient`) -> 403 via `refuseDisallowedPrincipal`.
    const internalApi = (
      ta.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpRes = await internalApi.request<{ error: { code: string } }>(
      {
        id: 'mcp-1',
        label: 'MCP Client',
        scopes: [...MCP_SCOPES],
      },
      'POST',
      clipUrl,
      { url: 'https://eng.example.com/a' },
    );
    expect(mcpRes.status).toBe(403);
    expect(mcpRes.body.error.code).toBe('forbidden');

    // Bound Hub credential (`pah_`) -> ALLOWED!
    const hub = ta.context.hubCredentials.mint('Test Hub');
    const hubRes = await ta.app.inject({
      method: 'POST',
      url: clipUrl,
      headers: { authorization: `Bearer ${hub.token}` },
      payload: { url: 'https://eng.example.com/via-hub' },
    });
    expect(hubRes.statusCode).toBe(201);
    expect(hubRes.json<ClipUrlResponse>().extractor).toBe('readability');
  });

  it('extracts a real PDF via the host pdftotext binary when installed', async () => {
    const hasPdftotext = (() => {
      try {
        execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();
    if (!hasPdftotext) return;

    const realPdf = await makeMinimalPdfBuffer('Real pdftotext extraction for Knowledge Studio.');
    const ta = await createTestApp(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          now: () => new Date('2026-12-20T21:00:00.000Z'),
          safeFetchImpl: async (url) =>
            makeFakeSafeResponse(url, realPdf, { contentType: 'application/pdf' }),
        },
      },
    );
    apps.push(ta);

    const vault = await createVault(ta, 'Real PDF Vault');
    const res = await ta.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/clip`,
      headers: authHeaders(ta.cookie),
      payload: { url: 'https://papers.example.com/download?id=99' },
    });
    expect(res.statusCode).toBe(201);
    const body = ClipUrlResponse.parse(res.json());
    expect(body.extractor).toBe('arxiv_pdf');
    const md = fs.readFileSync(path.join(vault.path, body.path), 'utf8');
    expect(md).toContain('Real pdftotext extraction for Knowledge Studio.');
  });

  it('supports Chrome extension GET /api/page-watch/config vaults and POST /api/page-watch/clip (DOM, selection, link, dedupe)', async () => {
    const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
    const extensionOrigin = `chrome-extension://${extensionId}`;
    const linkHtml =
      '<!doctype html><html><head><title>Linked Deep Dive</title></head><body>' +
      '<article><h1>Linked Deep Dive</h1>' +
      '<p>Server fetched content for a right-clicked link with enough engineering context and details to pass readability cleanly.</p>' +
      '</article></body></html>';

    const ta = await createTestApp(
      { POCKETAGENT_EXTENSION_ID: extensionId },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        notesClipperOptions: {
          now: () => new Date('2026-12-23T18:00:00.000Z'),
          safeFetchImpl: async (url) => makeFakeSafeResponse(url, linkHtml),
        },
      },
    );
    apps.push(ta);

    const regularVault = await createVault(ta, 'Alpha Notes');
    const knowledgeVault = await createVault(ta, 'Knowledge and Learn');
    const cfgPatch = await ta.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${knowledgeVault.id}/config`,
      headers: authHeaders(ta.cookie),
      payload: {
        baseVersion: null,
        patch: { knowledge: { enabled: true } },
      },
    });
    expect(cfgPatch.statusCode).toBe(200);

    const minted = ta.context.pageWatchTokens.mint('Chrome Ext');
    const extHeaders = {
      origin: extensionOrigin,
      authorization: `Bearer ${minted.token}`,
    };

    // 1. GET /api/page-watch/config returns vaults with knowledge-enabled vaults sorted first.
    const cfgRes = await ta.app.inject({
      method: 'GET',
      url: '/api/page-watch/config',
      headers: extHeaders,
    });
    expect(cfgRes.statusCode).toBe(200);
    const cfgBody = BrowserContextConfigResponse.parse(cfgRes.json());
    expect(cfgBody.vaults.map((v) => ({ id: v.id, knowledgeEnabled: v.knowledgeEnabled }))).toEqual([
      { id: knowledgeVault.id, knowledgeEnabled: true },
      { id: regularVault.id, knowledgeEnabled: false },
    ]);

    // 2. Highlighted selection clip lands as `browser_selection` without blocking a later full-page clip.
    const selRes1 = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        url: 'https://paywalled.example.com/post?utm_source=twitter',
        mode: 'selection',
        title: 'Paywalled Post',
        siteName: 'Example Substack',
        byline: 'Jane Doe',
        selection: 'KV-cache quantization cuts serving memory roughly in half.',
      },
    });
    expect(selRes1.statusCode).toBe(201);
    const selBody1 = BrowserClipResponse.parse(selRes1.json());
    expect(selBody1.vaultId).toBe(knowledgeVault.id);
    expect(selBody1.extractor).toBe('browser_selection');
    expect(selBody1.deduplicated).toBe(false);
    expect(selBody1.path).toMatch(/^raw\/2026-12-23-paywalled-post-excerpt\.md$/);

    // Identical selection deduplicates; a second different selection from the same URL creates a new excerpt.
    const selDup = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        url: 'https://paywalled.example.com/post',
        mode: 'selection',
        title: 'Paywalled Post',
        siteName: 'Example Substack',
        byline: 'Jane Doe',
        selection: 'KV-cache quantization cuts serving memory roughly in half.',
      },
    });
    expect(selDup.statusCode).toBe(200);
    expect(BrowserClipResponse.parse(selDup.json()).deduplicated).toBe(true);

    const selRes2 = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        url: 'https://paywalled.example.com/post',
        mode: 'selection',
        title: 'Paywalled Post',
        selection: 'Speculative decoding trades idle FLOPs for lower inter-token latency.',
      },
    });
    expect(selRes2.statusCode).toBe(201);
    expect(BrowserClipResponse.parse(selRes2.json()).deduplicated).toBe(false);

    // 3. Full-page live DOM clip for the same URL succeeds (not blocked by prior selection clips) and deduplicates on repeat.
    const domRes = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        url: 'https://paywalled.example.com/post',
        mode: 'page',
        title: 'Paywalled Post',
        siteName: 'Example Substack',
        content: 'Full authenticated article prose captured directly from the live Chrome tab.',
      },
    });
    expect(domRes.statusCode).toBe(201);
    const domBody = BrowserClipResponse.parse(domRes.json());
    expect(domBody.extractor).toBe('browser_dom');
    expect(domBody.deduplicated).toBe(false);
    const domMd = fs.readFileSync(path.join(knowledgeVault.path, domBody.path), 'utf8');
    expect(domMd).toContain('extractor: browser_dom');
    expect(domMd).toContain('Full authenticated article prose captured directly from the live Chrome tab.');

    const domDup = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        url: 'https://paywalled.example.com/post',
        mode: 'page',
        title: 'Paywalled Post',
        content: 'Full authenticated article prose captured directly from the live Chrome tab.',
      },
    });
    expect(domDup.statusCode).toBe(200);
    expect(BrowserClipResponse.parse(domDup.json()).deduplicated).toBe(true);

    // 4. Right-clicked link delegates to the SSRF-safe server URL clipper into an explicit vaultId.
    const linkRes = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: extHeaders,
      payload: {
        vaultId: regularVault.id,
        url: 'https://eng.example.com/linked',
        mode: 'link',
      },
    });
    expect(linkRes.statusCode).toBe(201);
    const linkBody = BrowserClipResponse.parse(linkRes.json());
    expect(linkBody.vaultId).toBe(regularVault.id);
    expect(linkBody.extractor).toBe('readability');
    expect(linkBody.title).toBe('Linked Deep Dive');

    // 5. Rejects requests missing pinned extension Origin.
    const badOrigin = await ta.app.inject({
      method: 'POST',
      url: '/api/page-watch/clip',
      headers: { authorization: `Bearer ${minted.token}` },
      payload: { url: 'https://eng.example.com/linked', mode: 'link' },
    });
    expect(badOrigin.statusCode).toBe(403);
  });
});

describe('PA-342 Clipper upgrades: LaTeX math, lazy images, CJK slugs/counts, Zhihu URLs, extended frontmatter', () => {
  it('converts ztext-math, eeimg/ee_img, zhihu equation img, and MathML annotations to $...$/$$...$$ and excludes them from downloadable images', () => {
    const html = `<!doctype html>
<html>
  <head><title>注意力机制推导</title></head>
  <body>
    <article>
      <h1>注意力机制推导</h1>
      <p>Inline formula <span class="ztext-math" data-tex="E = mc^2">E = mc^2</span> and empty span <span class="ztext-math" data-tex="\\alpha_i + \\beta_j"></span> plus legacy <img eeimg="1" class="ee_img" src="https://www.zhihu.com/equation?tex=a%2Bb" alt="a + b"> and URL-only <img class="ee_img" src="https://www.zhihu.com/equation?tex=%5Cgamma%5E2"> in prose with enough context for Readability.</p>
      <p><span class="ztext-math" data-tex="\\text{Attention}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V \\\\"></span></p>
      <p><img eeimg="2" alt="\\sum_{i=1}^n x_i" src="https://www.zhihu.com/equation?tex=sum"></p>
      <p>MathML block: <math display="block"><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">\\int_0^1 x^2 dx</annotation></semantics></math></p>
      <p>Pre-normalized bridge math $x_1 + y_2 = \\sum_{k=1}^n z_k$ and prices $5 and $10 stay intact.</p>
      <p><img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" data-original="https://pic1.zhimg.com/v2-real-orig.webp" data-actualsrc="https://pic1.zhimg.com/v2-actual.webp" alt="KV Cache"></p>
      <p><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-actualsrc="https://pic2.zhimg.com/v2-actual-only.png" alt="Diagram"></p>
    </article>
  </body>
</html>`;

    // Math <img> tags must NEVER be returned as downloadable images; lazy real images MUST resolve.
    const imageUrls = extractNonMathImageUrlsFromHtml(html, 'https://www.zhihu.com/answer/100');
    expect(imageUrls).toEqual([
      'https://pic1.zhimg.com/v2-real-orig.webp',
      'https://pic2.zhimg.com/v2-actual-only.png',
    ]);

    const extracted = extractHtmlToMarkdown(html, 'https://www.zhihu.com/question/1/answer/100');
    expect(extracted.markdown).toContain('$E = mc^2$');
    expect(extracted.markdown).toContain('$\\alpha_i + \\beta_j$');
    expect(extracted.markdown).toContain('$a + b$');
    expect(extracted.markdown).toContain('$\\gamma^2$');
    expect(extracted.markdown).toContain(
      '$$\\text{Attention}(Q,K,V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$',
    );
    expect(extracted.markdown).toContain('$$\\sum_{i=1}^n x_i$$');
    expect(extracted.markdown).toContain('$$\\int_0^1 x^2 dx$$');
    // Already-delimited LaTeX in text nodes is not double-escaped, and plain currency stays intact.
    expect(extracted.markdown).toContain('$x_1 + y_2 = \\sum_{k=1}^n z_k$');
    expect(extracted.markdown).toContain('$5 and $10');
    // Lazy images resolve to data-original / data-actualsrc instead of placeholder data: URIs.
    expect(extracted.markdown).toContain('![KV Cache](https://pic1.zhimg.com/v2-real-orig.webp)');
    expect(extracted.markdown).toContain('![Diagram](https://pic2.zhimg.com/v2-actual-only.png)');
    expect(extracted.markdown).not.toContain('data:image/svg+xml');
    expect(extracted.markdown).not.toContain('zhihu.com/equation');

    // Fragment converter supports local image embed replacement directly.
    const fragMd = convertHtmlFragmentToMarkdown(
      '<p><span class="ztext-math" data-tex="f(x)=x^2"></span></p><p><img src="data:image/gif;base64,abc" data-original="https://cdn.example.com/a.webp"></p>',
      'https://www.zhihu.com/answer/100',
      {
        imageReplacements: new Map([['https://cdn.example.com/a.webp', '![[0123456789abcdef.webp]]']]),
      },
    );
    expect(fragMd).toContain('$$f(x)=x^2$$');
    expect(fragMd).toContain('![[0123456789abcdef.webp]]');
  });

  it('produces CJK-friendly safe slugs and accurate CJK + word counts', () => {
    expect(slugifyClipTitle('深入理解 Transformer 注意力机制 (2026)')).toBe(
      '深入理解-transformer-注意力机制-2026',
    );
    expect(slugifyClipTitle('日本語テスト：LLM推論の最適化（がぎぐ）')).toBe(
      '日本語テスト-llm推論の最適化-がぎぐ',
    );
    expect(slugifyClipTitle('한국어 테스트: KV Cache')).toBe('한국어-테스트-kv-cache');

    // Control, path, and Windows-unsafe characters are rejected/stripped cleanly.
    expect(slugifyClipTitle('../secret/a<b>c:d"e|f?g*h\u0000\u001f')).toBe('secret-a-b-c-d-e-f-g-h');
    expect(slugifyClipTitle('NUL')).toBe('clip');
    expect(slugifyClipTitle('CON.txt')).toBe('con-txt'); // `con-txt` is not a reserved device stem; `CON` alone falls back to clip
    expect(slugifyClipTitle('CON')).toBe('clip');
    expect(slugifyClipTitle('***???///')).toBe('clip');

    // Bounded UTF-8 byte length for long CJK titles (never exceeds 120 bytes or splits code points).
    const longCjk = '人工智能大语言模型推理优化技术'.repeat(10);
    const boundedSlug = slugifyClipTitle(longCjk);
    expect(Buffer.byteLength(boundedSlug, 'utf8')).toBeLessThanOrEqual(120);
    expect(boundedSlug.length).toBeGreaterThan(10);

    // CJK word count counts Han/Hiragana/Katakana characters alongside whitespace-delimited words.
    expect(countWords('')).toBe(0);
    expect(countWords('Hello world from PocketAgent')).toBe(4);
    expect(countWords('你好，世界！')).toBe(4);
    expect(countWords('深入理解 Transformer 注意力机制 2026')).toBe(11);
    expect(countWords('使用PyTorch实现Attention')).toBe(6);
    expect(countWords('日本語テスト LLM')).toBe(7);
  });

  it('canonicalizes Zhihu answer URL variants identically and strips share_code alongside utm_* params', () => {
    const variants = [
      'https://www.zhihu.com/question/12345678/answer/987654321?share_code=abc123&utm_psn=999#comments',
      'https://www.zhihu.com/answer/987654321/?utm_source=wechat&share_code=xyz',
      'http://zhihu.com/question/12345678/answer/987654321/',
      'https://m.zhihu.com/answer/987654321?utm_medium=social&share_code=foo',
      'https://m.zhihu.com/question/12345678/answer/987654321?utm_campaign=bar',
    ];
    for (const v of variants) {
      expect(canonicalizeClipUrl(v)).toBe('https://www.zhihu.com/answer/987654321');
    }

    // Zhuanlan articles and other URLs strip `share_code` alongside `utm_*`.
    expect(
      canonicalizeClipUrl('https://zhuanlan.zhihu.com/p/555666?share_code=deadbeef&utm_id=0&keep=1'),
    ).toBe('https://zhuanlan.zhihu.com/p/555666?keep=1');
  });

  it('emits structured YAML-escaped optional frontmatter fields and gates type: raw / ingested: false on noteType', () => {
    const resourceMd = buildClippedMarkdown({
      title: '精选开源工具: "vLLM" & SGLang\n第二行',
      sourceUrl: 'https://www.zhihu.com/answer/987654321',
      clippedAt: '2026-12-24T10:00:00.000Z',
      sourceTier: 'commentary',
      contentSha256: 'a'.repeat(64),
      extractor: 'import',
      noteType: 'resource',
      category: 'github-repos',
      collection: 'AI: 开源项目 "收藏"',
      itemType: 'answer',
      author: 'Lin: Wei',
      voteupCount: 1520,
      savedAt: '2026-12-23T08:00:00.000Z',
      repos: ['vllm-project/vllm', 'sgl-project/sglang'],
      missingImages: 2,
      tags: ['import/github-repos'],
      bodyMarkdown: 'Body content here.',
    });

    expect(resourceMd).toContain('type: resource');
    expect(resourceMd).not.toContain('type: raw');
    expect(resourceMd).not.toContain('ingested: false');
    expect(resourceMd).toContain('title: "精选开源工具: \\"vLLM\\" & SGLang 第二行"');
    expect(resourceMd).toContain('category: "github-repos"');
    expect(resourceMd).toContain('collection: "AI: 开源项目 \\"收藏\\""');
    expect(resourceMd).toContain('item_type: "answer"');
    expect(resourceMd).toContain('author: "Lin: Wei"');
    expect(resourceMd).toContain('voteup_count: 1520');
    expect(resourceMd).toContain('saved_at: "2026-12-23T08:00:00.000Z"');
    expect(resourceMd).toContain('repos:\n  - "vllm-project/vllm"\n  - "sgl-project/sglang"');
    expect(resourceMd).toContain('missing_images: 2');

    const rawMd = buildClippedMarkdown({
      title: 'Raw Note',
      sourceUrl: 'https://example.com/raw',
      clippedAt: '2026-12-24T10:00:00.000Z',
      sourceTier: 'primary',
      contentSha256: 'b'.repeat(64),
      extractor: 'import',
      noteType: 'raw',
      bodyMarkdown: 'Raw body.',
    });
    expect(rawMd).toContain('type: raw');
    expect(rawMd).toContain('ingested: false');
    expect(rawMd).not.toContain('missing_images:');
  });

  it('resolves relative /media/<key> images against imageBaseUrl and links against linkBaseUrl using a single shared resolver, emitting clear fallbacks on failed/unresolved images', () => {
    const bridgeHtml = [
      '<p class="zhihu-meta"><strong>Lin Wei</strong> · 420 votes</p>',
      '<p>Inline $E = mc^2$ and <span class="ztext-math" data-tex="\\alpha_i + \\beta_j"></span></p>',
      '<p><img src="/media/a1b2c3d4e5f60718293a4b5c6d7e8f90" alt="KV Cache"></p>',
      '<p><img src="/media/missing404key" alt="Missing Fig"></p>',
      '<p>Read <a href="/question/42/answer/99">related answer</a>.</p>',
    ].join('\n');

    const extracted = extractNonMathImagesFromHtml(
      bridgeHtml,
      'http://zhihu-bridge:8090/feeds/all.json',
    );
    expect(extracted).toEqual({
      urls: [
        'http://zhihu-bridge:8090/media/a1b2c3d4e5f60718293a4b5c6d7e8f90',
        'http://zhihu-bridge:8090/media/missing404key',
      ],
      unresolvedCount: 0,
    });

    const md = convertHtmlFragmentToMarkdown(bridgeHtml, {
      linkBaseUrl: 'https://www.zhihu.com/answer/1001',
      imageBaseUrl: 'http://zhihu-bridge:8090/feeds/all.json',
      imageReplacements: new Map([
        [
          'http://zhihu-bridge:8090/media/a1b2c3d4e5f60718293a4b5c6d7e8f90',
          '![[Assets/imports/deadbeef01234567.webp]]',
        ],
      ]),
      failedImageUrls: new Set(['http://zhihu-bridge:8090/media/missing404key']),
    });

    expect(md).toContain('$E = mc^2$');
    expect(md).toContain('$\\alpha_i + \\beta_j$');
    expect(md).toContain('![[Assets/imports/deadbeef01234567.webp]]');
    expect(md).toContain('*[Image unavailable: Missing Fig]*');
    expect(md).toContain('[related answer](https://www.zhihu.com/question/42/answer/99)');
    expect(md).not.toContain('zhihu.com/media/');
    expect(md).not.toContain('http://zhihu-bridge:8090/media/missing404key');

    // Relative /media/<key> with NO imageBaseUrl reports unresolvedCount and renders fallback (never fabricates zhihu.com/media/...).
    const noBaseExtracted = extractNonMathImagesFromHtml(bridgeHtml, undefined);
    expect(noBaseExtracted).toEqual({ urls: [], unresolvedCount: 2 });
    const noBaseMd = convertHtmlFragmentToMarkdown(bridgeHtml, {
      linkBaseUrl: 'https://www.zhihu.com/answer/1001',
      imageBaseUrl: undefined,
    });
    expect(noBaseMd).toContain('*[Image unavailable: KV Cache]*');
    expect(noBaseMd).toContain('*[Image unavailable: Missing Fig]*');
    expect(noBaseMd).not.toContain('zhihu.com/media/');
  });
});
