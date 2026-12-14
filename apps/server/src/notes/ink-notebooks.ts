import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import {
  buildInkNotebookPageMarkdownSummary,
  buildNewInkNotebookPaths,
  canonicalizeInkNotebookPage,
  compactExpiredInkPageTombstones,
  createInkNotebookMarkdown,
  generatePaperPageSpec,
  generatePlannerPageSpec,
  generateUlid,
  INK_PLANNER_DEFAULT_SIZE_PT,
  inkNotebookDirRelPath,
  inkNotebookPageRelPath,
  isInkNotebookPageEmpty,
  isInkNotebookPath,
  MAX_INK_NOTEBOOK_PAGES,
  MAX_INK_NOTEBOOK_PDF_BYTES,
  MAX_INK_PAGE_BYTES,
  normalizeFlaggedNotebookPages,
  normalizeHiddenPdfPages,
  pageSizeForNotebookPage,
  paperTemplateForNotebookPage,
  parseInkNotebookFrontmatter,
  parseInkNotebookPageJson,
  parseInkNotebookPageRelPath,
  parsePlannerDateKey,
  resolveLocalDateParts,
  resolvePaperSizePt,
  resolvePeriodicNoteDestination,
  resolvePlannerDateKeyForQuery,
  serializeInkNotebookPage,
  spliceInkNotebookFrontmatter,
  summarizeNotebookPageSizes,
  syncInkNotebookDateSectionsInMarkdown,
  validateInkNotebookPageData,
  type CreateInkNotebookFromPdfRequest,
  type CreateInkNotebookPaperRequest,
  type CreateInkNotebookPlannerRequest,
  type DetectNotebookDatesRequest,
  type DetectNotebookDatesResponse,
  type DocWorkspace,
  type InkNotebookBackground,
  type InkNotebookCreateResponse,
  type InkNotebookDateDetectionSummary,
  type InkNotebookLayoutPage,
  type InkNotebookLayoutRegion,
  type InkNotebookPageData,
  type InkNotebookPageDate,
  type InkNotebookPageKind,
  type InkNotebookPageMarkdownSummary,
  type InkNotebookPageReadResponse,
  type InkNotebookPagesListResponse,
  type InkNotebookPaperBackground,
  type InkNotebookPdfBackground,
  type InkNotebookPlannerBackground,
  type InkNotebookWrittenPageSummary,
  type InkPaperPageEntry,
  type ManagePaperNotebookPagesRequest,
  type ManagePaperNotebookPagesResponse,
  type ManagePdfNotebookPagesRequest,
  type ManagePdfNotebookPagesResponse,
  type NotebookDailyCrossLinksResponse,
  type NotebookLayoutResponse,
  type SaveInkNotebookPageRequest,
  type SaveInkNotebookPageResponse,
  type TemplateDrawOp,
  type ToggleNotebookFlagRequest,
  type ToggleNotebookFlagResponse,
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
   * `render_ink_page`), returning `null` if unavailable, non-PDF, or outside vault roots.
   */
  async resolveBackgroundPdfAbsPath(vaultId: string, rawNotebookPath: string): Promise<string | null> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok || parsed.metadata.background.kind !== 'pdf' || !parsed.backgroundPath) return null;
    try {
      const resolved = this.docWorkspaces.resolveExistingPath(vaultId, parsed.backgroundPath);
      const st = fs.lstatSync(resolved.absPath);
      return st.isFile() ? resolved.absPath : null;
    } catch {
      return null;
    }
  }

  /**
   * PA-300: Resolves vector template drawing ops (`TemplateDrawOp[]`) for a
   * generated planner or blank/paper notebook page so `render_ink_page` renders
   * the exact template background underneath ink, stickers, and text boxes.
   */
  async resolveTemplateDrawOps(
    vaultId: string,
    rawNotebookPath: string,
    opts: { page?: number; pageKey?: string },
  ): Promise<TemplateDrawOp[] | null> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok) return null;
    const bg = parsed.metadata.background;
    if (bg.kind === 'planner') {
      const key = opts.pageKey ?? String(bg.startYear);
      const spec = generatePlannerPageSpec(key, {
        template: bg.template,
        weekStart: bg.weekStart,
        widthPt: bg.defaultSize[0],
        heightPt: bg.defaultSize[1],
      });
      return spec.drawOps;
    }
    if (bg.kind === 'paper') {
      const selector = opts.pageKey ?? opts.page ?? 1;
      const [widthPt, heightPt] = pageSizeForNotebookPage(bg, selector);
      const template = paperTemplateForNotebookPage(bg, selector);
      return generatePaperPageSpec({ template, widthPt, heightPt }).drawOps;
    }
    return null;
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
   * PA-300: Creates a generated planner notebook (`kind: 'planner'`) with
   * open-ended date-keyed sparse storage (zero page files created upfront) and
   * native PA-297 layout regions.
   */
  async createPlannerNotebook(
    vaultId: string,
    input: CreateInkNotebookPlannerRequest,
  ): Promise<InkNotebookCreateResponse> {
    this.requireNotesVault(vaultId);
    const rawName = input.name.trim();
    if (!rawName) {
      throw new InkNotebookError('Notebook name is required.', 'bad_request', 400);
    }

    return this.runUnderSyncLock(vaultId, async () => {
      const dir = (input.dir ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.$/, '')
        .replace(/^\/+|\/+$/g, '');
      const planned = buildNewInkNotebookPaths(dir, rawName);

      const nbTarget = this.docWorkspaces.resolveCreatablePath(vaultId, planned.notebookPath);
      if (fs.existsSync(nbTarget.absPath)) {
        throw new DocWorkspaceAlreadyExistsError(`Notebook already exists: ${nbTarget.relPath}`);
      }

      const inkDirResolved = this.docWorkspaces.resolveCreatablePath(vaultId, planned.inkDirPath, {
        isDir: true,
      });
      if (!fs.existsSync(inkDirResolved.absPath)) {
        this.docWorkspaces.mkdir(vaultId, planned.inkDirPath);
      }

      const background: InkNotebookPlannerBackground = {
        kind: 'planner',
        template: input.template ?? 'pro-daily',
        startYear: input.startYear,
        weekStart: input.weekStart ?? 'sunday',
        defaultSize: input.defaultSize ?? [INK_PLANNER_DEFAULT_SIZE_PT[0], INK_PLANNER_DEFAULT_SIZE_PT[1]],
      };
      const markdown = createInkNotebookMarkdown({
        title: planned.title,
        background,
        datesConfirmed: true,
      });
      const notebook = await this.docWorkspaces.createTextFile(
        vaultId,
        planned.notebookPath,
        markdown,
        'user',
      );

      this.logger?.info?.(
        {
          vaultId,
          notebookPath: notebook.path,
          kind: 'planner',
          startYear: background.startYear,
          weekStart: background.weekStart,
          template: background.template,
        },
        'created generated planner ink notebook',
      );

      return {
        notebook,
        pdfPath: null,
        inkDirPath: inkNotebookDirRelPath(notebook.path),
        background,
      };
    });
  }

  /**
   * PA-300: Creates a blank / paper ink notebook (`kind: 'paper'`) with sparse
   * stable-ID pages (`p_<id>.json` created only once written on).
   */
  async createPaperNotebook(
    vaultId: string,
    input: CreateInkNotebookPaperRequest,
  ): Promise<InkNotebookCreateResponse> {
    this.requireNotesVault(vaultId);
    const rawName = input.name.trim();
    if (!rawName) {
      throw new InkNotebookError('Notebook name is required.', 'bad_request', 400);
    }

    const defaultSize = resolvePaperSizePt({
      preset: input.sizePreset ?? 'a4',
      orientation: input.orientation ?? 'portrait',
      customSize: input.customSize,
    });
    const defaultTemplate = input.template ?? 'lined';
    const initialCount = Math.max(1, Math.min(50, input.initialPages ?? 1));
    const pages: InkPaperPageEntry[] = [];
    for (let i = 0; i < initialCount; i++) {
      pages.push({ id: `p_${generateUlid().toLowerCase()}` });
    }

    return this.runUnderSyncLock(vaultId, async () => {
      const dir = (input.dir ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.$/, '')
        .replace(/^\/+|\/+$/g, '');
      const planned = buildNewInkNotebookPaths(dir, rawName);

      const nbTarget = this.docWorkspaces.resolveCreatablePath(vaultId, planned.notebookPath);
      if (fs.existsSync(nbTarget.absPath)) {
        throw new DocWorkspaceAlreadyExistsError(`Notebook already exists: ${nbTarget.relPath}`);
      }

      const inkDirResolved = this.docWorkspaces.resolveCreatablePath(vaultId, planned.inkDirPath, {
        isDir: true,
      });
      if (!fs.existsSync(inkDirResolved.absPath)) {
        this.docWorkspaces.mkdir(vaultId, planned.inkDirPath);
      }

      const background: InkNotebookPaperBackground = {
        kind: 'paper',
        defaultTemplate,
        defaultSize,
        pageCount: pages.length,
        pages,
      };
      const markdown = createInkNotebookMarkdown({
        title: planned.title,
        background,
      });
      const notebook = await this.docWorkspaces.createTextFile(
        vaultId,
        planned.notebookPath,
        markdown,
        'user',
      );

      this.logger?.info?.(
        {
          vaultId,
          notebookPath: notebook.path,
          kind: 'paper',
          defaultTemplate,
          pageCount: pages.length,
        },
        'created paper ink notebook',
      );

      return {
        notebook,
        pdfPath: null,
        inkDirPath: inkNotebookDirRelPath(notebook.path),
        background,
      };
    });
  }

  /**
   * PA-300: Add, duplicate, delete, reorder, or change template on pages of a
   * blank/paper notebook. Sparse invariant preserved: unwritten pages never
   * create `.ink/*.json` files, and reorders update `.ink.md` frontmatter only
   * without renaming any page JSON files (keeping git-sync auto-merge intact).
   */
  async managePaperNotebookPages(
    vaultId: string,
    input: ManagePaperNotebookPagesRequest,
  ): Promise<ManagePaperNotebookPagesResponse> {
    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, input.path);
    const inkDirPath = inkNotebookDirRelPath(notebookPath);

    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
      const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
      if (!parsed.ok) {
        throw new InkNotebookError(parsed.error, 'bad_request', 400);
      }
      if (parsed.metadata.background.kind !== 'paper') {
        throw new InkNotebookError(
          'Page add/duplicate/reorder/delete/template operations are only supported on blank/paper notebooks.',
          'bad_request',
          400,
        );
      }

      const bg = parsed.metadata.background;
      const nextPages: InkPaperPageEntry[] = bg.pages.map((p) => ({ ...p }));
      let addedPageId: string | undefined;
      const action = input.action;

      if (action.op === 'add') {
        if (nextPages.length >= MAX_INK_NOTEBOOK_PAGES) {
          throw new InkNotebookError(
            `Notebook already has the maximum ${MAX_INK_NOTEBOOK_PAGES} pages.`,
            'too_large',
            413,
          );
        }
        const newId = `p_${generateUlid().toLowerCase()}`;
        const newEntry: InkPaperPageEntry = {
          id: newId,
          ...(action.template && action.template !== bg.defaultTemplate ? { template: action.template } : {}),
          ...(action.size ? { size: action.size } : {}),
        };
        if (action.afterPageId) {
          const idx = nextPages.findIndex((p) => p.id === action.afterPageId);
          if (idx >= 0) nextPages.splice(idx + 1, 0, newEntry);
          else nextPages.push(newEntry);
        } else {
          nextPages.push(newEntry);
        }
        addedPageId = newId;
      } else if (action.op === 'duplicate') {
        if (nextPages.length >= MAX_INK_NOTEBOOK_PAGES) {
          throw new InkNotebookError(
            `Notebook already has the maximum ${MAX_INK_NOTEBOOK_PAGES} pages.`,
            'too_large',
            413,
          );
        }
        const idx = nextPages.findIndex((p) => p.id === action.pageId);
        if (idx < 0) {
          throw new InkNotebookError(`Page "${action.pageId}" not found.`, 'not_found', 404);
        }
        const srcEntry = nextPages[idx]!;
        const newId = `p_${generateUlid().toLowerCase()}`;
        const dupEntry: InkPaperPageEntry = {
          id: newId,
          ...(srcEntry.template ? { template: srcEntry.template } : {}),
          ...(srcEntry.size ? { size: [...srcEntry.size] as [number, number] } : {}),
        };
        nextPages.splice(idx + 1, 0, dupEntry);
        addedPageId = newId;

        // Copy ink file ONLY if the source page has been written on (sparse storage!).
        const srcRel = inkNotebookPageRelPath(notebookPath, srcEntry.id);
        const srcAbs = path.join(vaultRealPath, ...srcRel.split('/'));
        if (fs.existsSync(srcAbs)) {
          const srcDoc = await this.docWorkspaces.readTextFile(vaultId, srcRel).catch(() => null);
          if (srcDoc) {
            const parsedSrc = parseInkNotebookPageJson(srcDoc.content);
            if (parsedSrc.ok && !isInkNotebookPageEmpty(parsedSrc.page)) {
              const nowIso = new Date().toISOString();
              const copied: InkNotebookPageData = canonicalizeInkNotebookPage({
                version: parsedSrc.page.version,
                page: 1,
                pageKey: newId,
                widthPt: parsedSrc.page.widthPt,
                heightPt: parsedSrc.page.heightPt,
                strokes: parsedSrc.page.strokes.map((s) => ({
                  ...s,
                  id: generateUlid(),
                  createdAt: nowIso,
                  updatedAt: nowIso,
                })),
                ...(parsedSrc.page.stickers?.length
                  ? {
                      stickers: parsedSrc.page.stickers.map((st) => ({
                        ...st,
                        id: `stk_${generateUlid()}`,
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      })),
                    }
                  : {}),
                ...(parsedSrc.page.textBoxes?.length
                  ? {
                      textBoxes: parsedSrc.page.textBoxes.map((tb) => ({
                        ...tb,
                        id: `tb_${generateUlid()}`,
                        createdAt: nowIso,
                        updatedAt: nowIso,
                      })),
                    }
                  : {}),
                updatedAt: nowIso,
              });
              const inkDirAbs = path.join(vaultRealPath, ...inkDirPath.split('/'));
              if (!fs.existsSync(inkDirAbs)) {
                this.docWorkspaces.mkdir(vaultId, inkDirPath);
              }
              await this.docWorkspaces.createTextFile(
                vaultId,
                inkNotebookPageRelPath(notebookPath, newId),
                serializeInkNotebookPage(copied),
                'user',
              );
            }
          }
        }
      } else if (action.op === 'delete') {
        if (nextPages.length <= 1) {
          throw new InkNotebookError('Cannot delete the last remaining page of a notebook.', 'bad_request', 400);
        }
        const idx = nextPages.findIndex((p) => p.id === action.pageId);
        if (idx < 0) {
          throw new InkNotebookError(`Page "${action.pageId}" not found.`, 'not_found', 404);
        }
        nextPages.splice(idx, 1);

        // Remove page JSON if it exists on disk.
        const pageRel = inkNotebookPageRelPath(notebookPath, action.pageId);
        const pageAbs = path.join(vaultRealPath, ...pageRel.split('/'));
        if (fs.existsSync(pageAbs)) {
          try {
            this.docWorkspaces.deleteFile(vaultId, pageRel, { actor: 'user' });
          } catch {
            // ignore if already removed
          }
        }
      } else if (action.op === 'reorder') {
        if (action.pageIds.length !== nextPages.length) {
          throw new InkNotebookError(
            'Reorder pageIds must include every page in the notebook exactly once.',
            'bad_request',
            400,
          );
        }
        const byId = new Map(nextPages.map((p) => [p.id, p]));
        const seen = new Set<string>();
        const reordered: InkPaperPageEntry[] = [];
        for (const pid of action.pageIds) {
          const entry = byId.get(pid);
          if (!entry || seen.has(pid)) {
            throw new InkNotebookError(`Invalid or duplicate pageId "${pid}" in reorder list.`, 'bad_request', 400);
          }
          seen.add(pid);
          reordered.push(entry);
        }
        nextPages.splice(0, nextPages.length, ...reordered);
      } else if (action.op === 'set_template') {
        const entry = nextPages.find((p) => p.id === action.pageId);
        if (!entry) {
          throw new InkNotebookError(`Page "${action.pageId}" not found.`, 'not_found', 404);
        }
        if (action.template === bg.defaultTemplate) {
          delete entry.template;
        } else {
          entry.template = action.template;
        }
        if (action.size) {
          entry.size = action.size;
        }
      }

      const nextBg: InkNotebookPaperBackground = {
        kind: 'paper',
        defaultTemplate: bg.defaultTemplate,
        defaultSize: bg.defaultSize,
        pageCount: nextPages.length,
        pages: nextPages,
      };
      const nextMd = spliceInkNotebookFrontmatter(doc.content, { background: nextBg });
      const saved = await this.docWorkspaces.saveTextFile(vaultId, notebookPath, nextMd, doc.version, 'user');
      await this.syncDateHeadedSectionsUnlocked(vaultId, notebookPath, 'user').catch(() => undefined);

      return {
        ok: true,
        notebookPath,
        version: saved.version,
        background: nextBg,
        ...(addedPageId ? { addedPageId } : {}),
      };
    });
  }

  /**
   * Hide or restore 1-based pages in a PDF-backed ink notebook's view without
   * modifying the underlying immutable PDF or deleting any `.ink/page-NNNN.json`
   * stroke files.
   */
  async managePdfNotebookPages(
    vaultId: string,
    input: ManagePdfNotebookPagesRequest,
  ): Promise<ManagePdfNotebookPagesResponse> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, input.path);

    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
      const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
      if (!parsed.ok) {
        throw new InkNotebookError(parsed.error, 'bad_request', 400);
      }
      if (parsed.metadata.background.kind !== 'pdf') {
        throw new InkNotebookError(
          'Hiding or restoring PDF pages is only supported on PDF-backed ink notebooks.',
          'bad_request',
          400,
        );
      }

      const bg = parsed.metadata.background;
      const hiddenSet = new Set(normalizeHiddenPdfPages(bg.hiddenPages, bg.pageCount));
      const action = input.action;

      if (action.op === 'hide') {
        if (action.page < 1 || action.page > bg.pageCount) {
          throw new InkNotebookError(
            `Page ${action.page} is out of range (1..${bg.pageCount}).`,
            'bad_request',
            400,
          );
        }
        if (!hiddenSet.has(action.page) && hiddenSet.size + 1 >= bg.pageCount) {
          throw new InkNotebookError(
            'Cannot remove the last remaining visible page of a notebook.',
            'bad_request',
            400,
          );
        }
        hiddenSet.add(action.page);
      } else if (action.op === 'restore') {
        if (action.page < 1 || action.page > bg.pageCount) {
          throw new InkNotebookError(
            `Page ${action.page} is out of range (1..${bg.pageCount}).`,
            'bad_request',
            400,
          );
        }
        hiddenSet.delete(action.page);
      } else {
        hiddenSet.clear();
      }

      const nextHidden = normalizeHiddenPdfPages([...hiddenSet], bg.pageCount);
      const nextBg: InkNotebookPdfBackground = {
        kind: 'pdf',
        file: bg.file,
        pageCount: bg.pageCount,
        defaultSize: bg.defaultSize,
        ...(bg.pageSizes ? { pageSizes: bg.pageSizes } : {}),
        ...(nextHidden.length > 0 ? { hiddenPages: nextHidden } : {}),
      };
      const nextMd = spliceInkNotebookFrontmatter(doc.content, { background: nextBg });
      const saved = await this.docWorkspaces.saveTextFile(vaultId, notebookPath, nextMd, doc.version, 'user');

      return {
        ok: true,
        notebookPath,
        version: saved.version,
        background: nextBg,
      };
    });
  }

  /**
   * Toggle bookmark / flag state for a single page key (`"1"`, `"p_..."`, or `"2027-12-14"`)
   * in `.ink.md` frontmatter `flaggedPages`.
   */
  async setPageFlagged(
    vaultId: string,
    input: ToggleNotebookFlagRequest,
  ): Promise<ToggleNotebookFlagResponse> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, input.path);

    return this.runUnderSyncLock(vaultId, async () => {
      const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
      const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
      if (!parsed.ok) {
        throw new InkNotebookError(parsed.error, 'bad_request', 400);
      }

      const flagSet = new Set(normalizeFlaggedNotebookPages(parsed.metadata.flaggedPages));
      if (input.flagged) {
        flagSet.add(input.pageKey);
      } else {
        flagSet.delete(input.pageKey);
      }
      const nextFlagged = normalizeFlaggedNotebookPages([...flagSet]);
      const nextMd = spliceInkNotebookFrontmatter(doc.content, {
        flaggedPages: nextFlagged.length > 0 ? nextFlagged : null,
      });
      const saved = await this.docWorkspaces.saveTextFile(vaultId, notebookPath, nextMd, doc.version, 'user');

      return {
        ok: true,
        notebookPath,
        version: saved.version,
        flaggedPages: nextFlagged,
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
          ...(parsedPath.pageKey ? { pageKey: parsedPath.pageKey } : {}),
          path: pageRelPath,
          version,
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      } catch {
        // Skip transiently vanished file.
      }
    }

    writtenPages.sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      return (a.pageKey ?? '').localeCompare(b.pageKey ?? '');
    });
    return { notebookPath, inkDirPath, writtenPages };
  }

  /**
   * Resolves a caller's `(page, pageKey)` into a concrete storage filename key
   * and canonical `(pageNum, effectivePageKey)` for PDF, generated planner, and
   * paper notebooks.
   */
  private async resolvePageStorageKey(
    vaultId: string,
    notebookPath: string,
    page: number,
    pageKey?: string,
  ): Promise<{
    background: InkNotebookBackground;
    pageNum: number;
    pageKey: string | undefined;
    pageRelPath: string;
  }> {
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok) {
      throw new InkNotebookError(parsed.error, 'bad_request', 400);
    }
    const bg = parsed.metadata.background;

    if (bg.kind === 'planner') {
      const key = (pageKey ?? '').trim();
      if (!key || !parsePlannerDateKey(key, bg.weekStart)) {
        throw new InkNotebookError(
          `Generated planner requires a valid date pageKey (e.g. "2027", "2027-12", "2027-W50", "2027-12-14"); got "${key}".`,
          'bad_request',
          400,
        );
      }
      return {
        background: bg,
        pageNum: 1,
        pageKey: key,
        pageRelPath: inkNotebookPageRelPath(notebookPath, key),
      };
    }

    if (bg.kind === 'paper') {
      let entry: InkPaperPageEntry | undefined;
      let idx = -1;
      if (pageKey && pageKey.trim()) {
        idx = bg.pages.findIndex((p) => p.id === pageKey.trim());
        entry = idx >= 0 ? bg.pages[idx] : undefined;
      }
      if (!entry && Number.isInteger(page) && page >= 1 && page <= bg.pages.length) {
        idx = page - 1;
        entry = bg.pages[idx];
      }
      if (!entry) {
        throw new InkNotebookError(
          `Paper notebook page not found (page=${page}, pageKey=${pageKey ?? 'none'}).`,
          'not_found',
          404,
        );
      }
      return {
        background: bg,
        pageNum: idx + 1,
        pageKey: entry.id,
        pageRelPath: inkNotebookPageRelPath(notebookPath, entry.id),
      };
    }

    // PDF notebook (PA-296..PA-299 unchanged)
    if (!Number.isInteger(page) || page < 1 || page > MAX_INK_NOTEBOOK_PAGES) {
      throw new InkNotebookError(
        `Page number must be an integer between 1 and ${MAX_INK_NOTEBOOK_PAGES}.`,
        'bad_request',
        400,
      );
    }
    return {
      background: bg,
      pageNum: page,
      pageKey: undefined,
      pageRelPath: inkNotebookPageRelPath(notebookPath, page),
    };
  }

  /**
   * Reads a single page's JSON (`page-NNNN.json`, `<dateKey>.json`, or `p_<id>.json`)
   * through `DocWorkspaceService`. Untouched pages return `{ exists: false, version: null, data: null, state: 'ok' }`.
   * Corrupt or newer-schema files return `state: 'invalid'` without modifying disk.
   */
  async readPage(
    vaultId: string,
    rawNotebookPath: string,
    page: number,
    pageKey?: string,
  ): Promise<InkNotebookPageReadResponse> {
    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const resolvedKey = await this.resolvePageStorageKey(vaultId, notebookPath, page, pageKey);
    const pageRelPath = resolvedKey.pageRelPath;
    const pageAbsPath = path.join(vaultRealPath, ...pageRelPath.split('/'));

    if (!fs.existsSync(pageAbsPath)) {
      return {
        exists: false,
        path: pageRelPath,
        page: resolvedKey.pageNum,
        ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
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
        page: resolvedKey.pageNum,
        ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
        version: doc.version,
        data: null,
        state: 'invalid',
        error: parsed.error,
      };
    }
    if (resolvedKey.pageKey) {
      if (parsed.page.pageKey && parsed.page.pageKey !== resolvedKey.pageKey) {
        return {
          exists: true,
          path: pageRelPath,
          page: resolvedKey.pageNum,
          pageKey: resolvedKey.pageKey,
          version: doc.version,
          data: null,
          state: 'invalid',
          error: `Page file header reports pageKey "${parsed.page.pageKey}", expected "${resolvedKey.pageKey}".`,
        };
      }
    } else if (parsed.page.page !== resolvedKey.pageNum) {
      return {
        exists: true,
        path: pageRelPath,
        page: resolvedKey.pageNum,
        version: doc.version,
        data: null,
        state: 'invalid',
        error: `Page file header reports page ${parsed.page.page}, expected ${resolvedKey.pageNum}.`,
      };
    }

    return {
      exists: true,
      path: pageRelPath,
      page: resolvedKey.pageNum,
      ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
      version: doc.version,
      data: parsed.page,
      state: 'ok',
    };
  }

  /**
   * Validates, canonicalizes, compacts expired tombstones, and saves a single
   * notebook page (`page-NNNN.json`, `<dateKey>.json`, or `p_<id>.json`)
   * through `DocWorkspaceService` under `NotesSyncService.withVaultWriteLock`.
   */
  async savePage(
    vaultId: string,
    input: SaveInkNotebookPageRequest,
    actor: DocMutationActor = 'user',
    nowMs = Date.now(),
  ): Promise<SaveInkNotebookPageResponse> {
    const { relPath: notebookPath, vaultRealPath } = this.requireNotebookManifest(vaultId, input.path);
    const resolvedKey = await this.resolvePageStorageKey(
      vaultId,
      notebookPath,
      input.page,
      input.pageKey ?? input.data.pageKey,
    );

    if (!resolvedKey.pageKey && input.data.page !== input.page) {
      throw new InkNotebookError(
        `Request page (${input.page}) does not match data.page (${input.data.page}).`,
        'bad_request',
        400,
      );
    }

    const normalizedInputData: InkNotebookPageData = resolvedKey.pageKey
      ? { ...input.data, page: 1, pageKey: resolvedKey.pageKey }
      : input.data;

    const validated = validateInkNotebookPageData(normalizedInputData);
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

    const inkDirPath = inkNotebookDirRelPath(notebookPath);
    const pageRelPath = resolvedKey.pageRelPath;
    const pageAbsPath = path.join(vaultRealPath, ...pageRelPath.split('/'));

    return this.runUnderSyncLock(vaultId, async () => {
      if (input.baseVersion === null) {
        // Sparse storage invariant: never create a file for an empty untouched page.
        if (isInkNotebookPageEmpty(canonical) && !fs.existsSync(pageAbsPath)) {
          return {
            ok: true,
            path: pageRelPath,
            page: resolvedKey.pageNum,
            ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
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
        this.recognition?.schedulePage(vaultId, notebookPath, resolvedKey.pageNum, resolvedKey.pageKey);
        return {
          ok: true,
          path: created.path,
          page: resolvedKey.pageNum,
          ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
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
        this.recognition?.schedulePage(vaultId, notebookPath, resolvedKey.pageNum, resolvedKey.pageKey);
      }
      return {
        ok: true,
        path: saved.path,
        page: resolvedKey.pageNum,
        ...(resolvedKey.pageKey ? { pageKey: resolvedKey.pageKey } : {}),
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

    const bg = parsed.metadata.background;
    const pageDates = parsed.metadata.pageDates ?? {};
    const list = this.listWrittenPages(vaultId, notebookPath);
    const summaries: InkNotebookPageMarkdownSummary[] = [];

    for (const wp of list.writtenPages) {
      const pageDoc = await this.docWorkspaces.readTextFile(vaultId, wp.path).catch(() => null);
      if (!pageDoc) continue;
      const parsedPage = parseInkNotebookPageJson(pageDoc.content);
      if (!parsedPage.ok) continue;
      const pData = parsedPage.page;
      const liveStrokeIds = new Set(pData.strokes.map((s) => s.id));
      const recognizedGroups = this.recognition
        ? this.recognition.getPageRecognizedLines(vaultId, notebookPath, wp.page, liveStrokeIds, wp.pageKey)
        : [];
      const summary = buildInkNotebookPageMarkdownSummary({
        page: wp.page,
        ...(wp.pageKey ? { pageKey: wp.pageKey } : {}),
        pageData: pData,
        background: bg,
        pageDates,
        ...(recognizedGroups.length > 0 ? { recognizedGroups } : {}),
      });
      if (summary) summaries.push(summary);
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
    if (!parsed.ok || parsed.metadata.background.kind !== 'pdf' || !parsed.backgroundPath) {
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
   * Resolves `{ page, pageKey, date, view }` to the best matching page & native
   * layout regions inside a PDF, generated planner, or paper notebook.
   */
  async resolveNotebookPageForDate(
    vaultId: string,
    rawNotebookPath: string,
    opts: { page?: number; pageKey?: string; date?: string; view?: InkNotebookPageKind },
  ): Promise<{
    notebookPath: string;
    page: number;
    pageKey?: string;
    pageDate: InkNotebookPageDate | null;
    regions: InkNotebookLayoutRegion[];
    widthPt: number;
    heightPt: number;
    fromCache: boolean;
  }> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok) {
      throw new InkNotebookError(parsed.error, 'bad_request', 400);
    }

    const bg = parsed.metadata.background;
    const overrides = parsed.metadata.regionOverrides ?? {};

    // ---- PA-300: Generated planner notebook (native layout regions, zero detection) ----
    if (bg.kind === 'planner') {
      const dateKey =
        opts.pageKey?.trim() ||
        resolvePlannerDateKeyForQuery({
          date: opts.date,
          view: opts.view,
          startYear: bg.startYear,
          weekStart: bg.weekStart,
        });
      if (!dateKey || !parsePlannerDateKey(dateKey, bg.weekStart)) {
        throw new InkNotebookError(
          `Invalid planner date or key "${opts.pageKey ?? opts.date ?? ''}" for "${notebookPath}".`,
          'not_found',
          404,
        );
      }
      const spec = generatePlannerPageSpec(dateKey, {
        template: bg.template,
        weekStart: bg.weekStart,
        widthPt: bg.defaultSize[0],
        heightPt: bg.defaultSize[1],
      });
      const manualRegs = overrides[dateKey];
      const mergedRegions: InkNotebookLayoutRegion[] =
        manualRegs && manualRegs.length > 0
          ? [
              ...spec.regions.filter((r) => !manualRegs.some((m) => m.id === r.id)),
              ...manualRegs,
            ]
          : spec.regions;
      return {
        notebookPath,
        page: 1,
        pageKey: dateKey,
        pageDate: spec.pageDate,
        regions: mergedRegions,
        widthPt: spec.widthPt,
        heightPt: spec.heightPt,
        fromCache: false,
      };
    }

    // ---- PA-300: Blank / paper notebook ----
    if (bg.kind === 'paper') {
      const pageDates = parsed.metadata.pageDates ?? {};
      let idx = -1;
      if (opts.pageKey?.trim()) {
        idx = bg.pages.findIndex((p) => p.id === opts.pageKey!.trim());
      } else if (opts.page !== undefined) {
        idx = opts.page - 1;
      } else if (opts.date) {
        for (const [k, pd] of Object.entries(pageDates)) {
          if (pd.date === opts.date) {
            idx = Number(k) - 1;
            break;
          }
        }
      } else {
        idx = 0;
      }
      if (idx < 0 || idx >= bg.pages.length) {
        throw new InkNotebookError(
          `No matching page in paper notebook "${notebookPath}" (pages: 1..${bg.pages.length}).`,
          'not_found',
          404,
        );
      }
      const entry = bg.pages[idx]!;
      const [widthPt, heightPt] = pageSizeForNotebookPage(bg, entry.id);
      const manualRegs = overrides[entry.id] ?? overrides[String(idx + 1)] ?? [];
      return {
        notebookPath,
        page: idx + 1,
        pageKey: entry.id,
        pageDate: pageDates[String(idx + 1)] ?? null,
        regions: manualRegs,
        widthPt,
        heightPt,
        fromCache: false,
      };
    }

    // ---- PDF-backed notebook (PA-296..PA-299 unchanged) ----
    const { metadata, regionsByPage, fromCache } = await this.loadOrBuildNotebookLayoutMap(vaultId, notebookPath);
    const pdfBg = metadata.metadata.background;
    if (pdfBg.kind !== 'pdf') {
      throw new InkNotebookError('Notebook has no valid PDF background.', 'bad_request', 400);
    }
    const pageDates = metadata.metadata.pageDates ?? {};

    let resolvedPage: number | null = opts.page ?? null;

    if (resolvedPage === null && opts.date) {
      const targetDate = opts.date.trim();
      const targetView = opts.view;

      // First check if a derived region on a page matching `targetView` holds `targetDate`
      // (crucial when a planner has multiple `yc_N` year views or month views).
      const candidatePages: number[] = [];
      for (let p = 1; p <= pdfBg.pageCount; p++) {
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

    if (resolvedPage === null || resolvedPage < 1 || resolvedPage > pdfBg.pageCount) {
      throw new InkNotebookError(
        opts.date
          ? `No page in "${notebookPath}" matches date "${opts.date}"${opts.view ? ` (view=${opts.view})` : ''}.`
          : `Page number must be between 1 and ${pdfBg.pageCount}.`,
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

    const sizeOverride = pdfBg.pageSizes?.[key];
    const widthPt = sizeOverride ? sizeOverride[0] : pdfBg.defaultSize[0];
    const heightPt = sizeOverride ? sizeOverride[1] : pdfBg.defaultSize[1];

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
    opts: { page?: number; pageKey?: string; date?: string; view?: InkNotebookPageKind },
  ): Promise<NotebookLayoutResponse> {
    return this.resolveNotebookPageForDate(vaultId, rawNotebookPath, opts);
  }

  async listNotebookLayouts(
    vaultId: string,
    rawNotebookPath: string,
  ): Promise<InkNotebookLayoutPage[]> {
    const { relPath: notebookPath } = this.requireNotebookManifest(vaultId, rawNotebookPath);
    const doc = await this.docWorkspaces.readTextFile(vaultId, notebookPath);
    const parsed = parseInkNotebookFrontmatter(doc.content, notebookPath);
    if (!parsed.ok) return [];
    const bg = parsed.metadata.background;

    if (bg.kind === 'planner') {
      // Return startYear overview + any written date pages
      const keys = new Set<string>([String(bg.startYear)]);
      for (const wp of this.listWrittenPages(vaultId, notebookPath).writtenPages) {
        if (wp.pageKey) keys.add(wp.pageKey);
      }
      const out: InkNotebookLayoutPage[] = [];
      for (const key of keys) {
        if (!parsePlannerDateKey(key, bg.weekStart)) continue;
        const spec = generatePlannerPageSpec(key, {
          template: bg.template,
          weekStart: bg.weekStart,
          widthPt: bg.defaultSize[0],
          heightPt: bg.defaultSize[1],
        });
        out.push({
          page: 1,
          pageKey: key,
          widthPt: spec.widthPt,
          heightPt: spec.heightPt,
          pageDate: spec.pageDate,
          regions: spec.regions,
        });
      }
      return out;
    }

    if (bg.kind === 'paper') {
      const pageDates = parsed.metadata.pageDates ?? {};
      const overrides = parsed.metadata.regionOverrides ?? {};
      return bg.pages.map((entry, i) => {
        const [w, h] = pageSizeForNotebookPage(bg, entry.id);
        return {
          page: i + 1,
          pageKey: entry.id,
          widthPt: w,
          heightPt: h,
          pageDate: pageDates[String(i + 1)] ?? null,
          regions: overrides[entry.id] ?? overrides[String(i + 1)] ?? [],
        };
      });
    }

    const { metadata, regionsByPage } = await this.loadOrBuildNotebookLayoutMap(vaultId, notebookPath);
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
      if (!parsed.ok) continue;
      const title = f.path.split('/').pop()?.replace(/\.ink\.md$/i, '') ?? f.path;
      if (parsed.metadata.background.kind === 'planner') {
        plannerMatches.push({
          notebookPath: f.path,
          notebookTitle: title,
          page: 1,
          pageKey: date,
          kind: 'day',
          date,
        });
        continue;
      }
      if (!parsed.metadata.pageDates) continue;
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
