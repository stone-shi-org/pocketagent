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
});
