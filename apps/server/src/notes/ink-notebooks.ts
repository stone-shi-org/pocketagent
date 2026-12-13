import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import {
  buildNewInkNotebookPaths,
  canonicalizeInkNotebookPage,
  compactExpiredInkPageTombstones,
  createInkNotebookMarkdown,
  inkNotebookDirRelPath,
  inkNotebookPageRelPath,
  isInkNotebookPageEmpty,
  isInkNotebookPath,
  MAX_INK_NOTEBOOK_PAGES,
  MAX_INK_NOTEBOOK_PDF_BYTES,
  MAX_INK_PAGE_BYTES,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageJson,
  parseInkNotebookPageRelPath,
  resolveLocalDateParts,
  resolvePeriodicNoteDestination,
  serializeInkNotebookPage,
  spliceInkNotebookFrontmatter,
  summarizeNotebookPageSizes,
  syncInkNotebookDateSectionsInMarkdown,
  validateInkNotebookPageData,
  type CreateInkNotebookFromPdfRequest,
  type DetectNotebookDatesRequest,
  type DetectNotebookDatesResponse,
  type DocWorkspace,
  type InkNotebookCreateResponse,
  type InkNotebookDateDetectionSummary,
  type InkNotebookLayoutPage,
  type InkNotebookLayoutRegion,
  type InkNotebookPageDate,
  type InkNotebookPageKind,
  type InkNotebookPageMarkdownSummary,
  type InkNotebookPageReadResponse,
  type InkNotebookPagesListResponse,
  type InkNotebookPdfBackground,
  type InkNotebookWrittenPageSummary,
  type NotebookDailyCrossLinksResponse,
  type NotebookLayoutResponse,
  type SaveInkNotebookPageRequest,
  type SaveInkNotebookPageResponse,
  type UpdateNotebookDatesRequest,
} from '@pocketagent/protocol';
import {
  DocVersionConflictError,
  DocWorkspaceAlreadyExistsError,
  DocWorkspaceNotFoundError,
  DocWorkspaceValidationError,
  type DocMutationActor,
  type DocWorkspaceService,
} from '../doc-workspaces/index.js';
import { openNoFollow } from '../fs-safe.js';
import { isContained, type WorkspaceRegistry } from '../workspaces/index.js';
import {
  deriveAllPlannerLayoutRegions,
  detectPlannerPageDates,
  extractPdfPlannerFacts,
  hashPageDatesMap,
  plannerCacheFilePath,
  readPlannerRegionCache,
  summarizePageDates,
  writePlannerRegionCache,
  type PdfPlannerPageFact,
} from './ink-planner-meta.js';
import { readObsidianVaultConfig } from './obsidian-config.js';
import type { NotesSyncService } from './sync.js';
import type { NotesInkRecognitionService } from './ink-recognition.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Server-side service for PDF-backed
 * ink notebooks inside Notes vaults.
 *
 * Invariants:
 * - Background PDFs are copied once (or referenced in place) and NEVER modified.
 * - PDF import inspects only page count and page box dimensions (`pdf-lib` xref
 *   + page tree, with `unpdf` viewport fallback) — zero rasterization, zero
 *   synchronous text extraction, so importing a 506-page / 7.9 MB planner is fast.
 * - Sparse page storage: `page-NNNN.json` exists ONLY for written-on pages.
 * - Every write goes through `DocWorkspaceService` (`baseVersion`, version store,
 *   History, "Undo this turn"), `NotesSyncService.withVaultWriteLock`, and emits
 *   SSE `file_changed` events via the watcher / doc workspace event bus.
 * - Ink strokes and PDF contents are never logged.
 */

export type InkNotebookErrorCode =
  | 'bad_request'
  | 'not_found'
  | 'already_exists'
  | 'too_large'
  | 'invalid_pdf'
  | 'version_conflict';

export class InkNotebookError extends Error {
  override readonly name = 'InkNotebookError';
  constructor(
    message: string,
    readonly code: InkNotebookErrorCode,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface NotesInkNotebookServiceOptions {
  docWorkspaces: DocWorkspaceService;
  workspaces?: WorkspaceRegistry;
  dataDir: string;
  logger?: { info?: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
}

export interface InspectedPdfMetadata {
  pageCount: number;
  defaultSize: [number, number];
  pageSizes?: Record<string, [number, number]>;
}

const PDF_MAGIC_RE = /%PDF-/;

function sha256Buffer(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(absPath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = openNoFollow(absPath, fs.constants.O_RDONLY);
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function normalizeRotation(rawDeg: number): number {
  const mod = ((Math.round(rawDeg) % 360) + 360) % 360;
  return mod;
}

/**
 * Reads page count and effective `[widthPt, heightPt]` for every page of a PDF
 * without rasterizing or extracting text. Uses `pdf-lib` first (parses xref +
 * page tree only; ~50 ms for a 506-page planner), falling back to `unpdf`
 * viewport inspection only if `pdf-lib` cannot parse an unusual PDF structure.
 */
export async function inspectPdfMetadata(pdfBytes: Uint8Array): Promise<InspectedPdfMetadata> {
  if (pdfBytes.byteLength < 8) {
    throw new InkNotebookError('File is too small to be a valid PDF.', 'invalid_pdf', 400);
  }
  const head = Buffer.from(pdfBytes.subarray(0, Math.min(1024, pdfBytes.byteLength))).toString('latin1');
  if (!PDF_MAGIC_RE.test(head)) {
    throw new InkNotebookError('Uploaded file does not have a valid %PDF- header.', 'invalid_pdf', 400);
  }

  let sizes: Array<[number, number]> | null = null;
  try {
    const doc = await PDFDocument.load(pdfBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });
    const pages = doc.getPages();
    if (pages.length > MAX_INK_NOTEBOOK_PAGES) {
      throw new InkNotebookError(
        `PDF has ${pages.length} pages (maximum supported is ${MAX_INK_NOTEBOOK_PAGES}).`,
        'too_large',
        413,
      );
    }
    if (pages.length > 0) {
      sizes = pages.map((p) => {
        const crop = p.getCropBox();
        const media = p.getMediaBox();
        const rawW =
          crop && Number.isFinite(crop.width) && crop.width > 0
            ? crop.width
            : media && Number.isFinite(media.width) && media.width > 0
              ? media.width
              : p.getWidth();
        const rawH =
          crop && Number.isFinite(crop.height) && crop.height > 0
            ? crop.height
            : media && Number.isFinite(media.height) && media.height > 0
              ? media.height
              : p.getHeight();
        const rot = normalizeRotation(p.getRotation().angle);
        const swapped = rot === 90 || rot === 270;
        const w = swapped ? rawH : rawW;
        const h = swapped ? rawW : rawH;
        return [
          Number.isFinite(w) && w > 0 ? w : 612,
          Number.isFinite(h) && h > 0 ? h : 792,
        ];
      });
    }
  } catch (err) {
    if (err instanceof InkNotebookError) throw err;
    sizes = null;
  }

  if (!sizes) {
    try {
      const { getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(pdfBytes), {
        disableFontFace: true,
        enableXfa: false,
        useSystemFonts: false,
        stopAtErrors: false,
      });
      try {
        const numPages = pdf.numPages;
        if (numPages < 1) {
          throw new InkNotebookError('PDF contains zero pages.', 'invalid_pdf', 400);
        }
        if (numPages > MAX_INK_NOTEBOOK_PAGES) {
          throw new InkNotebookError(
            `PDF has ${numPages} pages (maximum supported is ${MAX_INK_NOTEBOOK_PAGES}).`,
            'too_large',
            413,
          );
        }
        sizes = [];
        for (let i = 1; i <= numPages; i++) {
          const page = await pdf.getPage(i);
          const vp = page.getViewport({ scale: 1 });
          sizes.push([
            Number.isFinite(vp.width) && vp.width > 0 ? vp.width : 612,
            Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 792,
          ]);
          page.cleanup();
        }
      } finally {
        const cleanupFn = (pdf as { cleanup?: () => Promise<void>; destroy?: () => Promise<void> }).destroy
          ?? (pdf as { cleanup?: () => Promise<void> }).cleanup;
        if (typeof cleanupFn === 'function') {
          await cleanupFn.call(pdf).catch(() => undefined);
        }
      }
    } catch (err) {
      if (err instanceof InkNotebookError) throw err;
      throw new InkNotebookError(
        `Could not read PDF metadata: ${err instanceof Error ? err.message : 'invalid PDF'}`,
        'invalid_pdf',
        400,
      );
    }
  }

  if (!sizes || sizes.length === 0) {
    throw new InkNotebookError('PDF contains zero pages.', 'invalid_pdf', 400);
  }

  const summary = summarizeNotebookPageSizes(sizes);
  return {
    pageCount: sizes.length,
    defaultSize: summary.defaultSize,
    ...(summary.pageSizes ? { pageSizes: summary.pageSizes } : {}),
  };
}

export class NotesInkNotebookService {
  private readonly docWorkspaces: DocWorkspaceService;
  private readonly workspaces?: WorkspaceRegistry;
  private readonly dataDir: string;
  private readonly stagingDir: string;
  private readonly logger?: NotesInkNotebookServiceOptions['logger'];
  private notesSync: NotesSyncService | null = null;
  private recognition: NotesInkRecognitionService | null = null;

  constructor(opts: NotesInkNotebookServiceOptions) {
    this.docWorkspaces = opts.docWorkspaces;
    this.workspaces = opts.workspaces;
    this.dataDir = path.resolve(opts.dataDir);
    this.stagingDir = path.join(this.dataDir, 'notebook-import-staging');
    this.logger = opts.logger;
  }

  attachSyncService(sync: NotesSyncService): void {
    this.notesSync = sync;
  }

  attachRecognitionService(recognition: NotesInkRecognitionService): void {
    this.recognition = recognition;
  }

  /**
   * Resolves the immutable background PDF's real absolute path on disk (for
   * `render_ink_page`), returning `null` if unavailable or outside vault roots.
   */
  async resolveBackgroundPdfAbsPath(vaultId: string, rawNotebookPath: string): Promise<string | null> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok || !parsed.backgroundPath) return null;
    try {
      const resolved = this.docWorkspaces.resolveExistingPath(vaultId, parsed.backgroundPath);
      const st = fs.lstatSync(resolved.absPath);
      return st.isFile() ? resolved.absPath : null;
    } catch {
      return null;
    }
  }

  /** Rebuilds the date-headed index sections in `.ink.md` under the vault sync lock. */
  async syncNotebookMarkdown(
    vaultId: string,
    rawNotebookPath: string,
    actor: DocMutationActor = 'system',
  ): Promise<void> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    await this.runUnderSyncLock(vaultId, async () => {
      await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, actor);
    });
  }

  private async runUnderSyncLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
    if (this.notesSync) {
      return this.notesSync.withVaultWriteLock(vaultId, async () => fn());
    }
    return fn();
  }

  private requireNotesVault(vaultId: string): { vault: DocWorkspace; vaultRealPath: string } {
    const ws = this.docWorkspaces.get(vaultId);
    if (!ws || ws.kind !== 'notes') {
      throw new DocWorkspaceNotFoundError(`Notes vault not found: ${vaultId}`);
    }
    const vaultRealPath = fs.realpathSync(ws.path);
    if (this.workspaces) {
      const containedInRoot = this.workspaces.getRoots().some((root) => {
        try {
          return isContained(fs.realpathSync(root), vaultRealPath);
        } catch {
          return false;
        }
      });
      if (!containedInRoot) {
        throw new InkNotebookError(
          `Vault path is outside configured workspace roots: ${vaultId}`,
          'bad_request',
          400,
        );
      }
    }
    return { vault: ws, vaultRealPath };
  }

  private requireNotebookManifest(
    vaultId: string,
    rawNotebookPath: string,
  ): { vault: DocWorkspace; vaultRealPath: string; relPath: string; absPath: string } {
    const { vault, vaultRealPath } = this.requireNotesVault(vaultId);
    let resolved: { workspace: DocWorkspace; absPath: string; relPath: string };
    try {
      resolved = this.docWorkspaces.resolveExistingPath(vaultId, rawNotebookPath);
    } catch (err) {
      if (
        err instanceof DocWorkspaceValidationError &&
        /does not exist|not found/i.test(err.message)
      ) {
        throw new DocWorkspaceNotFoundError(err.message);
      }
      throw err;
    }
    if (!resolved.relPath || !isInkNotebookPath(resolved.relPath)) {
      throw new InkNotebookError(
        'Path must point to an existing .ink.md notebook file.',
        'bad_request',
        400,
      );
    }
    const stat = fs.lstatSync(resolved.absPath);
    if (!stat.isFile()) {
      throw new InkNotebookError('Notebook path is not a regular file.', 'bad_request', 400);
    }
    return { vault, vaultRealPath, relPath: resolved.relPath, absPath: resolved.absPath };
  }

  /**
   * Streams an uploaded PDF to staging, inspects page count & page dimensions
   * without rasterizing, copies the PDF once into the vault (never overwriting
   * an existing distinct PDF), and creates `<name>.ink/` + `<name>.ink.md`.
   */
  async importPdfNotebook(
    vaultId: string,
    opts: {
      name: string;
      dir?: string;
      pdfName?: string;
      source: AsyncIterable<Buffer | Uint8Array> | Iterable<Buffer | Uint8Array>;
      maxBytes?: number;
    },
  ): Promise<InkNotebookCreateResponse> {
    this.requireNotesVault(vaultId);
    const maxBytes = opts.maxBytes ?? MAX_INK_NOTEBOOK_PDF_BYTES;
    const rawName = opts.name.trim();
    if (!rawName) {
      throw new InkNotebookError('Notebook name is required.', 'bad_request', 400);
    }

    await fsp.mkdir(this.stagingDir, { recursive: true });
    const tmpPath = path.join(
      this.stagingDir,
      `import.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.pdf.part`,
    );

    let totalBytes = 0;
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      for await (const chunk of opts.source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new InkNotebookError(
            `PDF exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MiB).`,
            'too_large',
            413,
          );
        }
        fs.writeSync(fd, buf);
      }
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    fs.closeSync(fd);

    try {
      if (totalBytes === 0) {
        throw new InkNotebookError('Uploaded PDF body is empty.', 'invalid_pdf', 400);
      }
      const pdfBuffer = await fsp.readFile(tmpPath);
      const pdfSha256 = sha256Buffer(pdfBuffer);
      const meta = await inspectPdfMetadata(pdfBuffer);

      let facts: PdfPlannerPageFact[] | null = null;
      let detectedDates: Record<string, InkNotebookPageDate> | undefined;
      let detectionSummary: InkNotebookDateDetectionSummary | undefined;
      try {
        facts = await extractPdfPlannerFacts(pdfBuffer);
        const det = detectPlannerPageDates(facts);
        if (det.summary.detectedCount > 0) {
          detectedDates = det.pageDates;
        }
        detectionSummary = det.summary;
      } catch (err) {
        this.logger?.warn({ vaultId, err: err instanceof Error ? err.message : String(err) }, 'planner date detection skipped during PDF import');
      }

      return await this.runUnderSyncLock(vaultId, async () => {
        const dir = (opts.dir ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const planned = buildNewInkNotebookPaths(dir, rawName, opts.pdfName);

        // Verify the target .ink.md does not already exist.
        const nbTarget = this.docWorkspaces.resolveCreatablePath(vaultId, planned.notebookPath);
        if (fs.existsSync(nbTarget.absPath)) {
          throw new DocWorkspaceAlreadyExistsError(`Notebook already exists: ${nbTarget.relPath}`);
        }

        // Choose a non-overwriting PDF path beside the notebook (reusing an identical existing PDF).
        let finalPdfRelPath = planned.pdfPath;
        let finalBackgroundRef = planned.backgroundFileRef;
        let pdfAlreadyExistsWithSameHash = false;

        const basePdfStem = planned.backgroundFileRef.replace(/\.pdf$/i, '');
        const prefix = dir ? `${dir}/` : '';
        for (let attempt = 0; attempt < 100; attempt++) {
          const candidateName = attempt === 0 ? `${basePdfStem}.pdf` : `${basePdfStem} (${attempt + 1}).pdf`;
          const candidateRel = `${prefix}${candidateName}`;
          const candidateResolved = this.docWorkspaces.resolveCreatablePath(vaultId, candidateRel);
          if (!fs.existsSync(candidateResolved.absPath)) {
            finalPdfRelPath = candidateResolved.relPath;
            finalBackgroundRef = candidateName;
            break;
          }
          const st = fs.lstatSync(candidateResolved.absPath);
          if (st.isFile() && st.size === pdfBuffer.byteLength && sha256File(candidateResolved.absPath) === pdfSha256) {
            finalPdfRelPath = candidateResolved.relPath;
            finalBackgroundRef = candidateName;
            pdfAlreadyExistsWithSameHash = true;
            break;
          }
          if (attempt === 99) {
            throw new InkNotebookError('Could not allocate a unique filename for imported PDF.', 'already_exists', 409);
          }
        }

        let createdPdf = false;
        let createdInkDir = false;
        try {
          if (!pdfAlreadyExistsWithSameHash) {
            await this.docWorkspaces.uploadFile(
              vaultId,
              dir,
              finalBackgroundRef,
              [pdfBuffer],
              maxBytes,
              {
                noOverwrite: true,
                skipExtraction: true,
                totalPagesHint: meta.pageCount,
              },
            );
            createdPdf = true;
          }

          const inkDirResolved = this.docWorkspaces.resolveCreatablePath(vaultId, planned.inkDirPath, {
            isDir: true,
          });
          if (!fs.existsSync(inkDirResolved.absPath)) {
            this.docWorkspaces.mkdir(vaultId, planned.inkDirPath);
            createdInkDir = true;
          }

          const background: InkNotebookPdfBackground = {
            kind: 'pdf',
            file: finalBackgroundRef,
            pageCount: meta.pageCount,
            defaultSize: meta.defaultSize,
            ...(meta.pageSizes ? { pageSizes: meta.pageSizes } : {}),
          };
          const markdown = createInkNotebookMarkdown({
            title: planned.title,
            background,
            ...(detectedDates ? { pageDates: detectedDates, datesConfirmed: false } : {}),
          });
          const notebook = await this.docWorkspaces.createTextFile(
            vaultId,
            planned.notebookPath,
            markdown,
            'user',
          );

          if (facts && detectedDates) {
            const regionsByPage = deriveAllPlannerLayoutRegions(facts, detectedDates);
            const cachePath = plannerCacheFilePath(this.dataDir, vaultId, notebook.path);
            await writePlannerRegionCache(cachePath, {
              version: 1,
              pdfFingerprint: pdfSha256,
              pageDatesHash: hashPageDatesMap(detectedDates),
              pages: regionsByPage,
            }).catch(() => undefined);
          }

          this.logger?.info?.(
            {
              vaultId,
              notebookPath: notebook.path,
              pdfPath: finalPdfRelPath,
              pageCount: meta.pageCount,
              pdfBytes: totalBytes,
              reusedExistingPdf: pdfAlreadyExistsWithSameHash,
              detectedDatePages: detectionSummary?.detectedCount ?? 0,
            },
            'imported PDF-backed ink notebook',
          );

          return {
            notebook,
            pdfPath: finalPdfRelPath,
            inkDirPath: inkNotebookDirRelPath(notebook.path),
            background,
            ...(detectionSummary ? { detectionSummary } : {}),
          };
        } catch (err) {
          // Clean up newly created files if manifest creation failed.
          if (createdInkDir) {
            try {
              const inkDirResolved = this.docWorkspaces.resolveExistingPath(vaultId, planned.inkDirPath);
              if (fs.readdirSync(inkDirResolved.absPath).length === 0) {
                fs.rmdirSync(inkDirResolved.absPath);
              }
            } catch {
              // ignore cleanup failure
            }
          }
          if (createdPdf) {
            try {
              this.docWorkspaces.deleteFile(vaultId, finalPdfRelPath, { actor: 'user' });
            } catch {
              // ignore cleanup failure
            }
          }
          throw err;
        }
      });
    } finally {
      await fsp.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Creates a new `<name>.ink.md` + `<name>.ink/` notebook backed by an existing
   * PDF already stored in the vault, without copying or modifying the PDF.
   */
  async createNotebookFromExistingPdf(
    vaultId: string,
    input: CreateInkNotebookFromPdfRequest,
  ): Promise<InkNotebookCreateResponse> {
    this.requireNotesVault(vaultId);
    const existingPdf = this.docWorkspaces.resolveExistingPath(vaultId, input.existingPdfPath);
    if (!existingPdf.relPath || !existingPdf.relPath.toLowerCase().endsWith('.pdf')) {
      throw new InkNotebookError('existingPdfPath must refer to an existing .pdf file in the vault.', 'bad_request', 400);
    }
    const stat = fs.lstatSync(existingPdf.absPath);
    if (!stat.isFile()) {
      throw new InkNotebookError('existingPdfPath is not a file.', 'bad_request', 400);
    }
    if (stat.size > MAX_INK_NOTEBOOK_PDF_BYTES) {
      throw new InkNotebookError(
        `PDF exceeds maximum allowed size (${Math.round(MAX_INK_NOTEBOOK_PDF_BYTES / (1024 * 1024))} MiB).`,
        'too_large',
        413,
      );
    }

    const pdfBuffer = await fsp.readFile(existingPdf.absPath);
    const pdfSha256 = sha256Buffer(pdfBuffer);
    const meta = await inspectPdfMetadata(pdfBuffer);

    let facts: PdfPlannerPageFact[] | null = null;
    let detectedDates: Record<string, InkNotebookPageDate> | undefined;
    let detectionSummary: InkNotebookDateDetectionSummary | undefined;
    try {
      facts = await extractPdfPlannerFacts(pdfBuffer);
      const det = detectPlannerPageDates(facts);
      if (det.summary.detectedCount > 0) {
        detectedDates = det.pageDates;
      }
      detectionSummary = det.summary;
    } catch (err) {
      this.logger?.warn({ vaultId, err: err instanceof Error ? err.message : String(err) }, 'planner date detection skipped during existing PDF notebook create');
    }

    return this.runUnderSyncLock(vaultId, async () => {
      const dir = (input.dir ?? path.posix.dirname(existingPdf.relPath))
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.$/, '')
        .replace(/^\/+|\/+$/g, '');
      const planned = buildNewInkNotebookPaths(dir, input.name);

      const nbTarget = this.docWorkspaces.resolveCreatablePath(vaultId, planned.notebookPath);
      if (fs.existsSync(nbTarget.absPath)) {
        throw new DocWorkspaceAlreadyExistsError(`Notebook already exists: ${nbTarget.relPath}`);
      }

      const relToPdf = dir
        ? path.posix.relative(dir, existingPdf.relPath)
        : existingPdf.relPath;
      const backgroundRef = relToPdf && !relToPdf.startsWith('..') ? relToPdf : `/${existingPdf.relPath}`;

      const inkDirResolved = this.docWorkspaces.resolveCreatablePath(vaultId, planned.inkDirPath, {
        isDir: true,
      });
      if (!fs.existsSync(inkDirResolved.absPath)) {
        this.docWorkspaces.mkdir(vaultId, planned.inkDirPath);
      }

      const background: InkNotebookPdfBackground = {
        kind: 'pdf',
        file: backgroundRef,
        pageCount: meta.pageCount,
        defaultSize: meta.defaultSize,
        ...(meta.pageSizes ? { pageSizes: meta.pageSizes } : {}),
      };
      const markdown = createInkNotebookMarkdown({
        title: planned.title,
        background,
        ...(detectedDates ? { pageDates: detectedDates, datesConfirmed: false } : {}),
      });
      const notebook = await this.docWorkspaces.createTextFile(
        vaultId,
        planned.notebookPath,
        markdown,
        'user',
      );

      if (facts && detectedDates) {
        const regionsByPage = deriveAllPlannerLayoutRegions(facts, detectedDates);
        const cachePath = plannerCacheFilePath(this.dataDir, vaultId, notebook.path);
        await writePlannerRegionCache(cachePath, {
          version: 1,
          pdfFingerprint: pdfSha256,
          pageDatesHash: hashPageDatesMap(detectedDates),
          pages: regionsByPage,
        }).catch(() => undefined);
      }

      this.logger?.info?.(
        {
          vaultId,
          notebookPath: notebook.path,
          pdfPath: existingPdf.relPath,
          pageCount: meta.pageCount,
          detectedDatePages: detectionSummary?.detectedCount ?? 0,
        },
        'created ink notebook from existing vault PDF',
      );

      return {
        notebook,
        pdfPath: existingPdf.relPath,
        inkDirPath: inkNotebookDirRelPath(notebook.path),
        background,
        ...(detectionSummary ? { detectionSummary } : {}),
      };
    });
  }

  /**
   * Lists only the pages that currently have saved `page-NNNN.json` files inside
   * `<notebook>.ink/`. Untouched pages are omitted (sparse storage).
   */
  listWrittenPages(vaultId: string, rawNotebookPath: string): InkNotebookPagesListResponse {
    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const inkDirPath = inkNotebookDirRelPath(notebookPath);
    const inkDirAbs = path.join(vaultRealPath, ...inkDirPath.split('/'));

    const writtenPages: InkNotebookWrittenPageSummary[] = [];
    let dirents: fs.Dirent[];
    try {
      const dirStat = fs.lstatSync(inkDirAbs);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { notebookPath, inkDirPath, writtenPages };
      }
      dirents = fs.readdirSync(inkDirAbs, { withFileTypes: true });
    } catch {
      return { notebookPath, inkDirPath, writtenPages };
    }

    for (const d of dirents) {
      if (d.isSymbolicLink() || !d.isFile()) continue;
      const pageRelPath = `${inkDirPath}/${d.name}`;
      const parsedPath = parseInkNotebookPageRelPath(pageRelPath);
      if (!parsedPath) continue;
      const absFile = path.join(inkDirAbs, d.name);
      try {
        const st = fs.lstatSync(absFile);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const version = sha256File(absFile);
        writtenPages.push({
          page: parsedPath.page,
          path: pageRelPath,
          version,
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      } catch {
        // Skip transiently vanished file.
      }
    }

    writtenPages.sort((a, b) => a.page - b.page);
    return { notebookPath, inkDirPath, writtenPages };
  }

  /**
   * Reads a single page's `page-NNNN.json` through `DocWorkspaceService`.
   * Untouched pages return `{ exists: false, version: null, data: null, state: 'ok' }`.
   * Corrupt or newer-schema files return `state: 'invalid'` without modifying disk.
   */
  async readPage(
    vaultId: string,
    rawNotebookPath: string,
    page: number,
  ): Promise<InkNotebookPageReadResponse> {
    if (!Number.isInteger(page) || page < 1 || page > MAX_INK_NOTEBOOK_PAGES) {
      throw new InkNotebookError(
        `Page number must be an integer between 1 and ${MAX_INK_NOTEBOOK_PAGES}.`,
        'bad_request',
        400,
      );
    }
    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const pageRelPath = inkNotebookPageRelPath(notebookPath, page);
    const pageAbsPath = path.join(vaultRealPath, ...pageRelPath.split('/'));

    if (!fs.existsSync(pageAbsPath)) {
      return {
        exists: false,
        path: pageRelPath,
        page,
        version: null,
        data: null,
        state: 'ok',
      };
    }

    const doc = await this.docWorkspaces.readTextFile(vaultId, pageRelPath);
    const parsed = parseInkNotebookPageJson(doc.content);
    if (!parsed.ok) {
      return {
        exists: true,
        path: pageRelPath,
        page,
        version: doc.version,
        data: null,
        state: 'invalid',
        error: parsed.error,
      };
    }
    if (parsed.page.page !== page) {
      return {
        exists: true,
        path: pageRelPath,
        page,
        version: doc.version,
        data: null,
        state: 'invalid',
        error: `Page file header reports page ${parsed.page.page}, expected ${page}.`,
      };
    }

    return {
      exists: true,
      path: pageRelPath,
      page,
      version: doc.version,
      data: parsed.page,
      state: 'ok',
    };
  }

  /**
   * Validates, canonicalizes, compacts expired tombstones, and saves a single
   * notebook page (`page-NNNN.json`) through `DocWorkspaceService` (`baseVersion`,
   * version store, History, "Undo this turn") under `NotesSyncService.withVaultWriteLock`.
   */
  async savePage(
    vaultId: string,
    input: SaveInkNotebookPageRequest,
    actor: DocMutationActor = 'user',
    nowMs = Date.now(),
  ): Promise<SaveInkNotebookPageResponse> {
    if (input.data.page !== input.page) {
      throw new InkNotebookError(
        `Request page (${input.page}) does not match data.page (${input.data.page}).`,
        'bad_request',
        400,
      );
    }

    const validated = validateInkNotebookPageData(input.data);
    if (!validated.ok) {
      throw new InkNotebookError(
        validated.message,
        validated.code === 'too_large' ? 'too_large' : 'bad_request',
        validated.code === 'too_large' ? 413 : 400,
      );
    }

    const compactedTombstones = compactExpiredInkPageTombstones(
      validated.value.tombstones ?? [],
      nowMs,
    );
    const compactedStickerTombstones = compactExpiredInkPageTombstones(
      validated.value.stickerTombstones ?? [],
      nowMs,
    );
    const compactedTextBoxTombstones = compactExpiredInkPageTombstones(
      validated.value.textBoxTombstones ?? [],
      nowMs,
    );
    const canonical = canonicalizeInkNotebookPage({
      ...validated.value,
      ...(compactedTombstones.length > 0 ? { tombstones: compactedTombstones } : { tombstones: undefined }),
      ...(compactedStickerTombstones.length > 0
        ? { stickerTombstones: compactedStickerTombstones }
        : { stickerTombstones: undefined }),
      ...(compactedTextBoxTombstones.length > 0
        ? { textBoxTombstones: compactedTextBoxTombstones }
        : { textBoxTombstones: undefined }),
    });
    const serialized = serializeInkNotebookPage(canonical);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_INK_PAGE_BYTES) {
      throw new InkNotebookError(
        `Ink page exceeds maximum size (${MAX_INK_PAGE_BYTES} bytes).`,
        'too_large',
        413,
      );
    }

    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, input.path);
    const inkDirPath = inkNotebookDirRelPath(notebookPath);
    const pageRelPath = inkNotebookPageRelPath(notebookPath, input.page);
    const pageAbsPath = path.join(vaultRealPath, ...pageRelPath.split('/'));

    return this.runUnderSyncLock(vaultId, async () => {
      if (input.baseVersion === null) {
        // Sparse storage invariant: never create a file for an empty untouched page.
        if (isInkNotebookPageEmpty(canonical) && !fs.existsSync(pageAbsPath)) {
          return {
            ok: true,
            path: pageRelPath,
            page: input.page,
            version: null,
            size: 0,
            mtimeMs: nowMs,
            skipped: true,
            data: canonical,
          };
        }

        if (fs.existsSync(pageAbsPath)) {
          const liveSha = sha256File(pageAbsPath);
          const st = fs.lstatSync(pageAbsPath);
          throw new DocVersionConflictError(
            `Page file ${pageRelPath} already exists on disk; reload before saving.`,
            {
              currentVersion: liveSha,
              actor: 'external',
              actorLabel: 'external',
              changedAt: Math.floor(st.mtimeMs),
            },
          );
        }

        const inkDirAbs = path.join(vaultRealPath, ...inkDirPath.split('/'));
        if (!fs.existsSync(inkDirAbs)) {
          this.docWorkspaces.mkdir(vaultId, inkDirPath);
        }

        const created = await this.docWorkspaces.createTextFile(
          vaultId,
          pageRelPath,
          serialized,
          actor,
        );
        await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, actor).catch(() => undefined);
        this.recognition?.schedulePage(vaultId, notebookPath, input.page);
        return {
          ok: true,
          path: created.path,
          page: input.page,
          version: created.version,
          size: created.size,
          mtimeMs: created.mtimeMs,
          data: canonical,
        };
      }

      // Existing page file: save through DocWorkspaceService with strict baseVersion check.
      const saved = await this.docWorkspaces.saveTextFile(
        vaultId,
        pageRelPath,
        serialized,
        input.baseVersion,
        actor,
      );
      if (!saved.unchanged) {
        await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, actor).catch(() => undefined);
        this.recognition?.schedulePage(vaultId, notebookPath, input.page);
      }
      return {
        ok: true,
        path: saved.path,
        page: input.page,
        version: saved.version,
        size: saved.size,
        mtimeMs: saved.mtimeMs,
        ...(saved.unchanged ? { unchanged: true } : {}),
        ...(saved.versionId ? { versionId: saved.versionId } : {}),
        data: canonical,
      };
    });
  }

  /**
   * Re-reads all written pages in `<notebook>.ink/` and updates the date-headed
   * sections inside `<notebook>.ink.md` so full-text search and `read_note`
   * reflect dates, text boxes, and stickers.
   */
  private async syncDateHeadedSectionsUnlocked(
    vaultId: string,
    notebookPath: string,
    actor: DocMutationActor = 'user',
  ): Promise<void> {
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok) return;

    const pageDates = parsed.metadata.pageDates ?? {};
    const list = this.listWrittenPages(vaultId, notebookPath);
    const summaries: InkNotebookPageMarkdownSummary[] = [];

    for (const wp of list.writtenPages) {
      const pageDoc = await this.docWorkspaces.readTextFile(vaultId, wp.path).catch(() => null);
      if (!pageDoc) continue;
      const parsedPage = parseInkNotebookPageJson(pageDoc.content);
      if (!parsedPage.ok) continue;
      const pData = parsedPage.page;
      const stickerNames = (pData.stickers ?? []).map(
        (s) => s.name || path.posix.basename(s.assetPath).replace(/\.[^.]+$/, ''),
      );
      const textBoxes = (pData.textBoxes ?? []).map((tb) => tb.text);
      const liveStrokeIds = new Set(pData.strokes.map((s) => s.id));
      const recognizedGroups = this.recognition
        ? this.recognition.getPageRecognizedLines(vaultId, notebookPath, wp.page, liveStrokeIds)
        : [];
      summaries.push({
        page: wp.page,
        pageDate: pageDates[String(wp.page)] ?? null,
        strokeCount: pData.strokes.length,
        stickerNames,
        textBoxes,
        ...(recognizedGroups.length > 0 ? { recognizedGroups } : {}),
      });
    }

    const nextContent = syncInkNotebookDateSectionsInMarkdown(doc.content, summaries);
    if (nextContent !== doc.content) {
      await this.docWorkspaces.saveTextFile(vaultId, notebookPath, nextContent, doc.version, actor);
    }
  }

  private async loadOrBuildNotebookLayoutMap(
    vaultId: string,
    notebookPath: string,
  ): Promise<{
    metadata: ReturnType<typeof parseInkNotebookFrontmatter> & { ok: true };
    regionsByPage: Record<string, InkNotebookLayoutRegion[]>;
    fromCache: boolean;
  }> {
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok || !parsed.backgroundPath) {
      throw new InkNotebookError(
        parsed.ok ? 'Notebook has no valid PDF background.' : parsed.error,
        'bad_request',
        400,
      );
    }

    const pdfResolved = this.docWorkspaces.resolveExistingPath(vaultId, parsed.backgroundPath);
    const st = fs.lstatSync(pdfResolved.absPath);
    const pdfFingerprint = `${st.size}:${Math.floor(st.mtimeMs)}`;
    const pageDates = parsed.metadata.pageDates ?? {};
    const pageDatesHash = hashPageDatesMap(pageDates);
    const cachePath = plannerCacheFilePath(this.dataDir, vaultId, notebookPath);

    const cached = readPlannerRegionCache(cachePath, pdfFingerprint, pageDatesHash);
    if (cached) {
      return {
        metadata: parsed,
        regionsByPage: cached,
        fromCache: true,
      };
    }

    const pdfBytes = await fsp.readFile(pdfResolved.absPath);
    const facts = await extractPdfPlannerFacts(pdfBytes);
    const regionsByPage = deriveAllPlannerLayoutRegions(facts, pageDates);
    await writePlannerRegionCache(cachePath, {
      version: 1,
      pdfFingerprint,
      pageDatesHash,
      pages: regionsByPage,
    }).catch(() => undefined);

    return {
      metadata: parsed,
      regionsByPage,
      fromCache: false,
    };
  }

  /**
   * Re-runs planner page date detection on demand (supporting manual sequence
   * rules and optional opt-in vision fallback) and updates `.ink.md` frontmatter.
   */
  async detectNotebookDates(
    vaultId: string,
    input: DetectNotebookDatesRequest,
    visionFallback?: (samplePages: Array<{ page: number; textSnippet: string }>) => Promise<{
      entries: Record<string, InkNotebookPageDate>;
      modelUsed: string | null;
    }>,
  ): Promise<DetectNotebookDatesResponse> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, input.path);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok || !parsed.backgroundPath) {
      throw new InkNotebookError(parsed.ok ? 'Notebook has no PDF background.' : parsed.error, 'bad_request', 400);
    }

    const pdfResolved = this.docWorkspaces.resolveExistingPath(vaultId, parsed.backgroundPath);
    const st = fs.lstatSync(pdfResolved.absPath);
    const pdfFingerprint = `${st.size}:${Math.floor(st.mtimeMs)}`;
    const pdfBytes = await fsp.readFile(pdfResolved.absPath);
    const facts = await extractPdfPlannerFacts(pdfBytes);

    const det = detectPlannerPageDates(facts, {
      existingPageDates: parsed.metadata.pageDates,
      overwriteManual: input.overwriteManual,
      manualRule: input.manualRule,
    });

    let visionModelUsed: string | null = null;
    if (input.useVisionFallback && det.summary.detectedCount === 0 && visionFallback) {
      const samples = facts.slice(0, Math.min(5, facts.length)).map((f) => ({
        page: f.page,
        textSnippet: f.textItems.map((t) => t.str).join(' ').slice(0, 600),
      }));
      const vis = await visionFallback(samples);
      visionModelUsed = vis.modelUsed;
      for (const [k, v] of Object.entries(vis.entries)) {
        if (!det.pageDates[k]) det.pageDates[k] = { ...v, source: 'vision' };
      }
    }

    const finalSummary = summarizePageDates(
      facts.length,
      det.pageDates,
      det.profileId,
      parsed.metadata.datesConfirmed ?? false,
    );

    const saved = await this.runUnderSyncLock(vaultId, async () => {
      const liveDoc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
      const withFm = spliceInkNotebookFrontmatter(liveDoc.content, {
        pageDates: det.pageDates,
        datesConfirmed: parsed.metadata.datesConfirmed ?? false,
      });
      const res = await this.docWorkspaces.saveTextFile(vaultId, notebookPath, withFm, liveDoc.version, 'user');
      await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, 'user').catch(() => undefined);
      return res;
    });

    const regionsByPage = deriveAllPlannerLayoutRegions(facts, det.pageDates);
    const cachePath = plannerCacheFilePath(this.dataDir, vaultId, notebookPath);
    await writePlannerRegionCache(cachePath, {
      version: 1,
      pdfFingerprint,
      pageDatesHash: hashPageDatesMap(det.pageDates),
      pages: regionsByPage,
    }).catch(() => undefined);

    return {
      ok: true,
      notebookPath,
      version: saved.version,
      pageDates: det.pageDates,
      summary: finalSummary,
      ...(visionModelUsed ? { visionModelUsed } : {}),
    };
  }

  /**
   * Saves manual confirmation, per-page date overrides, or per-page manual
   * layout region overrides in `.ink.md` frontmatter.
   */
  async updateNotebookDates(
    vaultId: string,
    input: UpdateNotebookDatesRequest,
  ): Promise<{ ok: true; notebookPath: string; version: string; pageDates: Record<string, InkNotebookPageDate>; datesConfirmed: boolean }> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, input.path);
    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
      const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
      if (!parsed.ok) {
        throw new InkNotebookError(parsed.error, 'bad_request', 400);
      }

      const nextPageDates: Record<string, InkNotebookPageDate> = { ...(parsed.metadata.pageDates ?? {}) };
      if (input.pageDateUpdates) {
        for (const [pageKey, val] of Object.entries(input.pageDateUpdates)) {
          if (val === null) {
            delete nextPageDates[pageKey];
          } else {
            nextPageDates[pageKey] = { ...val, source: 'manual' };
          }
        }
      }

      const nextRegionOverrides: Record<string, InkNotebookLayoutRegion[]> = {
        ...(parsed.metadata.regionOverrides ?? {}),
      };
      if (input.regionOverrideUpdates) {
        for (const [pageKey, val] of Object.entries(input.regionOverrideUpdates)) {
          if (val === null || val.length === 0) {
            delete nextRegionOverrides[pageKey];
          } else {
            nextRegionOverrides[pageKey] = val.map((r) => ({ ...r, source: 'manual' as const }));
          }
        }
      }

      const nextConfirmed =
        input.datesConfirmed !== undefined ? input.datesConfirmed : (parsed.metadata.datesConfirmed ?? true);

      const nextMarkdown = spliceInkNotebookFrontmatter(doc.content, {
        datesConfirmed: nextConfirmed,
        pageDates: nextPageDates,
        regionOverrides: Object.keys(nextRegionOverrides).length > 0 ? nextRegionOverrides : null,
      });
      const saved = await this.docWorkspaces.saveTextFile(vaultId, notebookPath, nextMarkdown, doc.version, 'user');
      await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, 'user').catch(() => undefined);

      return {
        ok: true,
        notebookPath,
        version: saved.version,
        pageDates: nextPageDates,
        datesConfirmed: nextConfirmed,
      };
    });
  }

  /**
   * Resolves `{ date, view }` to the best matching 1-based page number inside a
   * notebook, checking both `pageDates` and derived `day-cell` layout regions
   * (so e.g. `2027-12-25` + `view: 'year'` resolves to the specific year-view
   * page containing the `2027-12-25` cell even when a planner has multiple `yc_N` pages).
   */
  async resolveNotebookPageForDate(
    vaultId: string,
    rawNotebookPath: string,
    opts: { page?: number; date?: string; view?: InkNotebookPageKind },
  ): Promise<{
    notebookPath: string;
    page: number;
    pageDate: InkNotebookPageDate | null;
    regions: InkNotebookLayoutRegion[];
    widthPt: number;
    heightPt: number;
    fromCache: boolean;
  }> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const { metadata, regionsByPage, fromCache } = await this.loadOrBuildNotebookLayoutMap(vaultId, notebookPath);
    const bg = metadata.metadata.background;
    const pageDates = metadata.metadata.pageDates ?? {};
    const overrides = metadata.metadata.regionOverrides ?? {};

    let resolvedPage: number | null = opts.page ?? null;

    if (resolvedPage === null && opts.date) {
      const targetDate = opts.date.trim();
      const targetView = opts.view;

      // First check if a derived region on a page matching `targetView` holds `targetDate`
      // (crucial when a planner has multiple `yc_N` year views or month views).
      const candidatePages: number[] = [];
      for (let p = 1; p <= bg.pageCount; p++) {
        const pd = pageDates[String(p)];
        const pageRegions = regionsByPage[String(p)] ?? [];
        const pageOverrides = overrides[String(p)] ?? [];
        const allRegs = pageOverrides.length > 0 ? [...pageRegions, ...pageOverrides] : pageRegions;

        if (targetView) {
          if (pd?.kind === targetView) {
            // Exact date or range match in pageDate OR a day-cell matching targetDate
            const hasCellMatch = allRegs.some((r) => r.date === targetDate);
            const inRange =
              pd.date === targetDate ||
              (pd.kind === 'year' && pd.date === targetDate.slice(0, 4)) ||
              (pd.kind === 'month' && pd.date === targetDate.slice(0, 7)) ||
              Boolean(pd.startDate && pd.endDate && targetDate >= pd.startDate && targetDate <= pd.endDate);
            if (hasCellMatch) {
              resolvedPage = p;
              break;
            }
            if (inRange) candidatePages.push(p);
          }
        } else {
          // No view specified: prefer day > week > month > year
          if (pd?.kind === 'day' && pd.date === targetDate) {
            resolvedPage = p;
            break;
          }
          if (pd?.startDate && pd.endDate && targetDate >= pd.startDate && targetDate <= pd.endDate) {
            candidatePages.push(p);
          } else if (allRegs.some((r) => r.date === targetDate)) {
            candidatePages.push(p);
          }
        }
      }

      if (resolvedPage === null && candidatePages.length > 0) {
        if (!targetView) {
          const order: Record<InkNotebookPageKind, number> = { day: 0, week: 1, month: 2, year: 3, other: 4 };
          candidatePages.sort((a, b) => {
            const ka = pageDates[String(a)]?.kind ?? 'other';
            const kb = pageDates[String(b)]?.kind ?? 'other';
            return order[ka] - order[kb] || a - b;
          });
        }
        resolvedPage = candidatePages[0]!;
      }
    }

    if (resolvedPage === null || resolvedPage < 1 || resolvedPage > bg.pageCount) {
      throw new InkNotebookError(
        opts.date
          ? `No page in "${notebookPath}" matches date "${opts.date}"${opts.view ? ` (view=${opts.view})` : ''}.`
          : `Page number must be between 1 and ${bg.pageCount}.`,
        'not_found',
        404,
      );
    }

    const key = String(resolvedPage);
    const baseRegions = regionsByPage[key] ?? [];
    const manualRegs = overrides[key];
    const mergedRegions =
      manualRegs && manualRegs.length > 0
        ? [
            ...baseRegions.filter((r) => !manualRegs.some((m) => m.id === r.id)),
            ...manualRegs,
          ]
        : baseRegions;

    const sizeOverride = bg.pageSizes?.[key];
    const widthPt = sizeOverride ? sizeOverride[0] : bg.defaultSize[0];
    const heightPt = sizeOverride ? sizeOverride[1] : bg.defaultSize[1];

    return {
      notebookPath,
      page: resolvedPage,
      pageDate: pageDates[key] ?? null,
      regions: mergedRegions,
      widthPt,
      heightPt,
      fromCache,
    };
  }

  async getNotebookLayout(
    vaultId: string,
    rawNotebookPath: string,
    opts: { page?: number; date?: string; view?: InkNotebookPageKind },
  ): Promise<NotebookLayoutResponse> {
    return this.resolveNotebookPageForDate(vaultId, rawNotebookPath, opts);
  }

  async listNotebookLayouts(
    vaultId: string,
    rawNotebookPath: string,
  ): Promise<InkNotebookLayoutPage[]> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const { metadata, regionsByPage } = await this.loadOrBuildNotebookLayoutMap(vaultId, notebookPath);
    const bg = metadata.metadata.background;
    const pageDates = metadata.metadata.pageDates ?? {};
    const overrides = metadata.metadata.regionOverrides ?? {};
    const out: InkNotebookLayoutPage[] = [];
    for (let p = 1; p <= bg.pageCount; p++) {
      const k = String(p);
      const base = regionsByPage[k] ?? [];
      const man = overrides[k];
      const regions = man && man.length > 0 ? [...base.filter((r) => !man.some((m) => m.id === r.id)), ...man] : base;
      const sz = bg.pageSizes?.[k] ?? bg.defaultSize;
      if (regions.length > 0 || pageDates[k]) {
        out.push({
          page: p,
          widthPt: sz[0],
          heightPt: sz[1],
          pageDate: pageDates[k] ?? null,
          regions,
        });
      }
    }
    return out;
  }

  /**
   * Resolves daily-note and planner-page cross-links for a given `YYYY-MM-DD`
   * date (or today in caller's timezone).
   */
  async getDailyCrossLinks(
    vaultId: string,
    rawDate?: string,
    tzOpts?: { timeZone?: string; timezoneOffsetMinutes?: number },
  ): Promise<NotebookDailyCrossLinksResponse> {
    const { vaultRealPath } = this.requireNotesVault(vaultId);
    const date =
      rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
        ? rawDate
        : (() => {
            const p = resolveLocalDateParts(new Date(), tzOpts);
            return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
          })();

    const [y, m, d] = date.split('-').map(Number);
    const obsidianCfg = readObsidianVaultConfig(vaultRealPath);
    const dailyCfg = obsidianCfg.dailyNotes ?? { folder: '', format: 'YYYY-MM-DD', template: '' };
    const nowDate = new Date(Date.UTC(y!, m! - 1, d!, 12, 0, 0));
    const localParts = resolveLocalDateParts(nowDate, { timezoneOffsetMinutes: 0 });
    const dailyOutcome = resolvePeriodicNoteDestination('daily', {
      folder: dailyCfg.folder,
      format: dailyCfg.format,
    }, localParts);
    const dailyRelPath = dailyOutcome.ok ? dailyOutcome.resolved.relPath : `${date}.md`;

    const files = this.docWorkspaces.listFiles(vaultId).entries;
    const dailyNoteExists = files.some((f) => f.path.toLowerCase() === dailyRelPath.toLowerCase());

    const plannerMatches: NotebookDailyCrossLinksResponse['plannerMatches'] = [];
    for (const f of files) {
      if (!isInkNotebookPath(f.path)) continue;
      const doc = await this.docWorkspaces.readTextFile(vaultId, f.path).catch(() => null);
      if (!doc) continue;
      const parsed = parseInkNotebookFrontmatter(doc.content, f.path);
      if (!parsed.ok || !parsed.metadata.pageDates) continue;
      const title = f.path.split('/').pop()?.replace(/\.ink\.md$/i, '') ?? f.path;
      let bestMatch: { page: number; kind: InkNotebookPageKind; date: string } | null = null;
      const order: Record<InkNotebookPageKind, number> = { day: 0, week: 1, month: 2, year: 3, other: 4 };
      for (const [pKey, pd] of Object.entries(parsed.metadata.pageDates)) {
        const pNum = Number(pKey);
        if (!Number.isInteger(pNum) || pNum < 1) continue;
        const matches =
          (pd.kind === 'day' && pd.date === date) ||
          Boolean(pd.startDate && pd.endDate && date >= pd.startDate && date <= pd.endDate);
        if (!matches) continue;
        if (!bestMatch || order[pd.kind] < order[bestMatch.kind] || (order[pd.kind] === order[bestMatch.kind] && pNum < bestMatch.page)) {
          bestMatch = { page: pNum, kind: pd.kind, date: pd.date ?? date };
        }
      }
      if (bestMatch) {
        plannerMatches.push({
          notebookPath: f.path,
          notebookTitle: title,
          page: bestMatch.page,
          kind: bestMatch.kind,
          date: bestMatch.date,
        });
      }
    }

    return {
      date,
      dailyNotePath: dailyRelPath,
      dailyNoteExists,
      plannerMatches,
    };
  }
}
