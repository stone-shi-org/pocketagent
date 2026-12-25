import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MCP_SCOPES,
  MaterializeVaultImportsResponse,
  VaultHealthResponse,
  VaultImportJobProgressResponse,
  type ListVaultImportsResponse,
  type NoteVaultInfo,
  type VaultKnowledgeSource,
} from '@pocketagent/protocol';
import { openDatabase } from '../src/db/index.js';
import type { InternalApiClient } from '../src/mcp-server/internal-api.js';
import { isAllowedProvisionRoute } from '../src/mcp-server/tools.js';
import {
  SafeFetchError,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../src/net/safe-fetch.js';
import {
  GithubRepoMetadataEnricher,
  extractGithubRepos,
  mergeGithubCatalogMarkdown,
} from '../src/notes/github-catalog.js';
import {
  ImportMediaError,
  detectAllowedImageFormat,
  downloadImportImages,
  formatImportImageEmbed,
  resolveImportMediaDir,
} from '../src/notes/import-media.js';
import { authHeaders, createTestApp, TEST_TOKEN, waitFor, type TestApp } from './helpers.js';

/**
 * PA-342 (Knowledge Import, Phase 3): Comprehensive tests covering:
 * - Local image downloader: MIME/magic-byte validation, per-image byte cap,
 *   per-note count cap, bounded concurrency, strict same-origin bearer auth
 *   (no cross-origin token leaks), SHA-256 content-addressed dedup, `.obsidian/app.json`
 *   `attachmentFolderPath` & linkStyle (`![[...]]` vs Markdown links), protected
 *   folder refusal (`.obsidian/`, `.annotations/`, `.git/`, `.pocketagent-notes/`),
 *   and partial image failure handling (`missing_images: N`).
 * - Category routing: `raw` categories emit `type: raw` + `ingested: false` and
 *   appear in `GET /api/notes/vaults/:id/health` `uningestedRaw`; `resource` and
 *   `reading` categories do NOT appear in `uningestedRaw`.
 * - Batch materialization: writes multiple notes, clears `raw_html` in SQLite,
 *   records `doc_file_versions`, refreshes `NotesLinkIndexService`, never holds
 *   `withVaultWriteLock` across network I/O (image downloads or GitHub API),
 *   produces ONE scoped git commit per batch chunk, enforces one active job per
 *   vault (`409 job_already_running`), and logs zero item content.
 * - GitHub repo catalog: extracts canonical `owner/repo` filtering non-repo routes,
 *   writes `repos:` frontmatter on the single note per answer, caches API metadata,
 *   updates `<category.folder>/index.md` cleanly without duplicates, and degrades
 *   gracefully when rate-limited or offline.
 * - Auth boundaries: cookie + CSRF & bound Hub `pah_` allowed; unauth, bad CSRF,
 *   `pam_`/`pan_`/`phm_`/`pax_`/master, in-process MCP principal, and
 *   `isAllowedProvisionRoute` refused.
 */

const TEST_ENC_KEY_B64 = Buffer.alloc(32, 0x42).toString('base64');

// Valid minimal image byte fixtures matching real magic bytes.
const VALID_PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload-alpha'),
]);
const VALID_WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP'),
  Buffer.from('VP8 fake-webp-payload-beta'),
]);
const VALID_JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('fake-jpeg-payload-gamma'),
]);
const VALID_GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00fake-gif-payload');

function makeSafeResponse(
  url: string,
  body: Buffer | string,
  opts: { status?: number; contentType?: string; headers?: Record<string, string> } = {},
): SafeFetchResponse {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  const ct = opts.contentType ?? 'application/octet-stream';
  return {
    url,
    finalUrl: url,
    status: opts.status ?? 200,
    statusText: (opts.status ?? 200) === 200 ? 'OK' : 'Error',
    headers: { 'content-type': ct, ...(opts.headers ?? {}) },
    contentType: ct.split(';')[0]!.trim().toLowerCase(),
    body: buf,
    pinnedAddress: '93.184.216.34',
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Materializer Tester',
      GIT_AUTHOR_EMAIL: 'tester@example.com',
      GIT_COMMITTER_NAME: 'Materializer Tester',
      GIT_COMMITTER_EMAIL: 'tester@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function createVault(
  t: TestApp,
  name: string,
  knowledgePatch?: Record<string, unknown>,
): Promise<NoteVaultInfo> {
  const rootsDir = fs.realpathSync(fs.mkdtempSync(path.join(t.workspaceRoot, 'mat-vaults-')));
  const createRes = await t.app.inject({
    method: 'POST',
    url: '/api/notes/vaults',
    headers: authHeaders(t.cookie),
    payload: {
      mode: 'new',
      name,
      parentDir: rootsDir,
      folderName: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    },
  });
  expect(createRes.statusCode, createRes.body).toBe(201);
  const vault = createRes.json<NoteVaultInfo>();

  if (knowledgePatch) {
    const patchRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
      payload: {
        baseVersion: null,
        patch: { knowledge: knowledgePatch },
      },
    });
    expect(patchRes.statusCode, patchRes.body).toBe(200);
  }
  return vault;
}

describe('PA-342: Local image downloader & path safety unit tests', () => {
  it('validates strict image magic bytes and MIME types while rejecting SVG/HTML/spoofed payloads', () => {
    expect(detectAllowedImageFormat(VALID_PNG_BYTES, 'image/png')).toEqual({
      mime: 'image/png',
      ext: 'png',
    });
    expect(detectAllowedImageFormat(VALID_WEBP_BYTES, 'image/webp; charset=binary')).toEqual({
      mime: 'image/webp',
      ext: 'webp',
    });
    expect(detectAllowedImageFormat(VALID_JPEG_BYTES, 'image/jpeg')).toEqual({
      mime: 'image/jpeg',
      ext: 'jpg',
    });
    expect(detectAllowedImageFormat(VALID_GIF_BYTES, 'image/gif')).toEqual({
      mime: 'image/gif',
      ext: 'gif',
    });
    expect(detectAllowedImageFormat(VALID_WEBP_BYTES, 'application/octet-stream')).toEqual({
      mime: 'image/webp',
      ext: 'webp',
    });

    // Reject SVG, HTML, JSON, spoofed PNG header with text/html MIME, and garbage bytes.
    expect(detectAllowedImageFormat(Buffer.from('<svg></svg>'), 'image/svg+xml')).toBeNull();
    expect(detectAllowedImageFormat(Buffer.from('<html>oops</html>'), 'image/png')).toBeNull();
    expect(detectAllowedImageFormat(VALID_PNG_BYTES, 'text/html')).toBeNull();
    expect(detectAllowedImageFormat(VALID_PNG_BYTES, 'image/svg+xml')).toBeNull();
    expect(detectAllowedImageFormat(Buffer.from('{"error":"no"}'), 'application/json')).toBeNull();
    expect(detectAllowedImageFormat(Buffer.alloc(0), 'image/png')).toBeNull();
  });

  it('resolves attachmentFolderPath modes and strictly refuses protected/hidden/traversal folders', () => {
    expect(resolveImportMediaDir('', 'raw')).toBe('imports');
    expect(resolveImportMediaDir('/', 'raw')).toBe('imports');
    expect(resolveImportMediaDir('.', 'raw')).toBe('raw/imports');
    expect(resolveImportMediaDir('./media', 'archive/reading')).toBe('archive/reading/media/imports');
    expect(resolveImportMediaDir('assets/images', 'raw')).toBe('assets/images/imports');

    for (const forbidden of [
      '.obsidian',
      '.obsidian/media',
      '.annotations',
      '.annotations/img',
      '.git',
      '.git/objects',
      '.pocketagent-notes',
      '.pocketagent-notes/img',
      '.hidden/dir',
      '../escape',
      'assets/../escape',
      'CON',
    ]) {
      expect(() => resolveImportMediaDir(forbidden, 'raw'), `should reject "${forbidden}"`).toThrow(
        ImportMediaError,
      );
    }
  });

  it('formats embeds according to .obsidian/app.json linkStyle and linkFormat', () => {
    expect(
      formatImportImageEmbed({
        relPath: 'assets/imports/0123456789abcdef.webp',
        noteDir: 'raw',
        linkStyle: 'wikilink',
        linkFormat: 'shortest',
      }),
    ).toBe('![[0123456789abcdef.webp]]');

    expect(
      formatImportImageEmbed({
        relPath: 'assets/imports/0123456789abcdef.webp',
        noteDir: 'raw',
        linkStyle: 'wikilink',
        linkFormat: 'absolute',
      }),
    ).toBe('![[assets/imports/0123456789abcdef.webp]]');

    expect(
      formatImportImageEmbed({
        relPath: 'assets/imports/0123456789abcdef.webp',
        noteDir: 'raw',
        linkStyle: 'markdown',
        linkFormat: 'relative',
      }),
    ).toBe('![0123456789abcdef.webp](../assets/imports/0123456789abcdef.webp)');
  });

  it('enforces bounded concurrency, byte/count caps, strict same-origin bearer auth, and graceful partial failures', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const seenRequests: Array<{ url: string; auth: string | undefined; trustedOrigins?: ReadonlySet<string> }> = [];

    const oversizedBuf = Buffer.concat([VALID_PNG_BYTES, Buffer.alloc(4096, 0x11)]);

    const fakeFetch = async (url: string, opts?: SafeFetchOptions): Promise<SafeFetchResponse> => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      seenRequests.push({
        url,
        auth: opts?.headers?.authorization,
        trustedOrigins: opts?.trustedOrigins,
      });
      await new Promise((r) => setTimeout(r, 15));
      try {
        if (url.includes('bridge-ok-1')) {
          return makeSafeResponse(url, VALID_WEBP_BYTES, { contentType: 'image/webp' });
        }
        if (url.includes('cdn-ok-2')) {
          return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
        }
        if (url.includes('oversized')) {
          return makeSafeResponse(url, oversizedBuf, { contentType: 'image/png' });
        }
        if (url.includes('bad-svg')) {
          return makeSafeResponse(url, '<svg></svg>', { contentType: 'image/svg+xml' });
        }
        if (url.includes('not-found')) {
          return makeSafeResponse(url, 'missing', { status: 404, contentType: 'text/plain' });
        }
        throw new SafeFetchError('network_error', 'connection reset');
      } finally {
        inFlight--;
      }
    };

    const res = await downloadImportImages(
      [
        'http://zhihu-bridge:8090/media/bridge-ok-1.webp',
        'https://pic1.zhimg.com/cdn-ok-2.png',
        'http://zhihu-bridge:8091/media/diff-port-not-found.png', // different port -> NO bearer token!
        'https://cdn.example.com/oversized.png',
        'https://cdn.example.com/bad-svg.svg',
        'https://cdn.example.com/capped-out-6.png', // exceeds maxImagesPerNote: 5
      ],
      {
        safeFetchImpl: fakeFetch,
        trustedOrigins: ['http://zhihu-bridge:8090'],
        sourceInitialOrigin: 'http://zhihu-bridge:8090/feeds/all.json',
        bearerToken: 'secret-bridge-token',
        concurrency: 2,
        maxBytes: 2048,
        maxImagesPerNote: 5,
      },
    );

    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(res.downloaded).toHaveLength(2);
    expect(res.missingImages).toBe(4); // diff-port 404 + oversized + bad-svg + capped-out

    // Bearer token MUST be attached ONLY for exact `http://zhihu-bridge:8090` origin!
    const bridgeReq = seenRequests.find((r) => r.url.includes('bridge-ok-1'));
    const cdnReq = seenRequests.find((r) => r.url.includes('cdn-ok-2'));
    const diffPortReq = seenRequests.find((r) => r.url.includes('diff-port'));
    expect(bridgeReq?.auth).toBe('Bearer secret-bridge-token');
    expect(bridgeReq?.trustedOrigins?.has('http://zhihu-bridge:8090')).toBe(true);
    expect(cdnReq?.auth).toBeUndefined();
    expect(diffPortReq?.auth).toBeUndefined();
    // 6th URL was capped out without hitting the network.
    expect(seenRequests.some((r) => r.url.includes('capped-out-6'))).toBe(false);
  });
});

describe('PA-342: GitHub repo extraction, cached enricher & catalog index merger unit tests', () => {
  it('deterministically extracts canonical owner/repo pairs and filters non-repo GitHub routes', () => {
    const repos = extractGithubRepos({
      outboundUrls: [
        'https://github.com/vllm-project/vllm',
        'https://github.com/VLLM-PROJECT/vllm/blob/main/README.md', // duplicate case-insensitively
        'https://www.github.com/sgl-project/sglang.git',
        'https://github.com/topics/llm',
        'https://github.com/settings/tokens',
        'https://github.com/sponsors/octocat',
        'https://github.com/orgs/openai/repositories',
        'https://github.com/explore',
        'https://github.com/trending/python',
        'https://github.com/only-owner',
      ],
      bodyMarkdown: 'Also check https://github.com/ggerganov/llama.cpp/releases/tag/b1234 and https://github.com/features/actions.',
    });

    expect(repos).toEqual([
      'vllm-project/vllm',
      'sgl-project/sglang',
      'ggerganov/llama.cpp',
    ]);
  });

  it('caches GitHub API metadata in SQLite + memory and falls back gracefully on rate limit / offline errors', async () => {
    const db = openDatabase(':memory:');
    try {
      const apiCalls: string[] = [];
      const enricher = new GithubRepoMetadataEnricher({
        db,
        safeFetchImpl: async (url) => {
          apiCalls.push(url);
          if (url.endsWith('/vllm-project/vllm')) {
            return makeSafeResponse(
              url,
              JSON.stringify({
                full_name: 'vllm-project/vllm',
                description: 'High-throughput LLM serving engine',
                stargazers_count: 42100,
                language: 'Python',
                html_url: 'https://github.com/vllm-project/vllm',
              }),
              { contentType: 'application/json' },
            );
          }
          if (url.endsWith('/rate/limited')) {
            return makeSafeResponse(url, JSON.stringify({ message: 'API rate limit exceeded' }), {
              status: 403,
              contentType: 'application/json',
              headers: { 'x-ratelimit-remaining': '0' },
            });
          }
          throw new SafeFetchError('network_error', 'offline');
        },
      });

      const first = await enricher.enrichRepo('vllm-project/vllm');
      expect(first).toEqual({
        fullName: 'vllm-project/vllm',
        description: 'High-throughput LLM serving engine',
        stars: 42100,
        language: 'Python',
        htmlUrl: 'https://github.com/vllm-project/vllm',
        enriched: true,
      });
      expect(apiCalls).toHaveLength(1);

      // Second lookup hits in-memory cache (0 network calls).
      const second = await enricher.enrichRepo('VLLM-Project/vllm');
      expect(second.stars).toBe(42100);
      expect(apiCalls).toHaveLength(1);

      // A fresh enricher instance sharing the same SQLite DB hits `note_github_repo_cache` (0 network calls).
      const secondEnricher = new GithubRepoMetadataEnricher({
        db,
        safeFetchImpl: async () => {
          throw new Error('should not fetch when SQLite cache is warm');
        },
      });
      const fromSqlite = await secondEnricher.enrichRepo('vllm-project/vllm');
      expect(fromSqlite.stars).toBe(42100);
      expect(fromSqlite.language).toBe('Python');

      // Rate limit trips cooldown so subsequent repos immediately degrade to link-only without network wait.
      const rl = await enricher.enrichRepo('rate/limited');
      expect(rl).toEqual({
        fullName: 'rate/limited',
        description: '',
        stars: null,
        language: '',
        htmlUrl: 'https://github.com/rate/limited',
        enriched: false,
      });
      const countAfterRateLimit = apiCalls.length;
      const skippedDueToCooldown = await enricher.enrichRepo('another/repo');
      expect(skippedDueToCooldown.enriched).toBe(false);
      expect(apiCalls.length).toBe(countAfterRateLimit);
    } finally {
      db.close();
    }
  });

  it('merges catalog rows cleanly without duplicates, updates blank metadata when enriched, and honors wikilink vs markdown links', () => {
    const first = mergeGithubCatalogMarkdown(
      null,
      [
        {
          repo: {
            fullName: 'vllm-project/vllm',
            description: '',
            stars: null,
            language: '',
            htmlUrl: 'https://github.com/vllm-project/vllm',
            enriched: false,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-answer-1.md',
          sourceNoteTitle: 'Answer 1',
          addedDate: '2026-12-24',
        },
      ],
      {
        categoryId: 'github-repos',
        categoryLabel: 'GitHub Repos',
        catalogDir: 'resources/github-repos',
        linkStyle: 'wikilink',
        linkFormat: 'shortest',
      },
    );
    expect(first.changed).toBe(true);
    expect(first.totalRows).toBe(1);
    expect(first.markdown).toContain('type: resource');
    expect(first.markdown).not.toContain('type: raw');
    expect(first.markdown).toContain(
      '| [vllm-project/vllm](https://github.com/vllm-project/vllm) |  |  |  | [[2026-12-24-answer-1]] | 2026-12-24 |',
    );

    // Re-running with enriched metadata + second recommending note updates existing row WITHOUT duplicating!
    const second = mergeGithubCatalogMarkdown(
      first.markdown,
      [
        {
          repo: {
            fullName: 'vllm-project/vllm',
            description: 'Fast | scalable serving',
            stars: 42100,
            language: 'Python',
            htmlUrl: 'https://github.com/vllm-project/vllm',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-answer-2.md',
          sourceNoteTitle: 'Answer 2',
          addedDate: '2026-12-24',
        },
      ],
      {
        categoryId: 'github-repos',
        categoryLabel: 'GitHub Repos',
        catalogDir: 'resources/github-repos',
        linkStyle: 'wikilink',
        linkFormat: 'shortest',
      },
    );
    expect(second.totalRows).toBe(1);
    expect(second.markdown).toContain('Fast \\| scalable serving');
    expect(second.markdown).toContain('42,100');
    expect(second.markdown).toContain('[[2026-12-24-answer-1]], [[2026-12-24-answer-2]]');

    // Markdown link style mode formats relative Markdown links.
    const mdStyle = mergeGithubCatalogMarkdown(
      null,
      [
        {
          repo: {
            fullName: 'sgl-project/sglang',
            description: 'Structured generation',
            stars: 9500,
            language: 'Python',
            htmlUrl: 'https://github.com/sgl-project/sglang',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-sglang.md',
          sourceNoteTitle: 'SGLang 推荐',
          addedDate: '2026-12-24',
        },
      ],
      {
        categoryId: 'github-repos',
        categoryLabel: 'GitHub Repos',
        catalogDir: 'resources/github-repos',
        linkStyle: 'markdown',
        linkFormat: 'relative',
      },
    );
    expect(mdStyle.markdown).toContain('[SGLang 推荐](2026-12-24-sglang.md)');
  });

  it('preserves short rows, non-repo rows, duplicate rows, extra columns, custom alignments, and hand-edited text above/below the table verbatim (Finding 3)', () => {
    const handEdited = [
      '---',
      'type: resource',
      'title: "My Curated GitHub Picks"',
      'custom_prop: keep-me',
      '---',
      '',
      '# My Curated GitHub Picks',
      '',
      '> [!tip] Hand-written intro note above the table.',
      '',
      '| Repo | Description | Stars | Language | Source Note | Added | Status | My Notes |',
      '| --- | --- | ---: | --- | --- | --- | :---: | --- |',
      '| short row | only 2 cols |',
      '| [HuggingFace](https://huggingface.co/spaces/foo) | model hub | - | - | [[hf-note]] | 2026-12-01 | trying | keep this non-repo row |',
      '| [vllm-project/vllm](https://github.com/vllm-project/vllm) |  |  |  | [[ans-1]] | 2026-12-01 | prod | pinned extra col |',
      '| [vllm-project/vllm](https://github.com/vllm-project/vllm) | manual duplicate row | 99 | Py | [[dup-note]] | 2026-12-02 | archive | never delete dup |',
      '| [untouched/repo](https://github.com/untouched/repo) | Already curated | 500 | Rust | [[old]] | 2026-11-15 | done | verbatim untouched |',
      '',
      '## Personal Notes Below Table',
      '- Remember to benchmark tensor parallelism on 2x GPU.',
      '',
    ].join('\n');

    const merged = mergeGithubCatalogMarkdown(
      handEdited,
      [
        {
          repo: {
            fullName: 'vllm-project/vllm',
            description: 'High-throughput LLM serving',
            stars: 42100,
            language: 'Python',
            htmlUrl: 'https://github.com/vllm-project/vllm',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-ans-2.md',
          sourceNoteTitle: 'Answer 2',
          addedDate: '2026-12-24',
        },
        {
          repo: {
            fullName: 'sgl-project/sglang',
            description: 'Structured generation runtime',
            stars: 9500,
            language: 'Python',
            htmlUrl: 'https://github.com/sgl-project/sglang',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-ans-2.md',
          sourceNoteTitle: 'Answer 2',
          addedDate: '2026-12-24',
        },
      ],
      {
        categoryId: 'github-repos',
        categoryLabel: 'GitHub Repos',
        catalogDir: 'resources/github-repos',
        linkStyle: 'wikilink',
        linkFormat: 'shortest',
      },
    );

    expect(merged.changed).toBe(true);
    // Custom frontmatter, intro callout, header/alignments, and footer prose survive verbatim.
    expect(merged.markdown).toContain('custom_prop: keep-me');
    expect(merged.markdown).toContain('> [!tip] Hand-written intro note above the table.');
    expect(merged.markdown).toContain(
      '| Repo | Description | Stars | Language | Source Note | Added | Status | My Notes |',
    );
    expect(merged.markdown).toContain('| --- | --- | ---: | --- | --- | --- | :---: | --- |');
    expect(merged.markdown).toContain('## Personal Notes Below Table\n- Remember to benchmark tensor parallelism on 2x GPU.');

    // Short row, non-repo row, duplicate row, and untouched repo row survive verbatim!
    expect(merged.markdown).toContain('| short row | only 2 cols |');
    expect(merged.markdown).toContain(
      '| [HuggingFace](https://huggingface.co/spaces/foo) | model hub | - | - | [[hf-note]] | 2026-12-01 | trying | keep this non-repo row |',
    );
    expect(merged.markdown).toContain(
      '| [vllm-project/vllm](https://github.com/vllm-project/vllm) | manual duplicate row | 99 | Py | [[dup-note]] | 2026-12-02 | archive | never delete dup |',
    );
    expect(merged.markdown).toContain(
      '| [untouched/repo](https://github.com/untouched/repo) | Already curated | 500 | Rust | [[old]] | 2026-11-15 | done | verbatim untouched |',
    );

    // Recognised row updated in-place preserving its extra columns (`prod` & `pinned extra col`)!
    expect(merged.markdown).toContain(
      '| [vllm-project/vllm](https://github.com/vllm-project/vllm) | High-throughput LLM serving | 42,100 | Python | [[ans-1]], [[2026-12-24-ans-2]] | 2026-12-01 | prod | pinned extra col |',
    );

    // Newly appended row is padded to 8 columns matching the user's header!
    expect(merged.markdown).toContain(
      '| [sgl-project/sglang](https://github.com/sgl-project/sglang) | Structured generation runtime | 9,500 | Python | [[2026-12-24-ans-2]] | 2026-12-24 |  |  |',
    );

    // Idempotent second run produces zero diff (`changed: false`).
    const secondRun = mergeGithubCatalogMarkdown(
      merged.markdown,
      [
        {
          repo: {
            fullName: 'vllm-project/vllm',
            description: 'High-throughput LLM serving',
            stars: 42100,
            language: 'Python',
            htmlUrl: 'https://github.com/vllm-project/vllm',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-ans-2.md',
          sourceNoteTitle: 'Answer 2',
          addedDate: '2026-12-24',
        },
        {
          repo: {
            fullName: 'sgl-project/sglang',
            description: 'Structured generation runtime',
            stars: 9500,
            language: 'Python',
            htmlUrl: 'https://github.com/sgl-project/sglang',
            enriched: true,
          },
          sourceNoteRelPath: 'resources/github-repos/2026-12-24-ans-2.md',
          sourceNoteTitle: 'Answer 2',
          addedDate: '2026-12-24',
        },
      ],
      {
        categoryId: 'github-repos',
        categoryLabel: 'GitHub Repos',
        catalogDir: 'resources/github-repos',
        linkStyle: 'wikilink',
        linkFormat: 'shortest',
      },
    );
    expect(secondRun.changed).toBe(false);
    expect(secondRun.markdown).toBe(merged.markdown);
  });
});

describe('PA-342: End-to-end batch materializer routes, lock/git hygiene, health isolation, and auth boundaries', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.cleanup();
    }
  });

  async function waitForJobFinished(
    t: TestApp,
    vaultId: string,
    jobId: string,
  ): Promise<VaultImportJobProgressResponse> {
    let last: VaultImportJobProgressResponse | null = null;
    await waitFor(
      async () => {
        const res = await t.app.inject({
          method: 'GET',
          url: `/api/notes/vaults/${vaultId}/imports/jobs/${jobId}`,
          headers: authHeaders(t.cookie),
        });
        expect(res.statusCode, res.body).toBe(200);
        last = VaultImportJobProgressResponse.parse(res.json());
        return last.status !== 'running';
      },
      { timeout: 8000, interval: 25 },
    );
    return last!;
  }

  it('materializes approved items with LaTeX, deduplicated local images, CJK filenames, category routing (uningestedRaw isolation), GitHub catalog, lock hygiene, and chunked scoped git commits', async () => {
    const logChunks: string[] = [];
    const loggerStream = new PassThrough();
    loggerStream.on('data', (chunk: Buffer) => logChunks.push(chunk.toString('utf8')));

    const canaryTitle = '深入理解注意力机制_CANARY_NO_LOG';
    const imageFetchCalls: Array<{ url: string; auth: string | undefined; lockDepth: number }> = [];
    const githubFetchCalls: Array<{ url: string; lockDepth: number }> = [];
    let activeVaultLockDepth = 0;

    const t = await createTestApp(
      {
        POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64,
        POCKETAGENT_TRUSTED_FEED_ORIGINS: 'http://zhihu-bridge:8090',
      },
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
        notesImportMaterializerOptions: {
          now: () => new Date('2026-12-24T12:00:00.000Z'),
          safeFetchImpl: async (url, opts) => {
            if (url.startsWith('https://api.github.com/repos/')) {
              githubFetchCalls.push({ url, lockDepth: activeVaultLockDepth });
              if (url.endsWith('/vllm-project/vllm')) {
                return makeSafeResponse(
                  url,
                  JSON.stringify({
                    full_name: 'vllm-project/vllm',
                    description: 'Easy, fast, and cheap LLM serving',
                    stargazers_count: 42100,
                    language: 'Python',
                    html_url: 'https://github.com/vllm-project/vllm',
                  }),
                  { contentType: 'application/json' },
                );
              }
              // Simulate rate-limit/404 fallback for the second repo.
              return makeSafeResponse(url, JSON.stringify({ message: 'Not Found' }), {
                status: 404,
                contentType: 'application/json',
              });
            }

            imageFetchCalls.push({
              url,
              auth: opts?.headers?.authorization,
              lockDepth: activeVaultLockDepth,
            });
            if (url === 'http://zhihu-bridge:8090/media/shared-diagram.webp') {
              return makeSafeResponse(url, VALID_WEBP_BYTES, { contentType: 'image/webp' });
            }
            if (url === 'https://pic1.zhimg.com/v2-unique.png') {
              return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
            }
            if (url === 'https://pic1.zhimg.com/v2-broken.jpg') {
              return makeSafeResponse(url, 'not found', { status: 404, contentType: 'text/plain' });
            }
            throw new SafeFetchError('network_error', `Unexpected URL ${url}`);
          },
        },
      },
    );
    apps.push(t);

    // Wrap `notesSync.withVaultWriteLock` to prove ZERO network I/O runs while holding the vault lock!
    const origWithLock = t.context.notesSync.withVaultWriteLock.bind(t.context.notesSync);
    vi.spyOn(t.context.notesSync, 'withVaultWriteLock').mockImplementation(
      async (vaultId, fn, opts) =>
        origWithLock(
          vaultId,
          async (token) => {
            activeVaultLockDepth++;
            try {
              return await fn(token);
            } finally {
              activeVaultLockDepth--;
            }
          },
          opts,
        ),
    );

    const zhihuSource: VaultKnowledgeSource = {
      id: 'zhihu-all',
      name: 'Zhihu Bridge',
      kind: 'json_feed',
      urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
      tier: 'vip',
      authority: 'commentary',
      maxItemsPerFetch: 50,
      enabled: true,
    };

    const vault = await createVault(t, 'Import Materializer Vault', {
      enabled: true,
      sources: [zhihuSource],
    });

    // Store encrypted bearer token for `zhihu-all`.
    const secretRes = await t.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu-all/secret`,
      headers: authHeaders(t.cookie),
      payload: { token: 'zhihu-bridge-bearer-999' },
    });
    expect(secretRes.statusCode).toBe(200);

    // Configure read-only `.obsidian/app.json` with custom `attachmentFolderPath: "assets"`.
    fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, '.obsidian', 'app.json'),
      JSON.stringify({ attachmentFolderPath: 'assets', useMarkdownLinks: false, newLinkFormat: 'shortest' }),
      'utf8',
    );

    // Initialize a local git repo and place an unrelated untracked file to prove scoped commits!
    git(vault.path, ['init', '-b', 'main']);
    git(vault.path, ['add', '.pocketagent-notes/vault.json']);
    git(vault.path, ['commit', '-m', 'initial vault config']);
    const initialCommitCount = Number(git(vault.path, ['rev-list', '--count', 'HEAD']));
    fs.writeFileSync(path.join(vault.path, 'unrelated-draft.md'), '# Unrelated Draft\n', 'utf8');

    // Push 6 items into the SQLite triage queue:
    // 1. knowledge (raw, downloadImages=true) with LaTeX (ztext-math + ee_img), bridge image, cross-origin image, and 1 broken image
    // 2. reading (reading, downloadImages=true) sharing the EXACT SAME bridge image (tests SHA-256 dedup!)
    // 3. github-repos (resource, extractGithubRepos=true, downloadImages=false) with 2 GitHub repos + non-repo routes
    // 4. github-repos (resource, extractGithubRepos=true) referencing 1 overlapping repo (`vllm-project/vllm`) to test catalog dedup!
    // 5. knowledge (raw) — 5th approved item to test chunking (`batchSize: 3` -> 2 commits!)
    // 6. pending item (MUST NOT be materialized!)
    const pushRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        sourceId: 'zhihu-all',
        items: [
          {
            id: 'ans-1',
            url: 'https://www.zhihu.com/question/100/answer/1001?share_code=abc&utm_source=x',
            title: canaryTitle,
            authors: [{ name: '张三' }],
            date_published: '2026-12-20T09:00:00.000Z',
            content_html: [
              '<p>公式 <span class="ztext-math" data-tex="E = mc^2"></span> 和 <img eeimg="1" class="ee_img" alt="a + b" src="https://www.zhihu.com/equation?tex=a%2Bb"></p>',
              '<p><img src="data:image/svg+xml,placeholder" data-original="http://zhihu-bridge:8090/media/shared-diagram.webp" alt="Shared"></p>',
              '<p><img src="data:image/gif;base64,x" data-actualsrc="https://pic1.zhimg.com/v2-unique.png" alt="Unique"></p>',
              '<p><img src="https://pic1.zhimg.com/v2-broken.jpg" alt="Broken"></p>',
            ].join('\n'),
            _bridge: { collectionName: 'AI Systems', itemType: 'answer', voteupCount: 888 },
          },
          {
            id: 'ans-2',
            url: 'https://www.zhihu.com/answer/1002',
            title: '长文深度思考与随笔',
            authors: [{ name: '李四' }],
            date_published: '2026-12-21T10:00:00.000Z',
            content_html:
              '<p>复用了同一张架构图 <img src="http://zhihu-bridge:8090/media/shared-diagram.webp" alt="Shared Again"></p>',
            _bridge: { collectionName: 'Reading List', itemType: 'article', voteupCount: 120 },
          },
          {
            id: 'ans-3',
            url: 'https://www.zhihu.com/question/200/answer/1003',
            title: '2026年值得关注的开源LLM推理框架',
            authors: [{ name: '王五' }],
            date_published: '2026-12-22T11:00:00.000Z',
            content_html: [
              '<p>推荐 <a href="https://github.com/vllm-project/vllm">vLLM</a> 和 <a href="https://github.com/sgl-project/sglang/tree/main">SGLang</a>。</p>',
              '<p>顺便看下 <a href="https://github.com/topics/llm">Topics</a> 和 <a href="https://github.com/settings/profile">Settings</a>。</p>',
              '<p><img src="http://zhihu-bridge:8090/media/should-not-download.webp"></p>', // downloadImages is false for github-repos!
            ].join('\n'),
            _bridge: { collectionName: 'Open Source', itemType: 'answer', voteupCount: 2048 },
          },
          {
            id: 'ans-4',
            url: 'https://www.zhihu.com/answer/1004',
            title: 'vLLM 生产部署实践',
            authors: [{ name: '赵六' }],
            date_published: '2026-12-23T11:00:00.000Z',
            content_html: '<p>再次推荐 <a href="https://github.com/vllm-project/vllm/releases">vLLM</a>！</p>',
            _bridge: { collectionName: 'Open Source', itemType: 'answer', voteupCount: 350 },
          },
          {
            id: 'ans-5',
            url: 'https://www.zhihu.com/answer/1005',
            title: 'FlashAttention-3 原理速记',
            date_published: '2026-12-24T08:00:00.000Z',
            content_html: '<p>Warp specialization reduces synchronization overhead.</p>',
            _bridge: { collectionName: 'AI Systems', itemType: 'answer', voteupCount: 500 },
          },
          {
            id: 'ans-6-pending',
            url: 'https://www.zhihu.com/answer/1006',
            title: 'Still Pending Item',
            content_html: '<p>Should stay pending and untouched.</p>',
          },
        ],
      },
    });
    expect(pushRes.statusCode, pushRes.body).toBe(200);

    // Fetch inserted IDs and approve items 1..5 into their respective categories.
    const listBefore = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    const idByExt = new Map(listBefore.items.map((i) => [i.externalId, i.id]));

    const approveCategory = async (extIds: string[], category: string): Promise<void> => {
      const r = await t.app.inject({
        method: 'PATCH',
        url: `/api/notes/vaults/${vault.id}/imports/batch`,
        headers: authHeaders(t.cookie),
        payload: {
          ids: extIds.map((e) => idByExt.get(e)!),
          status: 'approved',
          chosenCategory: category,
        },
      });
      expect(r.statusCode, r.body).toBe(200);
    };

    await approveCategory(['ans-1', 'ans-5'], 'knowledge');
    await approveCategory(['ans-2'], 'reading');
    await approveCategory(['ans-3', 'ans-4'], 'github-repos');

    // Trigger materialization with `batchSize: 3` (5 approved items -> 2 chunks -> 2 scoped commits).
    const startRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: { batchSize: 3 },
    });
    expect(startRes.statusCode, startRes.body).toBe(202);
    const started = MaterializeVaultImportsResponse.parse(startRes.json());
    expect(started.total).toBe(5);
    expect(started.status).toBe('running');

    const progress = await waitForJobFinished(t, vault.id, started.jobId);
    expect(progress.status).toBe('completed');
    expect(progress.total).toBe(5);
    expect(progress.processed).toBe(5);
    expect(progress.succeeded).toBe(5);
    expect(progress.failed).toBe(0);
    expect(progress.errors).toEqual([]);
    expect(progress.landedPaths).toHaveLength(5);
    expect(progress.downloadedImages).toBe(2); // shared-diagram.webp + v2-unique.png
    expect(progress.reusedImages).toBe(1); // ans-2 reused shared-diagram.webp via SHA-256!
    expect(progress.missingImages).toBe(1); // v2-broken.jpg
    expect(progress.commitShas).toHaveLength(2); // chunk 1 (3 notes) + chunk 2 (2 notes)

    // 1. Verify ZERO network calls ever ran while holding `withVaultWriteLock`!
    expect(imageFetchCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of imageFetchCalls) {
      expect(call.lockDepth, `image fetch ${call.url} ran under vault lock!`).toBe(0);
    }
    expect(githubFetchCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of githubFetchCalls) {
      expect(call.lockDepth, `GitHub API fetch ${call.url} ran under vault lock!`).toBe(0);
    }

    // 2. Verify math images (`zhihu.com/equation`) and `downloadImages: false` images were NEVER fetched!
    expect(imageFetchCalls.some((c) => c.url.includes('zhihu.com/equation'))).toBe(false);
    expect(imageFetchCalls.some((c) => c.url.includes('should-not-download'))).toBe(false);

    // 3. Verify bearer token was attached ONLY for `http://zhihu-bridge:8090`, NEVER cross-origin!
    const bridgeCalls = imageFetchCalls.filter((c) => c.url.startsWith('http://zhihu-bridge:8090/'));
    const cdnCalls = imageFetchCalls.filter((c) => c.url.startsWith('https://pic1.zhimg.com/'));
    expect(bridgeCalls.length).toBeGreaterThan(0);
    for (const c of bridgeCalls) {
      expect(c.auth).toBe('Bearer zhihu-bridge-bearer-999');
    }
    expect(cdnCalls.length).toBeGreaterThan(0);
    for (const c of cdnCalls) {
      expect(c.auth).toBeUndefined();
    }

    // 4. Verify SHA-256 content-addressed images under `.obsidian/app.json` `assets/imports/`.
    const sharedHash16 = crypto.createHash('sha256').update(VALID_WEBP_BYTES).digest('hex').slice(0, 16);
    const uniqueHash16 = crypto.createHash('sha256').update(VALID_PNG_BYTES).digest('hex').slice(0, 16);
    const importsMediaDir = path.join(vault.path, 'assets', 'imports');
    expect(fs.readdirSync(importsMediaDir).sort()).toEqual(
      [`${sharedHash16}.webp`, `${uniqueHash16}.png`].sort(),
    );

    // 5. Inspect landed Markdown notes (CJK filename, LaTeX, embeds, missing_images, frontmatter).
    const ans1Path = progress.landedPaths.find((p) => p.startsWith('raw/2026-12-20-'))!;
    expect(ans1Path).toContain('深入理解注意力机制');
    const ans1Md = fs.readFileSync(path.join(vault.path, ans1Path), 'utf8');
    expect(ans1Md).toContain('type: raw');
    expect(ans1Md).toContain('ingested: false');
    expect(ans1Md).toContain('source_url: "https://www.zhihu.com/answer/1001"');
    expect(ans1Md).toContain('category: "knowledge"');
    expect(ans1Md).toContain('collection: "AI Systems"');
    expect(ans1Md).toContain('author: "张三"');
    expect(ans1Md).toContain('voteup_count: 888');
    expect(ans1Md).toContain('missing_images: 1');
    expect(ans1Md).toContain('$E = mc^2$');
    expect(ans1Md).toContain('$a + b$');
    expect(ans1Md).toContain(`![[${sharedHash16}.webp]]`);
    expect(ans1Md).toContain(`![[${uniqueHash16}.png]]`);

    // Reading note reuses the exact same `![[<sharedHash16>.webp]]` and has `type: reading` (NO `ingested: false`).
    const ans2Path = progress.landedPaths.find((p) => p.startsWith('archive/reading/'))!;
    const ans2Md = fs.readFileSync(path.join(vault.path, ans2Path), 'utf8');
    expect(ans2Md).toContain('type: reading');
    expect(ans2Md).not.toContain('type: raw');
    expect(ans2Md).not.toContain('ingested: false');
    expect(ans2Md).toContain(`![[${sharedHash16}.webp]]`);

    // GitHub repos note: ONE note per answer with `repos:` YAML frontmatter, `type: resource`.
    const ans3Path = progress.landedPaths.find((p) => p.startsWith('resources/github-repos/2026-12-22-'))!;
    const ans4Path = progress.landedPaths.find((p) => p.startsWith('resources/github-repos/2026-12-23-'))!;
    const ans3Md = fs.readFileSync(path.join(vault.path, ans3Path), 'utf8');
    const ans3Frontmatter = ans3Md.split('\n---\n')[0]!;
    expect(ans3Frontmatter).toContain('type: resource');
    expect(ans3Frontmatter).not.toContain('type: raw');
    expect(ans3Frontmatter).not.toContain('ingested: false');
    expect(ans3Frontmatter).toContain('repos:\n  - "vllm-project/vllm"\n  - "sgl-project/sglang"');
    expect(ans3Frontmatter).not.toContain('topics/llm');
    expect(ans3Frontmatter).not.toContain('settings/profile');

    // 6. Verify `<category.folder>/index.md` catalog is deduplicated across ans-3 and ans-4!
    const catalogPath = path.join(vault.path, 'resources/github-repos/index.md');
    expect(fs.existsSync(catalogPath)).toBe(true);
    const catalogMd = fs.readFileSync(catalogPath, 'utf8');
    expect(catalogMd).toContain('| Repo | Description | Stars | Language | Source Note | Added |');
    expect(catalogMd).not.toContain('topics/llm');
    expect(catalogMd).not.toContain('settings/profile');
    // `vllm-project/vllm` appears ONCE as a table row linking back to BOTH ans-3 and ans-4!
    const vllmRowMatches = catalogMd.match(/^\| \[vllm-project\/vllm\]/gm) ?? [];
    expect(vllmRowMatches).toHaveLength(1);
    expect(catalogMd).toContain('42,100');
    expect(catalogMd).toContain('Python');
    expect(catalogMd).toContain(`[[${path.posix.basename(ans3Path, '.md')}]]`);
    expect(catalogMd).toContain(`[[${path.posix.basename(ans4Path, '.md')}]]`);
    // `sgl-project/sglang` degraded gracefully (404 fallback) to link-only row!
    expect(catalogMd).toContain('[sgl-project/sglang](https://github.com/sgl-project/sglang)');

    // 7. Verify `GET /api/notes/vaults/:id/health` `uningestedRaw` contains ONLY `raw` category notes!
    const healthRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/health`,
      headers: authHeaders(t.cookie),
    });
    expect(healthRes.statusCode, healthRes.body).toBe(200);
    const health = VaultHealthResponse.parse(healthRes.json());
    const uningestedPaths = health.uningestedRaw.map((item) => item.path).sort();
    const ans5Path = progress.landedPaths.find((p) => p.startsWith('raw/2026-12-24-'))!;
    expect(uningestedPaths).toEqual([ans1Path, ans5Path].sort());
    expect(uningestedPaths).not.toContain(ans2Path);
    expect(uningestedPaths).not.toContain(ans3Path);
    expect(uningestedPaths).not.toContain(ans4Path);
    expect(uningestedPaths).not.toContain('resources/github-repos/index.md');

    // 8. Verify SQLite cleared `raw_html`, marked `status = 'imported'`, populated `landed_path`,
    //    recorded `doc_file_versions`, and left the pending item untouched.
    const dbRows = t.db
      .prepare(
        `SELECT external_id, status, landed_path, raw_html
           FROM note_import_items
          WHERE vault_id = ?
          ORDER BY external_id ASC`,
      )
      .all(vault.id) as Array<{
      external_id: string;
      status: string;
      landed_path: string | null;
      raw_html: string | null;
    }>;
    for (const r of dbRows) {
      if (r.external_id === 'ans-6-pending') {
        expect(r.status).toBe('pending');
        expect(r.landed_path).toBeNull();
        expect(r.raw_html).toBeTruthy();
      } else {
        expect(r.status).toBe('imported');
        expect(r.landed_path).toBeTruthy();
        expect(r.raw_html).toBeNull();
      }
    }

    const versionCount = (
      t.db
        .prepare(`SELECT COUNT(*) AS cnt FROM doc_file_versions WHERE workspace_id = ?`)
        .get(vault.id) as { cnt: number }
    ).cnt;
    expect(versionCount).toBeGreaterThanOrEqual(6); // 5 landed notes + catalog index.md

    // 9. Verify git batching: 2 scoped commits (batchSize=3 for 5 notes) and unrelated file stays untracked!
    const finalCommitCount = Number(git(vault.path, ['rev-list', '--count', 'HEAD']));
    expect(finalCommitCount - initialCommitCount).toBe(2);
    const gitStatus = git(vault.path, ['status', '--short']);
    expect(gitStatus).toContain('?? unrelated-draft.md');
    expect(gitStatus).not.toContain('raw/');
    expect(gitStatus).not.toContain('resources/');
    expect(gitStatus).not.toContain('archive/');

    // 10. Privacy invariant: zero item titles, HTML, or bearer tokens in server logs!
    const logs = logChunks.join('');
    expect(logs).not.toContain(canaryTitle);
    expect(logs).not.toContain('zhihu-bridge-bearer-999');
  });

  it('enforces single active materialization job per vault (409) and handles empty materialize cleanly', async () => {
    let releaseFirstFetch: (() => void) | null = null;
    const fetchStarted = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    let allowFinish!: () => void;
    const finishGate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });

    const t = await createTestApp(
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
        notesImportMaterializerOptions: {
          safeFetchImpl: async (url) => {
            releaseFirstFetch?.();
            await finishGate;
            return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
          },
        },
      },
    );
    apps.push(t);

    const vault = await createVault(t, 'Concurrency Vault', { enabled: true });

    // Empty materialize returns 200 completed immediately.
    const emptyRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(emptyRes.statusCode).toBe(200);
    const emptyBody = MaterializeVaultImportsResponse.parse(emptyRes.json());
    expect(emptyBody.total).toBe(0);
    expect(emptyBody.status).toBe('completed');

    // Push & approve 1 item with an image so the job pauses on network fetch.
    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        items: [
          {
            id: 'slow-1',
            url: 'https://example.com/slow',
            title: 'Slow Image Note',
            content_html: '<p><img src="https://cdn.example.com/slow.png"></p>',
          },
        ],
      },
    });
    const list = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [list.items[0]!.id], status: 'approved', chosenCategory: 'knowledge' },
    });

    const firstStart = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(firstStart.statusCode).toBe(202);
    const job1 = MaterializeVaultImportsResponse.parse(firstStart.json());

    await fetchStarted;

    // Second concurrent materialize on the SAME vault -> 409 job_already_running!
    const conflict = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({
      error: { code: 'job_already_running', jobId: job1.jobId },
    });

    allowFinish();
    const done = await waitForJobFinished(t, vault.id, job1.jobId);
    expect(done.status).toBe('completed');
    expect(done.succeeded).toBe(1);
  });

  it('enforces strict auth boundaries on materialize & job status routes (cookie+CSRF & Hub pah_ only; refuses MCP/provision/other tokens)', async () => {
    const t = await createTestApp();
    apps.push(t);

    const vault = await createVault(t, 'Auth Materialize Vault', { enabled: true });
    const matUrl = `/api/notes/vaults/${vault.id}/imports/materialize`;
    const jobUrl = `/api/notes/vaults/${vault.id}/imports/jobs/mat_nonexistent`;

    // Excluded from `isAllowedProvisionRoute`.
    expect(isAllowedProvisionRoute('POST', matUrl)).toBe(false);
    expect(isAllowedProvisionRoute('GET', jobUrl)).toBe(false);

    // Unauthenticated -> 401.
    expect((await t.app.inject({ method: 'POST', url: matUrl, payload: {} })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: jobUrl })).statusCode).toBe(401);

    // Bad CSRF Origin on POST -> 403.
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: matUrl,
          headers: { cookie: t.cookie, origin: 'https://evil.example.com' },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);

    // Non-session / non-Hub bearer tokens -> 401.
    const pam = t.context.mcpTokens.mint('test-mcp', [...MCP_SCOPES]);
    const pan = t.context.notesMcpAttach.issue('sess-1', 'Auth Materialize Vault');
    const pax = t.context.pageWatchTokens.mint('ext-1');
    const fakePhm = 'phm_0123456789abcdef0123456789abcdef';
    for (const tok of [pam.token, pan.token, pax.token, fakePhm, TEST_TOKEN]) {
      expect(
        (
          await t.app.inject({
            method: 'POST',
            url: matUrl,
            headers: { authorization: `Bearer ${tok}` },
            payload: {},
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await t.app.inject({
            method: 'GET',
            url: jobUrl,
            headers: { authorization: `Bearer ${tok}` },
          })
        ).statusCode,
      ).toBe(401);
    }

    // In-process MCP principal (`InternalApiClient`) -> 403.
    const internalApi = (
      t.context.mcpServer as unknown as { opts: { deps: { api: InternalApiClient } } }
    ).opts.deps.api;
    const mcpMat = await internalApi.request<{ error: { code: string } }>(
      { id: 'mcp-1', label: 'MCP Client', scopes: [...MCP_SCOPES] },
      'POST',
      matUrl,
      {},
    );
    expect(mcpMat.status).toBe(403);
    const mcpJob = await internalApi.request<{ error: { code: string } }>(
      { id: 'mcp-1', label: 'MCP Client', scopes: [...MCP_SCOPES] },
      'GET',
      jobUrl,
    );
    expect(mcpJob.status).toBe(403);

    // Bound Hub `pah_` -> ALLOWED!
    const hub = t.context.hubCredentials.mint('Test Hub');
    const hubMat = await t.app.inject({
      method: 'POST',
      url: matUrl,
      headers: { authorization: `Bearer ${hub.token}` },
      payload: {},
    });
    expect(hubMat.statusCode).toBe(200);
    const hubJobId = MaterializeVaultImportsResponse.parse(hubMat.json()).jobId;

    const hubJob = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/imports/jobs/${hubJobId}`,
      headers: { authorization: `Bearer ${hub.token}` },
    });
    expect(hubJob.statusCode).toBe(200);
    expect(VaultImportJobProgressResponse.parse(hubJob.json()).status).toBe('completed');
  });

  it('refuses symlinked media directories and forbidden .obsidian/app.json attachmentFolderPath during materialization', async () => {
    const t = await createTestApp(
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
        notesImportMaterializerOptions: {
          safeFetchImpl: async (url) =>
            makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' }),
        },
      },
    );
    apps.push(t);

    const vault = await createVault(t, 'Symlink Safety Vault', { enabled: true });

    // Point `.obsidian/app.json` attachmentFolderPath into `.obsidian/evil`.
    fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, '.obsidian', 'app.json'),
      JSON.stringify({ attachmentFolderPath: '.obsidian/evil' }),
      'utf8',
    );

    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        items: [
          {
            id: 'evil-att-1',
            url: 'https://example.com/evil-att',
            title: 'Forbidden Attachment Folder',
            content_html: '<p><img src="https://cdn.example.com/pic.png"></p>',
          },
        ],
      },
    });
    const list1 = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [list1.items[0]!.id], status: 'approved', chosenCategory: 'knowledge' },
    });

    const start1 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    const job1 = await waitForJobFinished(t, vault.id, start1.json().jobId);
    expect(job1.failed).toBe(1);
    expect(job1.succeeded).toBe(0);
    expect(fs.existsSync(path.join(vault.path, '.obsidian', 'evil'))).toBe(false);

    // Now point `attachmentFolderPath` at a symlink directory escaping outside the vault.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-mat-escape-'));
    try {
      fs.writeFileSync(
        path.join(vault.path, '.obsidian', 'app.json'),
        JSON.stringify({ attachmentFolderPath: 'sym-assets' }),
        'utf8',
      );
      fs.symlinkSync(outsideDir, path.join(vault.path, 'sym-assets'));

      const start2 = await t.app.inject({
        method: 'POST',
        url: `/api/notes/vaults/${vault.id}/imports/materialize`,
        headers: authHeaders(t.cookie),
        payload: {},
      });
      const job2 = await waitForJobFinished(t, vault.id, start2.json().jobId);
      expect(job2.failed).toBe(1);
      expect(job2.succeeded).toBe(0);
      expect(fs.readdirSync(outsideDir)).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('downloads relative bridge /media/<key> images against feed origin with origin-bound bearer token, links landed Assets/imports/<sha16>.webp per .obsidian/app.json, counts missing_images, and keeps equations as text (Finding 1)', async () => {
    const requestedImages: Array<{ url: string; auth: string | undefined }> = [];
    const okKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const failKey = 'deadbeef404040404040404040404040';

    const t = await createTestApp(
      {
        POCKETAGENT_SETTINGS_ENC_KEY: TEST_ENC_KEY_B64,
        POCKETAGENT_TRUSTED_FEED_ORIGINS: 'http://zhihu-bridge:8090',
      },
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
        notesImportMaterializerOptions: {
          now: () => new Date('2026-12-24T15:00:00.000Z'),
          safeFetchImpl: async (url, opts) => {
            requestedImages.push({ url, auth: opts?.headers?.authorization });
            if (url === `http://zhihu-bridge:8090/media/${okKey}`) {
              return makeSafeResponse(url, VALID_WEBP_BYTES, { contentType: 'image/webp' });
            }
            if (url === `http://zhihu-bridge:8090/media/${failKey}`) {
              return makeSafeResponse(url, 'not found', { status: 404, contentType: 'text/plain' });
            }
            if (url === 'https://pic1.zhimg.com/v2-external-cdn.png') {
              return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
            }
            throw new SafeFetchError('network_error', `Unexpected URL ${url}`);
          },
        },
      },
    );
    apps.push(t);

    const bridgeSource: VaultKnowledgeSource = {
      id: 'zhihu-bridge',
      name: 'Zhihu Bridge',
      kind: 'json_feed',
      urlOrQuery: 'http://zhihu-bridge:8090/feeds/all.json',
      tier: 'vip',
      authority: 'commentary',
      maxItemsPerFetch: 50,
      enabled: true,
    };

    const vault = await createVault(t, 'Relative Bridge Media Vault', {
      enabled: true,
      sources: [bridgeSource],
    });

    // Save origin-bound bearer token strictly bound to `http://zhihu-bridge:8090`.
    const secretRes = await t.app.inject({
      method: 'PUT',
      url: `/api/notes/vaults/${vault.id}/feeds/sources/zhihu-bridge/secret`,
      headers: authHeaders(t.cookie),
      payload: { token: 'bound-bridge-secret-123' },
    });
    expect(secretRes.statusCode).toBe(200);

    // Configure `.obsidian/app.json` with `attachmentFolderPath: "Assets"` and wikilink absolute paths.
    fs.mkdirSync(path.join(vault.path, '.obsidian'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, '.obsidian', 'app.json'),
      JSON.stringify({
        attachmentFolderPath: 'Assets',
        useMarkdownLinks: false,
        newLinkFormat: 'absolute',
      }),
      'utf8',
    );

    // Real bridge-style output shape from `services/zhihu-bridge/src/normalizer.ts`:
    // relative `<img src="/media/<key>">`, pre-normalized `$...$` + `<span class="ztext-math">` + `eeimg`,
    // one external CDN image, one broken bridge image, and one relative `<a href="/question/...">` link.
    const bridgeStyleHtml = [
      '<p class="zhihu-meta"><strong>Lin Wei</strong> · 1520 votes</p>',
      '<p>Pre-normalized bridge math $E = mc^2$ and span <span class="ztext-math" data-tex="\\alpha_i + \\beta_j"></span> and legacy <img eeimg="1" class="ee_img" alt="x^2 + y^2" src="https://www.zhihu.com/equation?tex=x%5E2"></p>',
      `<p><img src="/media/${okKey}" alt="Bridge Diagram"></p>`,
      `<p><img src="/media/${failKey}" alt="Broken Bridge Fig"></p>`,
      '<p><img src="https://pic1.zhimg.com/v2-external-cdn.png" alt="External CDN"></p>',
      '<p>See <a href="/question/42/answer/99">related Zhihu answer</a>.</p>',
    ].join('\n');

    const pushRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        sourceId: 'zhihu-bridge',
        items: [
          {
            id: 'bridge-rel-1',
            url: 'https://www.zhihu.com/question/42/answer/1001',
            title: 'Bridge Relative Media Wikilink',
            date_published: '2026-12-24T09:00:00.000Z',
            content_html: bridgeStyleHtml,
          },
          {
            id: 'bridge-rel-2',
            url: 'https://www.zhihu.com/question/42/answer/1002',
            title: 'Bridge Relative Media Markdown',
            date_published: '2026-12-24T09:05:00.000Z',
            content_html: bridgeStyleHtml,
          },
        ],
      },
    });
    expect(pushRes.statusCode, pushRes.body).toBe(200);

    const listed = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    const id1 = listed.items.find((i) => i.externalId === 'bridge-rel-1')!.id;
    const id2 = listed.items.find((i) => i.externalId === 'bridge-rel-2')!.id;

    // Approve & materialize item 1 under wikilink mode.
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [id1], status: 'approved', chosenCategory: 'knowledge' },
    });
    const start1 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: { itemIds: [id1] },
    });
    const job1 = await waitForJobFinished(t, vault.id, start1.json().jobId);
    expect(job1.status).toBe('completed');
    expect(job1.succeeded).toBe(1);
    expect(job1.downloadedImages).toBe(2);
    expect(job1.missingImages).toBe(1);

    const webpSha16 = crypto.createHash('sha256').update(VALID_WEBP_BYTES).digest('hex').slice(0, 16);
    const pngSha16 = crypto.createHash('sha256').update(VALID_PNG_BYTES).digest('hex').slice(0, 16);

    // Assert download requests targeted the feed origin with bearer token ONLY on the feed origin!
    expect(requestedImages).toContainEqual({
      url: `http://zhihu-bridge:8090/media/${okKey}`,
      auth: 'Bearer bound-bridge-secret-123',
    });
    expect(requestedImages).toContainEqual({
      url: `http://zhihu-bridge:8090/media/${failKey}`,
      auth: 'Bearer bound-bridge-secret-123',
    });
    expect(requestedImages).toContainEqual({
      url: 'https://pic1.zhimg.com/v2-external-cdn.png',
      auth: undefined,
    });
    expect(requestedImages.some((r) => r.url.includes('zhihu.com/media/'))).toBe(false);
    expect(requestedImages.some((r) => r.url.includes('zhihu.com/equation'))).toBe(false);

    // Assert landed image files exist under `Assets/imports/`.
    expect(fs.existsSync(path.join(vault.path, 'Assets', 'imports', `${webpSha16}.webp`))).toBe(true);
    expect(fs.existsSync(path.join(vault.path, 'Assets', 'imports', `${pngSha16}.png`))).toBe(true);

    // Assert note links landed `Assets/imports/<sha16>.webp`, counts missing_images, keeps equations as text,
    // resolves relative `<a href>` against canonical Zhihu URL, and NEVER links bogus `zhihu.com/media/...`!
    const note1Md = fs.readFileSync(path.join(vault.path, job1.landedPaths[0]!), 'utf8');
    expect(note1Md).toContain(`![[Assets/imports/${webpSha16}.webp]]`);
    expect(note1Md).toContain(`![[Assets/imports/${pngSha16}.png]]`);
    expect(note1Md).toContain('missing_images: 1');
    expect(note1Md).toContain('*[Image unavailable: Broken Bridge Fig]*');
    expect(note1Md).toContain('[related Zhihu answer](https://www.zhihu.com/question/42/answer/99)');
    expect(note1Md).toContain('$E = mc^2$');
    expect(note1Md).toContain('$\\alpha_i + \\beta_j$');
    expect(note1Md).toContain('$x^2 + y^2$');
    expect(note1Md).not.toContain('zhihu.com/media/');

    // Switch `.obsidian/app.json` to `useMarkdownLinks: true, newLinkFormat: "relative"` and materialize item 2!
    fs.writeFileSync(
      path.join(vault.path, '.obsidian', 'app.json'),
      JSON.stringify({
        attachmentFolderPath: 'Assets',
        useMarkdownLinks: true,
        newLinkFormat: 'relative',
      }),
      'utf8',
    );
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [id2], status: 'approved', chosenCategory: 'knowledge' },
    });
    const start2 = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: { itemIds: [id2] },
    });
    const job2 = await waitForJobFinished(t, vault.id, start2.json().jobId);
    expect(job2.status).toBe('completed');
    expect(job2.reusedImages).toBe(2);
    const note2Md = fs.readFileSync(path.join(vault.path, job2.landedPaths[0]!), 'utf8');
    expect(note2Md).toContain(`![${webpSha16}.webp](../Assets/imports/${webpSha16}.webp)`);
    expect(note2Md).toContain(`![${pngSha16}.png](../Assets/imports/${pngSha16}.png)`);
    expect(note2Md).not.toContain('zhihu.com/media/');
  });

  it('respects mid-job skip and recategorization (changed_during_job) and makes markItemImported conditional on status=approved (Finding 2)', async () => {
    let notifySkipItemFetching!: () => void;
    const skipItemFetching = new Promise<void>((r) => {
      notifySkipItemFetching = r;
    });
    let releaseSkipItemFetch!: () => void;
    const skipItemGate = new Promise<void>((r) => {
      releaseSkipItemFetch = r;
    });

    let notifyRecatItemFetching!: () => void;
    const recatItemFetching = new Promise<void>((r) => {
      notifyRecatItemFetching = r;
    });
    let releaseRecatItemFetch!: () => void;
    const recatItemGate = new Promise<void>((r) => {
      releaseRecatItemFetch = r;
    });

    const t = await createTestApp(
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
        notesImportMaterializerOptions: {
          now: () => new Date('2026-12-24T16:00:00.000Z'),
          safeFetchImpl: async (url) => {
            if (url.includes('skip-item.png')) {
              notifySkipItemFetching();
              await skipItemGate;
            }
            if (url.includes('recat-item.png')) {
              notifyRecatItemFetching();
              await recatItemGate;
            }
            return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
          },
        },
      },
    );
    apps.push(t);

    const vault = await createVault(t, 'Mid-Job Triage Vault', { enabled: true });

    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        items: [
          {
            id: 'mid-skip',
            url: 'https://example.com/mid-skip',
            title: 'Will Be Skipped Mid Job',
            content_html: '<p><img src="https://cdn.example.com/skip-item.png">Skip body</p>',
          },
          {
            id: 'mid-recat',
            url: 'https://example.com/mid-recat',
            title: 'Will Be Recategorized Mid Job',
            content_html: '<p><img src="https://cdn.example.com/recat-item.png">Recat body</p>',
          },
          {
            id: 'mid-keep',
            url: 'https://example.com/mid-keep',
            title: 'Stays Approved Throughout',
            content_html: '<p>Keep body</p>',
          },
        ],
      },
    });

    const listed = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    const idSkip = listed.items.find((i) => i.externalId === 'mid-skip')!.id;
    const idRecat = listed.items.find((i) => i.externalId === 'mid-recat')!.id;
    const idKeep = listed.items.find((i) => i.externalId === 'mid-keep')!.id;

    // Enforce deterministic processing order (`ORDER BY created_at ASC`): mid-skip -> mid-recat -> mid-keep.
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(1000, idSkip);
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(2000, idRecat);
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(3000, idKeep);

    // Approve all 3 into `knowledge` (`raw/`).
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [idSkip, idRecat, idKeep], status: 'approved', chosenCategory: 'knowledge' },
    });

    const startRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(startRes.statusCode).toBe(202);
    const jobId = startRes.json().jobId as string;

    // While `mid-skip` is downloading its image, skip it via PATCH /imports/batch!
    await skipItemFetching;
    const skipPatch = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [idSkip], status: 'skipped' },
    });
    expect(skipPatch.statusCode).toBe(200);
    releaseSkipItemFetch();

    // While `mid-recat` is downloading its image, recategorize it from `knowledge` -> `reading`!
    await recatItemFetching;
    const recatPatch = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [idRecat], chosenCategory: 'reading' },
    });
    expect(recatPatch.statusCode).toBe(200);
    releaseRecatItemFetch();

    const progress = await waitForJobFinished(t, vault.id, jobId);
    expect(progress.status).toBe('completed');
    expect(progress.total).toBe(3);
    expect(progress.processed).toBe(3);
    expect(progress.succeeded).toBe(1);
    expect(progress.failed).toBe(0);
    expect(progress.skipped).toBe(2);
    expect(progress.skippedItems).toEqual(
      expect.arrayContaining([
        { itemId: idSkip, reason: 'changed_during_job' },
        { itemId: idRecat, reason: 'changed_during_job' },
      ]),
    );
    expect(progress.landedPaths).toHaveLength(1);
    expect(progress.landedPaths[0]).toContain('stays-approved-throughout');

    // Neither skipped nor recategorized item was written under `raw/`.
    const rawFiles = fs.readdirSync(path.join(vault.path, 'raw'));
    expect(rawFiles).toHaveLength(1);
    expect(rawFiles[0]).toContain('stays-approved-throughout');

    // Verify DB states: `mid-skip` stayed skipped; `mid-recat` stayed approved in `reading` with raw_html intact!
    const skipRow = t.db
      .prepare('SELECT status, landed_path, raw_html FROM note_import_items WHERE id = ?')
      .get(idSkip) as { status: string; landed_path: string | null; raw_html: string | null };
    expect(skipRow).toEqual({ status: 'skipped', landed_path: null, raw_html: null });

    const recatRow = t.db
      .prepare('SELECT status, chosen_category, landed_path, raw_html FROM note_import_items WHERE id = ?')
      .get(idRecat) as {
      status: string;
      chosen_category: string | null;
      landed_path: string | null;
      raw_html: string | null;
    };
    expect(recatRow.status).toBe('approved');
    expect(recatRow.chosen_category).toBe('reading');
    expect(recatRow.landed_path).toBeNull();
    expect(recatRow.raw_html).toContain('Recat body');

    // Direct SQL guard: `markItemImported` refuses non-approved rows or mismatched category snapshot.
    expect(t.context.notesImportTriage.markItemImported(vault.id, idSkip, 'raw/bogus.md')).toBe(false);
    expect(
      t.context.notesImportTriage.markItemImported(vault.id, idRecat, 'raw/wrong-cat.md', {
        expectedChosenCategory: 'knowledge',
      }),
    ).toBe(false);

    // Follow-up materialize lands `mid-recat` cleanly into `archive/reading/`!
    const followUp = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    expect(followUp.statusCode).toBe(202);
    const job2 = await waitForJobFinished(t, vault.id, followUp.json().jobId);
    expect(job2.succeeded).toBe(1);
    expect(job2.landedPaths[0]).toMatch(/^archive\/reading\//);
  });

  it('on mid-job abort during image download leaves interrupted item approved and unwritten, while finalizing catalog + scoped git commit for already-landed items (Finding 4)', async () => {
    let notifySecondFetching!: () => void;
    const secondFetching = new Promise<void>((r) => {
      notifySecondFetching = r;
    });

    const t = await createTestApp(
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
        notesImportMaterializerOptions: {
          now: () => new Date('2026-12-24T17:00:00.000Z'),
          safeFetchImpl: async (url, opts) => {
            if (url.startsWith('https://api.github.com/repos/')) {
              return makeSafeResponse(
                url,
                JSON.stringify({
                  full_name: 'vllm-project/vllm',
                  description: 'Fast LLM engine',
                  stargazers_count: 42100,
                  language: 'Python',
                  html_url: 'https://github.com/vllm-project/vllm',
                }),
                { contentType: 'application/json' },
              );
            }
            if (url.includes('hang-until-abort.png')) {
              notifySecondFetching();
              return await new Promise<SafeFetchResponse>((_resolve, reject) => {
                if (opts?.signal?.aborted) {
                  reject(new SafeFetchError('aborted', 'Aborted'));
                  return;
                }
                opts?.signal?.addEventListener(
                  'abort',
                  () => reject(new SafeFetchError('aborted', 'Aborted')),
                  { once: true },
                );
              });
            }
            return makeSafeResponse(url, VALID_PNG_BYTES, { contentType: 'image/png' });
          },
        },
      },
    );
    apps.push(t);

    const vault = await createVault(t, 'Abort Finalize Vault', { enabled: true });
    git(vault.path, ['init', '-b', 'main']);
    git(vault.path, ['add', '.pocketagent-notes/vault.json']);
    git(vault.path, ['commit', '-m', 'init']);
    const initialCommits = Number(git(vault.path, ['rev-list', '--count', 'HEAD']));

    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        items: [
          {
            id: 'abort-1-landed-gh',
            url: 'https://www.zhihu.com/answer/5001',
            title: 'First Landed GitHub Note',
            content_html: '<p>Check <a href="https://github.com/vllm-project/vllm">vLLM</a>.</p>',
          },
          {
            id: 'abort-2-downloading-img',
            url: 'https://www.zhihu.com/answer/5002',
            title: 'Interrupted During Image Download',
            content_html:
              '<p><img src="https://cdn.example.com/hang-until-abort.png">Should stay approved!</p>',
          },
          {
            id: 'abort-3-unstarted',
            url: 'https://www.zhihu.com/answer/5003',
            title: 'Never Reached Before Abort',
            content_html: '<p>Still queued.</p>',
          },
        ],
      },
    });

    const listed = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    const id1 = listed.items.find((i) => i.externalId === 'abort-1-landed-gh')!.id;
    const id2 = listed.items.find((i) => i.externalId === 'abort-2-downloading-img')!.id;
    const id3 = listed.items.find((i) => i.externalId === 'abort-3-unstarted')!.id;

    // Enforce deterministic processing order (`ORDER BY created_at ASC`): id1 -> id2 -> id3.
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(1000, id1);
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(2000, id2);
    t.db.prepare('UPDATE note_import_items SET created_at = ? WHERE id = ?').run(3000, id3);

    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [id1], status: 'approved', chosenCategory: 'github-repos' },
    });
    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [id2, id3], status: 'approved', chosenCategory: 'knowledge' },
    });

    // All 3 items are in ONE chunk (`batchSize: 10`). Abort while item 2 is downloading its image!
    const startRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: { batchSize: 10 },
    });
    expect(startRes.statusCode).toBe(202);
    const jobId = startRes.json().jobId as string;

    await secondFetching;
    expect(t.context.notesImportMaterializer.cancelJob(vault.id, jobId)).toBe(true);

    const progress = await waitForJobFinished(t, vault.id, jobId);
    expect(progress.status).toBe('failed');
    expect(progress.succeeded).toBe(1);
    expect(progress.landedPaths).toHaveLength(1);
    expect(progress.landedPaths[0]).toMatch(/^resources\/github-repos\//);

    // 1. Item 1 already landed -> its catalog `index.md` AND scoped git commit MUST be present!
    const catalogPath = path.join(vault.path, 'resources/github-repos/index.md');
    expect(fs.existsSync(catalogPath)).toBe(true);
    expect(fs.readFileSync(catalogPath, 'utf8')).toContain('vllm-project/vllm');
    expect(progress.commitShas).toHaveLength(1);
    const commitsAfter = Number(git(vault.path, ['rev-list', '--count', 'HEAD']));
    expect(commitsAfter - initialCommits).toBe(1);
    expect(git(vault.path, ['status', '--short'])).toBe('');

    // 2. Item 2 (aborted during image download) and item 3 MUST stay `approved` with `raw_html` intact and ZERO files written in `raw/`!
    expect(fs.existsSync(path.join(vault.path, 'raw'))).toBe(false);
    const row1 = t.db
      .prepare('SELECT status, landed_path, raw_html FROM note_import_items WHERE id = ?')
      .get(id1) as { status: string; landed_path: string | null; raw_html: string | null };
    const row2 = t.db
      .prepare('SELECT status, landed_path, raw_html FROM note_import_items WHERE id = ?')
      .get(id2) as { status: string; landed_path: string | null; raw_html: string | null };
    const row3 = t.db
      .prepare('SELECT status, landed_path, raw_html FROM note_import_items WHERE id = ?')
      .get(id3) as { status: string; landed_path: string | null; raw_html: string | null };

    expect(row1.status).toBe('imported');
    expect(row1.landed_path).toBe(progress.landedPaths[0]);
    expect(row1.raw_html).toBeNull();

    expect(row2.status).toBe('approved');
    expect(row2.landed_path).toBeNull();
    expect(row2.raw_html).toContain('Should stay approved!');

    expect(row3.status).toBe('approved');
    expect(row3.landed_path).toBeNull();
    expect(row3.raw_html).toContain('Still queued.');
  });

  it('idempotently reuses an already-landed note on crash-recovery retry and marks leftover running jobs as failed/interrupted on restart', async () => {
    const t = await createTestApp(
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
        notesImportMaterializerOptions: {
          now: () => new Date('2026-12-24T18:00:00.000Z'),
        },
      },
    );
    apps.push(t);

    const vault = await createVault(t, 'Recovery Vault', { enabled: true });

    // Simulate a crash after writing the note on disk but BEFORE `markItemImported` committed in SQLite.
    const existingRel = 'raw/2026-12-24-crash-recovery-note.md';
    fs.mkdirSync(path.join(vault.path, 'raw'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, existingRel),
      '---\ntype: raw\ntitle: "Crash Recovery Note"\nsource_url: "https://www.zhihu.com/answer/8888"\n---\n\n# Crash Recovery Note\n\nAlready landed.\n',
      'utf8',
    );

    await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/push`,
      headers: authHeaders(t.cookie),
      payload: {
        items: [
          {
            id: 'crash-1',
            url: 'https://www.zhihu.com/question/1/answer/8888',
            title: 'Crash Recovery Note',
            date_published: '2026-12-24T12:00:00.000Z',
            content_html: '<p>Already landed.</p>',
          },
        ],
      },
    });
    const listed = (
      await t.app.inject({
        method: 'GET',
        url: `/api/notes/vaults/${vault.id}/imports`,
        headers: authHeaders(t.cookie),
      })
    ).json<ListVaultImportsResponse>();
    const itemId = listed.items[0]!.id;

    await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/imports/batch`,
      headers: authHeaders(t.cookie),
      payload: { ids: [itemId], status: 'approved', chosenCategory: 'knowledge' },
    });

    const startRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/imports/materialize`,
      headers: authHeaders(t.cookie),
      payload: {},
    });
    const job = await waitForJobFinished(t, vault.id, startRes.json().jobId);
    expect(job.status).toBe('completed');
    expect(job.succeeded).toBe(1);
    expect(job.landedPaths).toEqual([existingRel]);
    // Must NOT create a `-2.md` duplicate!
    expect(fs.readdirSync(path.join(vault.path, 'raw'))).toEqual(['2026-12-24-crash-recovery-note.md']);

    // Simulate a server restart with a leftover `status = 'running'` job row in SQLite `note_import_jobs`.
    const leftoverJobId = 'mat_leftover_before_restart';
    t.db
      .prepare(
        `INSERT INTO note_import_jobs (job_id, vault_id, status, summary_json, started_at, finished_at)
         VALUES (?, ?, 'running', ?, ?, NULL)`,
      )
      .run(
        leftoverJobId,
        vault.id,
        JSON.stringify({
          jobId: leftoverJobId,
          vaultId: vault.id,
          status: 'running',
          total: 5,
          processed: 2,
          succeeded: 2,
          failed: 0,
          skipped: 0,
          skippedItems: [],
          downloadedImages: 1,
          reusedImages: 0,
          missingImages: 0,
          landedPaths: ['raw/a.md', 'raw/b.md'],
          errors: [],
          commitShas: [],
          startedAt: 1700000000000,
          finishedAt: null,
        }),
        1700000000000,
      );

    // Boot a fresh materializer instance against the same DB (simulating server restart).
    const { NotesImportMaterializerService } = await import('../src/notes/import-materializer.js');
    const restarted = new NotesImportMaterializerService({
      db: t.db,
      docWorkspaces: t.context.docWorkspaces,
      notesVaultConfig: t.context.notesVaultConfig,
      notesImportTriage: t.context.notesImportTriage,
    });
    const afterRestart = restarted.getJobProgress(vault.id, leftoverJobId);
    expect(afterRestart.status).toBe('failed');
    expect(afterRestart.finishedAt).not.toBeNull();
    expect(afterRestart.errors.some((e) => e.message.toLowerCase().includes('interrupted'))).toBe(true);
  });
});
