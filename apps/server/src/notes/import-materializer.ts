import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_IMPORT_MATERIALIZE_BATCH_SIZE,
  IMPORT_CATEGORY_SKIP,
  MAX_IMPORT_MATERIALIZE_BATCH_SIZE,
  normalizeVaultKnowledgeConfig,
  validateVaultKnowledgeFolderPath,
  type MaterializeVaultImportsRequest,
  type MaterializeVaultImportsResponse,
  type VaultImportJobError,
  type VaultImportJobProgressResponse,
  type VaultImportJobStatus,
  type VaultKnowledgeCategory,
  type VaultKnowledgeSource,
} from '@pocketagent/protocol';
import type { Db, NoteImportItemRow } from '../db/index.js';
import {
  DocWorkspaceNotFoundError,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import {
  normalizeTrustedOrigin,
  safeFetch,
  type SafeFetchDnsLookup,
  type SafeFetchOptions,
  type SafeFetchResponse,
} from '../net/safe-fetch.js';
import { isContained } from '../workspaces/index.js';
import {
  buildClippedMarkdown,
  canonicalizeClipUrl,
  convertHtmlFragmentToMarkdown,
  extractNonMathImageUrlsFromHtml,
  slugifyClipTitle,
} from './clipper.js';
import type { NotesFeedSecretStore } from './feed-secrets.js';
import {
  GithubRepoMetadataEnricher,
  extractGithubRepos,
  updateGithubCatalogIndexOnDisk,
  type GithubCatalogEntry,
  type GithubRepoMetadata,
} from './github-catalog.js';
import {
  DEFAULT_IMPORT_MEDIA_CONCURRENCY,
  DEFAULT_IMPORT_MEDIA_MAX_BYTES,
  DEFAULT_IMPORT_MEDIA_MAX_IMAGES_PER_NOTE,
  DEFAULT_IMPORT_MEDIA_TIMEOUT_MS,
  ImportMediaError,
  downloadImportImages,
  formatImportImageEmbed,
  landImportImageToVault,
  readRawObsidianAttachmentFolderPath,
  resolveImportMediaDir,
  type DownloadedImportImage,
} from './import-media.js';
import type { NotesImportTriageService } from './import-triage.js';
import type { NotesLinkIndexService } from './link-index.js';
import {
  readObsidianLinkFormat,
  readObsidianVaultConfig,
} from './obsidian-config.js';
import type { NotesSyncService } from './sync.js';
import { normalizeNoteTag } from './tags.js';
import type { NotesVaultConfigService } from './vault-config.js';

/**
 * PA-342 (Knowledge Import, Phase 3): Background batch vault materializer.
 *
 * Security, lock & git hygiene invariants:
 * - Enforces strictly ONE active materialization job per vault (`409 job_already_running`).
 * - Materializes ONLY `status = 'approved'` rows from `note_import_items`.
 * - Performs HTML -> Markdown conversion, local image downloads, and optional
 *   GitHub REST API lookups strictly OUTSIDE `NotesSyncService.withVaultWriteLock`
 *   so editor saves never stall or hit `503 lock_timeout`.
 * - Acquires `withVaultWriteLock` + `withFileMutationLock` briefly while
 *   landing images and Markdown files atomically (`openNoFollow` + `O_CREAT | O_EXCL`
 *   + `fs.realpath` containment), records `doc_file_versions`, marks
 *   `note_import_items.status = 'imported'` with `landed_path` (clearing
 *   `raw_html`), refreshes `NotesLinkIndexService`, updates `<category.folder>/index.md`
 *   for `extractGithubRepos: true` categories, and produces ONE scoped git commit
 *   (`notesSync.commitScopedPaths`) + `notesSync.syncVault` per batch chunk.
 * - Never writes item titles, URLs, excerpts, HTML, or Markdown bodies to logs.
 */

const MAX_RETAINED_JOBS = 100;
const MAX_COLLISION_ATTEMPTS = 50;
const DEFAULT_SYNC_WAIT_MS = 5_000;
const MAX_JOB_ERRORS = 500;

export type ImportMaterializerErrorCode =
  | 'job_already_running'
  | 'job_not_found'
  | 'bad_request'
  | 'content_unavailable'
  | 'forbidden';

export class ImportMaterializerError extends Error {
  override readonly name = 'ImportMaterializerError';
  constructor(
    message: string,
    readonly code: ImportMaterializerErrorCode,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NotesImportMaterializerServiceOptions {
  db: Db;
  docWorkspaces: DocWorkspaceService;
  notesVaultConfig: NotesVaultConfigService;
  notesImportTriage: NotesImportTriageService;
  notesLinks?: NotesLinkIndexService;
  feedSecrets?: NotesFeedSecretStore;
  trustedOrigins?: ReadonlySet<string> | readonly string[];
  logger?: {
    debug?: (obj: object, msg?: string) => void;
    info?: (obj: object, msg?: string) => void;
    warn: (obj: object, msg?: string) => void;
  };
  now?: () => Date;
  safeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  githubSafeFetchImpl?: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  dnsLookup?: SafeFetchDnsLookup;
  mediaConcurrency?: number;
  mediaMaxBytes?: number;
  mediaMaxImagesPerNote?: number;
  mediaTimeoutMs?: number;
  githubApiTimeoutMs?: number;
  githubEnrichEnabled?: boolean;
  syncWaitMs?: number;
}

interface InternalMaterializeJob {
  jobId: string;
  vaultId: string;
  status: VaultImportJobStatus;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  downloadedImages: number;
  reusedImages: number;
  missingImages: number;
  landedPaths: string[];
  errors: VaultImportJobError[];
  commitShas: string[];
  startedAt: number;
  finishedAt: number | null;
  abortController: AbortController;
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function deriveNoteDatePrefix(publishedAt: string | null, fallbackDate: Date): string {
  if (publishedAt) {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(publishedAt.trim());
    if (match) {
      const parsed = Date.parse(`${match[1]}T00:00:00Z`);
      if (Number.isFinite(parsed)) {
        return match[1]!;
      }
    }
    const parsed = Date.parse(publishedAt);
    if (Number.isFinite(parsed)) {
      return formatUtcDate(new Date(parsed));
    }
  }
  return formatUtcDate(fallbackDate);
}

function parseOutboundUrlsJson(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
  } catch {
    return [];
  }
}

function tryOriginOf(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function snapshotJob(job: InternalMaterializeJob): VaultImportJobProgressResponse {
  return {
    jobId: job.jobId,
    vaultId: job.vaultId,
    status: job.status,
    total: job.total,
    processed: job.processed,
    succeeded: job.succeeded,
    failed: job.failed,
    downloadedImages: job.downloadedImages,
    reusedImages: job.reusedImages,
    missingImages: job.missingImages,
    landedPaths: [...job.landedPaths],
    errors: job.errors.map((e) => ({ ...e })),
    commitShas: [...job.commitShas],
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

export class NotesImportMaterializerService {
  private readonly db: Db;
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly notesVaultConfig: NotesVaultConfigService;
  private readonly notesImportTriage: NotesImportTriageService;
  private readonly notesLinks?: NotesLinkIndexService;
  private readonly feedSecrets?: NotesFeedSecretStore;
  private readonly trustedOrigins: ReadonlySet<string>;
  private readonly logger?: NotesImportMaterializerServiceOptions['logger'];
  private readonly now: () => Date;
  private readonly safeFetchImpl: (url: string, opts?: SafeFetchOptions) => Promise<SafeFetchResponse>;
  private readonly dnsLookup?: SafeFetchDnsLookup;
  private readonly mediaConcurrency: number;
  private readonly mediaMaxBytes: number;
  private readonly mediaMaxImagesPerNote: number;
  private readonly mediaTimeoutMs: number;
  private readonly syncWaitMs: number;
  private readonly githubEnricher: GithubRepoMetadataEnricher;
  private notesSync: NotesSyncService | null = null;

  private readonly jobs = new Map<string, InternalMaterializeJob>();
  private readonly activeJobByVault = new Map<string, string>();
  private readonly runningPromises = new Set<Promise<void>>();
  private stopped = false;

  constructor(opts: NotesImportMaterializerServiceOptions) {
    this.db = opts.db;
    this.docWorkspaces = opts.docWorkspaces;
    this.notesVaultConfig = opts.notesVaultConfig;
    this.notesImportTriage = opts.notesImportTriage;
    this.notesLinks = opts.notesLinks;
    this.feedSecrets = opts.feedSecrets;
    const origins = new Set<string>();
    if (opts.trustedOrigins) {
      for (const origin of opts.trustedOrigins) {
        origins.add(normalizeTrustedOrigin(origin));
      }
    }
    this.trustedOrigins = origins;
    this.logger = opts.logger;
    this.now = opts.now ?? (() => new Date());
    this.safeFetchImpl = opts.safeFetchImpl ?? safeFetch;
    this.dnsLookup = opts.dnsLookup;
    this.mediaConcurrency = opts.mediaConcurrency ?? DEFAULT_IMPORT_MEDIA_CONCURRENCY;
    this.mediaMaxBytes = opts.mediaMaxBytes ?? DEFAULT_IMPORT_MEDIA_MAX_BYTES;
    this.mediaMaxImagesPerNote =
      opts.mediaMaxImagesPerNote ?? DEFAULT_IMPORT_MEDIA_MAX_IMAGES_PER_NOTE;
    this.mediaTimeoutMs = opts.mediaTimeoutMs ?? DEFAULT_IMPORT_MEDIA_TIMEOUT_MS;
    this.syncWaitMs = opts.syncWaitMs ?? DEFAULT_SYNC_WAIT_MS;
    this.githubEnricher = new GithubRepoMetadataEnricher({
      db: opts.db,
      safeFetchImpl: opts.githubSafeFetchImpl ?? opts.safeFetchImpl ?? safeFetch,
      ...(opts.dnsLookup ? { dnsLookup: opts.dnsLookup } : {}),
      ...(opts.githubApiTimeoutMs !== undefined ? { timeoutMs: opts.githubApiTimeoutMs } : {}),
      ...(opts.githubEnrichEnabled !== undefined ? { enabled: opts.githubEnrichEnabled } : {}),
      now: () => this.now().getTime(),
    });
  }

  attachSyncService(sync: NotesSyncService): void {
    this.notesSync = sync;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const jobId of this.activeJobByVault.values()) {
      const job = this.jobs.get(jobId);
      job?.abortController.abort();
    }
    if (this.runningPromises.size > 0) {
      await Promise.allSettled([...this.runningPromises]);
    }
  }

  private requireNotesVaultRealRoot(vaultId: string): string {
    const ws = this.docWorkspaces.require(vaultId);
    if (ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
    try {
      return fs.realpathSync(ws.path);
    } catch {
      throw new DocWorkspaceNotFoundError(vaultId);
    }
  }

  private pruneOldJobs(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs.entries()) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.status !== 'running') {
        this.jobs.delete(id);
      }
    }
  }

  private queryApprovedItems(vaultId: string, itemIds?: readonly string[]): NoteImportItemRow[] {
    if (itemIds && itemIds.length > 0) {
      const uniqueIds = Array.from(new Set(itemIds));
      const placeholders = uniqueIds.map(() => '?').join(', ');
      return this.db
        .prepare(
          `SELECT id, vault_id, source_id, external_id, canonical_url, collection_name,
                  item_type, title, author, voteup_count, published_at, excerpt,
                  raw_html, outbound_urls_json, status, proposed_category,
                  chosen_category, confidence, reason, landed_path, needs_refetch,
                  created_at, updated_at
             FROM note_import_items
            WHERE vault_id = ? AND status = 'approved' AND id IN (${placeholders})
            ORDER BY created_at ASC, id ASC`,
        )
        .all(vaultId, ...uniqueIds) as NoteImportItemRow[];
    }

    return this.db
      .prepare(
        `SELECT id, vault_id, source_id, external_id, canonical_url, collection_name,
                item_type, title, author, voteup_count, published_at, excerpt,
                raw_html, outbound_urls_json, status, proposed_category,
                chosen_category, confidence, reason, landed_path, needs_refetch,
                created_at, updated_at
           FROM note_import_items
          WHERE vault_id = ? AND status = 'approved'
          ORDER BY created_at ASC, id ASC`,
      )
      .all(vaultId) as NoteImportItemRow[];
  }

  /**
   * Starts an asynchronous background materialization job for approved items in
   * `vaultId`. Enforces strictly one active job per vault.
   */
  startMaterialize(
    vaultId: string,
    req: MaterializeVaultImportsRequest = { batchSize: DEFAULT_IMPORT_MATERIALIZE_BATCH_SIZE },
  ): MaterializeVaultImportsResponse {
    this.requireNotesVaultRealRoot(vaultId);

    const existingActiveJobId = this.activeJobByVault.get(vaultId);
    if (existingActiveJobId) {
      throw new ImportMaterializerError(
        'A materialization job is already running for this vault.',
        'job_already_running',
        409,
        { jobId: existingActiveJobId },
      );
    }

    const batchSize = Math.max(
      1,
      Math.min(
        MAX_IMPORT_MATERIALIZE_BATCH_SIZE,
        req.batchSize ?? DEFAULT_IMPORT_MATERIALIZE_BATCH_SIZE,
      ),
    );
    const items = this.queryApprovedItems(vaultId, req.itemIds);
    const jobId = `mat_${crypto.randomBytes(10).toString('hex')}`;
    const startedAt = this.now().getTime();

    if (items.length === 0) {
      const emptyJob: InternalMaterializeJob = {
        jobId,
        vaultId,
        status: 'completed',
        total: 0,
        processed: 0,
        succeeded: 0,
        failed: 0,
        downloadedImages: 0,
        reusedImages: 0,
        missingImages: 0,
        landedPaths: [],
        errors: [],
        commitShas: [],
        startedAt,
        finishedAt: startedAt,
        abortController: new AbortController(),
      };
      this.jobs.set(jobId, emptyJob);
      this.pruneOldJobs();
      return {
        ok: true,
        vaultId,
        jobId,
        total: 0,
        status: 'completed',
      };
    }

    const job: InternalMaterializeJob = {
      jobId,
      vaultId,
      status: 'running',
      total: items.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      downloadedImages: 0,
      reusedImages: 0,
      missingImages: 0,
      landedPaths: [],
      errors: [],
      commitShas: [],
      startedAt,
      finishedAt: null,
      abortController: new AbortController(),
    };

    this.jobs.set(jobId, job);
    this.activeJobByVault.set(vaultId, jobId);
    this.pruneOldJobs();

    const runPromise = Promise.resolve()
      .then(() => this.executeJob(job, items, batchSize))
      .catch((err) => {
        job.status = 'failed';
        job.finishedAt = this.now().getTime();
        if (job.errors.length < MAX_JOB_ERRORS) {
          job.errors.push({
            itemId: '',
            message: err instanceof Error ? err.message : 'Materialization job failed.',
          });
        }
        this.logger?.warn({ vaultId, jobId, err }, 'import materialization job failed unexpectedly');
      })
      .finally(() => {
        if (this.activeJobByVault.get(vaultId) === jobId) {
          this.activeJobByVault.delete(vaultId);
        }
        this.runningPromises.delete(runPromise);
      });

    this.runningPromises.add(runPromise);

    return {
      ok: true,
      vaultId,
      jobId,
      total: items.length,
      status: 'running',
    };
  }

  getJobProgress(vaultId: string, jobId: string): VaultImportJobProgressResponse {
    this.requireNotesVaultRealRoot(vaultId);
    const job = this.jobs.get(jobId);
    if (!job || job.vaultId !== vaultId) {
      throw new ImportMaterializerError(
        `Import materialization job "${jobId}" not found for this vault.`,
        'job_not_found',
        404,
      );
    }
    return snapshotJob(job);
  }

  private ensureContainedDirectory(vaultRealRoot: string, relDir: string): string {
    const check = validateVaultKnowledgeFolderPath(relDir, 'category.folder');
    if (!check.ok) {
      throw new ImportMaterializerError(check.error, 'bad_request', 400);
    }
    const segments = check.value.split('/');
    let current = vaultRealRoot;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const nextPath = path.join(current, seg);
      const relSoFar = segments.slice(0, i + 1).join('/');
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(nextPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
      if (stat !== null) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new ImportMaterializerError(
            `Refusing to write into symlink or non-directory "${relSoFar}".`,
            'forbidden',
            403,
          );
        }
      } else {
        fs.mkdirSync(nextPath, { mode: 0o755 });
      }
      const realNext = fs.realpathSync(nextPath);
      if (!isContained(vaultRealRoot, realNext)) {
        throw new ImportMaterializerError(
          `Directory "${relSoFar}" resolves outside the vault root.`,
          'forbidden',
          403,
        );
      }
      current = realNext;
    }
    return current;
  }

  private async triggerBoundedSync(vaultId: string): Promise<void> {
    if (!this.notesSync || this.stopped) return;
    // Skip `syncVault` when no remote is configured so local-only git vaults
    // retain our single scoped chunk commit without sweeping unrelated dirty files.
    const status = await this.notesSync.getSyncStatus(vaultId).catch(() => null);
    if (!status?.remoteName) return;

    const syncOp = this.notesSync.syncVault(vaultId, 'capture').catch((err) => {
      this.logger?.warn({ vaultId, err }, 'post-materialize vault sync failed');
      return undefined;
    });
    if (this.syncWaitMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        syncOp,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.syncWaitMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async executeJob(
    job: InternalMaterializeJob,
    items: readonly NoteImportItemRow[],
    batchSize: number,
  ): Promise<void> {
    const { vaultId, jobId, abortController } = job;
    const cfg = this.notesVaultConfig.getConfig(vaultId);
    const knowledge = normalizeVaultKnowledgeConfig(cfg.config.knowledge);

    const categoryById = new Map<string, VaultKnowledgeCategory>();
    for (const cat of knowledge.categories) {
      categoryById.set(cat.id, cat);
    }
    const sourceById = new Map<string, VaultKnowledgeSource>();
    for (const src of knowledge.sources) {
      sourceById.set(src.id, src);
    }

    const recordError = (itemId: string, message: string): void => {
      if (job.errors.length < MAX_JOB_ERRORS) {
        job.errors.push({ itemId, message: message.slice(0, 400) });
      }
    };

    for (let chunkStart = 0; chunkStart < items.length; chunkStart += batchSize) {
      if (this.stopped || abortController.signal.aborted) break;
      const chunk = items.slice(chunkStart, chunkStart + batchSize);
      const chunkTouchedPaths = new Set<string>();
      const chunkMarkdownPaths = new Set<string>();
      const chunkCatalogByCategory = new Map<
        string,
        { category: VaultKnowledgeCategory; entries: GithubCatalogEntry[] }
      >();
      let chunkNotesCount = 0;

      for (const item of chunk) {
        if (this.stopped || abortController.signal.aborted) break;
        try {
          const outcome = await this.materializeSingleItem({
            vaultId,
            item,
            categoryById,
            sourceById,
            signal: abortController.signal,
          });

          job.succeeded++;
          job.processed++;
          job.downloadedImages += outcome.createdImages;
          job.reusedImages += outcome.reusedImages;
          job.missingImages += outcome.missingImages;
          job.landedPaths.push(outcome.landedPath);

          chunkNotesCount++;
          chunkTouchedPaths.add(outcome.landedPath);
          chunkMarkdownPaths.add(outcome.landedPath);
          for (const imgPath of outcome.createdImagePaths) {
            chunkTouchedPaths.add(imgPath);
          }
          if (outcome.catalogEntries.length > 0) {
            let bucket = chunkCatalogByCategory.get(outcome.category.id);
            if (!bucket) {
              bucket = { category: outcome.category, entries: [] };
              chunkCatalogByCategory.set(outcome.category.id, bucket);
            }
            bucket.entries.push(...outcome.catalogEntries);
          }
        } catch (err) {
          if (this.stopped || abortController.signal.aborted) break;
          job.failed++;
          job.processed++;
          recordError(
            item.id,
            err instanceof Error ? err.message : 'Failed to materialize import item.',
          );
        }
      }

      if (this.stopped || abortController.signal.aborted) break;

      // Update `<category.folder>/index.md` catalogs once per chunk inside vault lock.
      if (chunkCatalogByCategory.size > 0) {
        const updateCatalogsUnderLock = async (): Promise<void> => {
          const vaultRealRoot = this.requireNotesVaultRealRoot(vaultId);
          const obsidianConfig = readObsidianVaultConfig(vaultRealRoot);
          const linkFormat = readObsidianLinkFormat(vaultRealRoot);
          for (const { category, entries } of chunkCatalogByCategory.values()) {
            try {
              const res = await updateGithubCatalogIndexOnDisk({
                vaultId,
                vaultRealRoot,
                categoryFolder: category.folder,
                categoryId: category.id,
                categoryLabel: category.label,
                entries,
                linkStyle: obsidianConfig.linkStyle,
                linkFormat,
                docWorkspaces: this.docWorkspaces,
              });
              if (res.changed) {
                chunkTouchedPaths.add(res.relPath);
                chunkMarkdownPaths.add(res.relPath);
              }
            } catch (err) {
              recordError(
                '',
                `Catalog update failed for "${category.folder}/index.md": ${
                  err instanceof Error ? err.message : 'unknown error'
                }`,
              );
            }
          }
        };

        if (this.notesSync) {
          await this.notesSync.withVaultWriteLock(vaultId, () => updateCatalogsUnderLock());
        } else {
          await updateCatalogsUnderLock();
        }
      }

      // Refresh NotesLinkIndexService for all landed Markdown notes + catalog indexes.
      if (this.notesLinks && chunkMarkdownPaths.size > 0) {
        for (const mdPath of chunkMarkdownPaths) {
          try {
            this.notesLinks.indexFile(vaultId, mdPath);
          } catch {
            // best-effort; watcher/next query reconciles if needed
          }
        }
      }

      // Create ONE scoped git commit + sync per batch chunk.
      if (this.notesSync && chunkTouchedPaths.size > 0) {
        const commitMsg = `Import ${chunkNotesCount} ${chunkNotesCount === 1 ? 'note' : 'notes'} via PocketAgent`;
        const commitSha = await this.notesSync.commitScopedPaths(
          vaultId,
          Array.from(chunkTouchedPaths),
          commitMsg,
        );
        if (commitSha) {
          job.commitShas.push(commitSha);
        }
        await this.triggerBoundedSync(vaultId);
      }
    }

    job.status = this.stopped || abortController.signal.aborted ? 'failed' : 'completed';
    job.finishedAt = this.now().getTime();

    // Privacy invariant: log IDs and counts only — NEVER titles, URLs, excerpts, or Markdown.
    this.logger?.info?.(
      {
        vaultId,
        jobId,
        status: job.status,
        total: job.total,
        processed: job.processed,
        succeeded: job.succeeded,
        failed: job.failed,
        downloadedImages: job.downloadedImages,
        reusedImages: job.reusedImages,
        missingImages: job.missingImages,
        commits: job.commitShas.length,
      },
      'vault import materialization job finished',
    );
  }

  private async materializeSingleItem(params: {
    vaultId: string;
    item: NoteImportItemRow;
    categoryById: ReadonlyMap<string, VaultKnowledgeCategory>;
    sourceById: ReadonlyMap<string, VaultKnowledgeSource>;
    signal: AbortSignal;
  }): Promise<{
    landedPath: string;
    category: VaultKnowledgeCategory;
    createdImages: number;
    reusedImages: number;
    missingImages: number;
    createdImagePaths: string[];
    catalogEntries: GithubCatalogEntry[];
  }> {
    const { vaultId, item, categoryById, sourceById, signal } = params;

    // ---- Phase 1 (UNLOCKED): resolve config, download images, convert HTML->MD, enrich GitHub ----
    // Never land an excerpt-only note when full HTML content is missing or purged:
    // refuse early (leaving status='approved') so the user can restore and re-sync.
    if (!item.raw_html || !item.raw_html.trim()) {
      throw new ImportMaterializerError(
        `content_unavailable: Item "${item.id}" has no raw HTML content (missing or purged); restore to pending and re-sync before materializing.`,
        'content_unavailable',
        422,
      );
    }

    const categoryId = item.chosen_category ?? item.proposed_category;
    if (!categoryId || categoryId === IMPORT_CATEGORY_SKIP) {
      throw new ImportMaterializerError(
        `Item "${item.id}" has no valid import category assigned.`,
        'bad_request',
        400,
      );
    }
    const category = categoryById.get(categoryId);
    if (!category) {
      throw new ImportMaterializerError(
        `Category "${categoryId}" is not configured in vault.json knowledge.categories.`,
        'bad_request',
        400,
      );
    }

    const folderCheck = validateVaultKnowledgeFolderPath(category.folder, 'category.folder');
    if (!folderCheck.ok) {
      throw new ImportMaterializerError(folderCheck.error, 'bad_request', 400);
    }
    const targetFolder = folderCheck.value;

    const vaultRealRootBefore = this.requireNotesVaultRealRoot(vaultId);
    const obsidianConfig = readObsidianVaultConfig(vaultRealRootBefore);
    const linkFormat = readObsidianLinkFormat(vaultRealRootBefore);

    const source = sourceById.get(item.source_id);
    const sourceInitialOrigin = tryOriginOf(source?.urlOrQuery);

    let canonicalSourceUrl = item.canonical_url.trim();
    if (canonicalSourceUrl) {
      try {
        canonicalSourceUrl = canonicalizeClipUrl(canonicalSourceUrl);
      } catch {
        // keep stored URL if non-standard
      }
    }

    const imageBaseUrl = source?.urlOrQuery || canonicalSourceUrl || undefined;
    const linkBaseUrl = canonicalSourceUrl || source?.urlOrQuery || undefined;

    let downloadedImages: DownloadedImportImage[] = [];
    let missingImages = 0;
    let mediaLandingDir: string | null = null;
    const imageReplacements = new Map<string, string>();

    if (category.downloadImages && item.raw_html) {
      const candidateUrls = extractNonMathImageUrlsFromHtml(item.raw_html, imageBaseUrl);
      if (candidateUrls.length > 0) {
        const rawObsidianAtt = readRawObsidianAttachmentFolderPath(vaultRealRootBefore);
        const effectiveAttSetting =
          rawObsidianAtt.trim().length > 0 ? rawObsidianAtt : obsidianConfig.attachmentFolderPath;
        mediaLandingDir = resolveImportMediaDir(effectiveAttSetting, targetFolder);

        let bearerToken: string | null = null;
        if (
          this.feedSecrets &&
          source &&
          sourceInitialOrigin !== null &&
          (source.kind === 'json_feed' || source.kind === 'rss')
        ) {
          bearerToken = this.feedSecrets.getTokenForOrigin(
            vaultId,
            source.id,
            sourceInitialOrigin,
          );
        }

        const dlResult = await downloadImportImages(candidateUrls, {
          safeFetchImpl: this.safeFetchImpl,
          dnsLookup: this.dnsLookup,
          trustedOrigins: this.trustedOrigins,
          sourceInitialOrigin,
          bearerToken,
          concurrency: this.mediaConcurrency,
          maxBytes: this.mediaMaxBytes,
          maxImagesPerNote: this.mediaMaxImagesPerNote,
          timeoutMs: this.mediaTimeoutMs,
          signal,
        });

        downloadedImages = dlResult.downloaded;
        missingImages = dlResult.missingImages;

        for (const img of downloadedImages) {
          const predictedRelPath = `${mediaLandingDir}/${img.defaultFileName}`;
          const embedText = formatImportImageEmbed({
            relPath: predictedRelPath,
            noteDir: targetFolder,
            linkStyle: obsidianConfig.linkStyle,
            linkFormat,
          });
          imageReplacements.set(img.sourceUrl, embedText);
        }
      }
    }

    // HTML -> Markdown conversion runs strictly OUTSIDE vault locks.
    const bodyMarkdown = convertHtmlFragmentToMarkdown(item.raw_html, linkBaseUrl, {
      ...(imageReplacements.size > 0 ? { imageReplacements } : {}),
    });
    if (!bodyMarkdown.trim()) {
      throw new ImportMaterializerError(
        `content_unavailable: Item "${item.id}" produced empty Markdown from raw HTML.`,
        'content_unavailable',
        422,
      );
    }

    // Optional GitHub repo extraction & public REST API enrichment (OUTSIDE vault locks).
    let reposForFrontmatter: string[] = [];
    let enrichedRepoMap = new Map<string, GithubRepoMetadata>();
    if (category.extractGithubRepos) {
      const outboundUrls = parseOutboundUrlsJson(item.outbound_urls_json);
      const extracted = extractGithubRepos({
        outboundUrls,
        canonicalUrl: canonicalSourceUrl,
        rawHtml: item.raw_html,
        bodyMarkdown,
      });
      if (extracted.length > 0) {
        enrichedRepoMap = await this.githubEnricher.enrichMany(extracted, { signal });
        reposForFrontmatter = extracted.map(
          (r) => enrichedRepoMap.get(r.toLowerCase())?.fullName ?? r,
        );
      }
    }

    const clippedDate = this.now();
    const clippedAt = clippedDate.toISOString();
    const datePrefix = deriveNoteDatePrefix(item.published_at, clippedDate);
    const noteTitle = item.title.trim() || 'Imported Note';
    const slug = slugifyClipTitle(noteTitle, canonicalSourceUrl || undefined);
    const contentSha256 = crypto.createHash('sha256').update(bodyMarkdown, 'utf8').digest('hex');

    const catTag = normalizeNoteTag(`import/${category.id.replace(/\./g, '-')}`);
    const buildNoteMarkdown = (body: string, finalMissingImages: number): string =>
      buildClippedMarkdown({
        title: noteTitle,
        sourceUrl: canonicalSourceUrl || item.external_id,
        clippedAt,
        sourceTier: category.sourceTier ?? 'commentary',
        contentSha256,
        extractor: 'import',
        bodyMarkdown: body,
        noteType: category.noteType,
        category: category.id,
        ...(item.collection_name ? { collection: item.collection_name } : {}),
        ...(item.item_type ? { itemType: item.item_type } : {}),
        ...(item.author ? { author: item.author } : {}),
        ...(item.voteup_count !== null ? { voteupCount: item.voteup_count } : {}),
        ...(item.published_at ? { savedAt: item.published_at } : {}),
        ...(reposForFrontmatter.length > 0 ? { repos: reposForFrontmatter } : {}),
        ...(finalMissingImages > 0 ? { missingImages: finalMissingImages } : {}),
        ...(catTag ? { tags: [catTag] } : {}),
      });

    // ---- Phase 2 (BRIEF LOCKED WRITE): land images + Markdown note + SQLite status ----
    const landUnderVaultLock = async (): Promise<{
      landedPath: string;
      createdImages: number;
      reusedImages: number;
      finalMissingImages: number;
      createdImagePaths: string[];
    }> => {
      const lockedRoot = this.requireNotesVaultRealRoot(vaultId);
      let finalBody = bodyMarkdown;
      let createdImages = 0;
      let reusedImages = 0;
      let finalMissingImages = missingImages;
      const createdImagePaths: string[] = [];

      if (downloadedImages.length > 0 && mediaLandingDir !== null) {
        const lockedObsidian = readObsidianVaultConfig(lockedRoot);
        const lockedLinkFormat = readObsidianLinkFormat(lockedRoot);
        for (const img of downloadedImages) {
          try {
            const landed = await landImportImageToVault({
              vaultId,
              vaultRealRoot: lockedRoot,
              landingDir: mediaLandingDir,
              image: img,
              docWorkspaces: this.docWorkspaces,
            });
            if (landed.created) {
              createdImages++;
              createdImagePaths.push(landed.relPath);
            } else if (landed.reused) {
              reusedImages++;
            }

            // If a rare 64-bit hash prefix collision changed the actual filename,
            // rewrite the embed in the Markdown body before writing the note.
            const predictedRel = `${mediaLandingDir}/${img.defaultFileName}`;
            if (landed.relPath !== predictedRel) {
              const oldEmbed = imageReplacements.get(img.sourceUrl);
              const actualEmbed = formatImportImageEmbed({
                relPath: landed.relPath,
                noteDir: targetFolder,
                linkStyle: lockedObsidian.linkStyle,
                linkFormat: lockedLinkFormat,
              });
              if (oldEmbed && oldEmbed !== actualEmbed) {
                finalBody = finalBody.split(oldEmbed).join(actualEmbed);
              }
            }
          } catch (err) {
            if (err instanceof ImportMediaError && err.code === 'forbidden') {
              throw err;
            }
            // Non-fatal image write failure -> revert embed to remote URL and increment missing_images.
            finalMissingImages++;
            const oldEmbed = imageReplacements.get(img.sourceUrl);
            if (oldEmbed) {
              finalBody = finalBody.split(oldEmbed).join(`![](${img.sourceUrl})`);
            }
          }
        }
      }

      const fullMarkdown = buildNoteMarkdown(finalBody, finalMissingImages);

      this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(vaultId, targetFolder, { isDir: true });
      const targetDirReal = this.ensureContainedDirectory(lockedRoot, targetFolder);

      for (let attempt = 0; attempt <= MAX_COLLISION_ATTEMPTS; attempt++) {
        const suffix =
          attempt === 0
            ? ''
            : attempt < MAX_COLLISION_ATTEMPTS
              ? `-${attempt + 1}`
              : `-${crypto.randomBytes(2).toString('hex')}`;
        const fileName = `${datePrefix}-${slug}${suffix}.md`;
        const relPath = `${targetFolder}/${fileName}`;

        this.docWorkspaces.assertNotIgnoredOrHiddenNotePath(vaultId, relPath, { isDir: false });
        const targetAbs = path.join(targetDirReal, fileName);

        const created = await this.docWorkspaces.withFileMutationLock(
          targetAbs,
          vaultId,
          async () => {
            let fd: number | null = null;
            try {
              fd = openNoFollow(
                targetAbs,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
                0o644,
              );
              fs.writeFileSync(fd, fullMarkdown, 'utf8');
              fs.fsyncSync(fd);
              fs.closeSync(fd);
              fd = null;
            } catch (err) {
              if (fd !== null) {
                try {
                  fs.closeSync(fd);
                } catch {
                  // ignore
                }
              }
              const code = (err as NodeJS.ErrnoException)?.code;
              if (code === 'EEXIST') return false;
              if (code === 'ELOOP') {
                throw new ImportMaterializerError(
                  `Refusing to write through symbolic link at "${relPath}".`,
                  'forbidden',
                  403,
                );
              }
              throw err;
            }

            const writtenReal = fs.realpathSync(targetAbs);
            if (!isContained(lockedRoot, writtenReal)) {
              try {
                fs.rmSync(targetAbs, { force: true });
              } catch {
                // ignore
              }
              throw new ImportMaterializerError(
                `Materialized note "${relPath}" resolved outside the vault root.`,
                'forbidden',
                403,
              );
            }

            await this.docWorkspaces.recordMutationAfterWrite(
              {
                workspaceId: vaultId,
                relPath,
                existed: false,
                prevSha256: null,
                prevSize: 0,
              },
              writtenReal,
              'user',
            );
            return true;
          },
        );

        if (!created) continue;

        this.notesImportTriage.markItemImported(vaultId, item.id, relPath);
        this.docWorkspaces.publishWorkspaceEvent(vaultId, {
          type: 'tree_changed',
          vaultId,
          changedAt: Date.now(),
        });

        return {
          landedPath: relPath,
          createdImages,
          reusedImages,
          finalMissingImages,
          createdImagePaths,
        };
      }

      throw new ImportMaterializerError(
        `Could not find an available filename in "${targetFolder}" for item "${item.id}".`,
        'bad_request',
        409,
      );
    };

    const landed = this.notesSync
      ? await this.notesSync.withVaultWriteLock(vaultId, () => landUnderVaultLock())
      : await landUnderVaultLock();

    const catalogEntries: GithubCatalogEntry[] = [];
    if (category.extractGithubRepos && reposForFrontmatter.length > 0) {
      const addedDate = formatUtcDate(clippedDate);
      for (const fullName of reposForFrontmatter) {
        const meta = enrichedRepoMap.get(fullName.toLowerCase()) ?? {
          fullName,
          description: '',
          stars: null,
          language: '',
          htmlUrl: `https://github.com/${fullName}`,
          enriched: false,
        };
        catalogEntries.push({
          repo: meta,
          sourceNoteRelPath: landed.landedPath,
          sourceNoteTitle: noteTitle,
          addedDate,
        });
      }
    }

    return {
      landedPath: landed.landedPath,
      category,
      createdImages: landed.createdImages,
      reusedImages: landed.reusedImages,
      missingImages: landed.finalMissingImages,
      createdImagePaths: landed.createdImagePaths,
      catalogEntries,
    };
  }
}
