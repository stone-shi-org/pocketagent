import {
  ANNOTATION_COLORS,
  INK_PAGE_COORD_MAX_PT,
  INK_PAGE_COORD_MIN_PT,
  INK_PAGE_SCHEMA_VERSION,
  MAX_ANNOTATION_BODY_CHARS,
  MAX_ANNOTATION_QUOTE_EXACT_CHARS,
  MAX_INK_PAGE_POINTS_PER_STROKE,
  MAX_INK_PAGE_STROKES,
  MAX_INK_STROKES,
  buildNewInkNotebookPaths,
  generateUlid,
  parseInkNotebookFrontmatter,
  type CreateInkNotebookFromPdfRequest,
  type CreateNoteAnnotationRequest,
  type InkNotebookCreateResponse,
  type InkNotebookPageData,
  type InkNotebookPoint,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
  type NoteAnnotation,
  type NoteAnnotationColor,
  type NoteAnnotationInkData,
  type NoteAnnotationInkPoint,
  type NoteAnnotationInkStroke,
  type NoteAnnotationsListResponse,
  type NoteDocumentResponse,
  type UpdateNoteAnnotationRequest,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import type {
  NativePdfInkActionPayload,
  NativePdfInkPageResult,
  NativePdfInkPageSeed,
  NativePdfInkStroke,
} from '../native-bridge.js';
import { InkPageSaveQueue, type InkPageSaveQueueApi } from './ink-page-save-queue.js';
import {
  decodeNativeInkBase64,
  formatNativeInkFilename,
  isValidPngBytes,
} from './native-ink.js';
import { runAnnotationMutationWithRetry } from './useNoteAnnotations.js';

/**
 * PA-355 (Phase 4F): Round-trip coordinate alignment & non-destructive sidecar
 * persistence between native iPad `PDFView` + `PKCanvasView` (`NativePdfInkView`)
 * and PocketAgent's existing ink formats:
 *
 * 1. PDF-backed ink notebooks (`<notebook>.ink/page-NNNN.json`, Schema v2 top-left PDF pt)
 * 2. Non-destructive `.annotations/` sidecars (`.annotations/<note>.json` +
 *    `.annotations/<note>.ink/<id>.json`, Schema v1 normalized `[0, 1]` coordinates)
 */

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const STROKE_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const PDF_PAGE_TARGET_REF_RE = /^pdf-page:([1-9]\d{0,5})$/;
const VALID_ANN_COLORS = new Set<string>(ANNOTATION_COLORS);

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function round(value: number, places: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** places;
  const out = Math.round(value * factor) / factor;
  return Object.is(out, -0) ? 0 : out;
}

function sanitizeStrokeId(raw: string, fallbackFactory: () => string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.:-]+/g, '').slice(0, 80);
  if (cleaned && STROKE_ID_RE.test(cleaned)) return cleaned;
  const generated = String(fallbackFactory()).replace(/[^A-Za-z0-9_.:-]+/g, '').slice(0, 74) || 'stroke';
  return `pk_${generated}`;
}

export function pdfPageTargetRef(page: number): string {
  const p = Number.isInteger(page) && page >= 1 ? page : 1;
  return `pdf-page:${p}`;
}

export function parsePdfPageTargetRef(targetRef: string | null | undefined): number | null {
  if (!targetRef) return null;
  const match = PDF_PAGE_TARGET_REF_RE.exec(targetRef.trim());
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/**
 * Converts existing `InkNotebookStroke[]` (Schema v2 top-left PDF points) for one
 * page into a normalized `[0, 1]` `NativePdfInkPageSeed` for `NativePdfInkView`.
 */
export function inkNotebookPageToNativePdfSeed(
  page: number,
  widthPt: number,
  heightPt: number,
  strokes: readonly InkNotebookStroke[],
): NativePdfInkPageSeed {
  const safeW = Number.isFinite(widthPt) && widthPt > 0 ? widthPt : 612;
  const safeH = Number.isFinite(heightPt) && heightPt > 0 ? heightPt : 792;

  const seededStrokes: NativePdfInkStroke[] = [];
  for (const s of strokes.slice(0, MAX_INK_PAGE_STROKES)) {
    const points = s.points.slice(0, MAX_INK_PAGE_POINTS_PER_STROKE).map((pt) => {
      const xPt = clamp(pt[0], INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT);
      const yPt = clamp(pt[1], INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT);
      return {
        x: round(clamp(xPt / safeW, 0, 1), 5),
        y: round(clamp(yPt / safeH, 0, 1), 5),
        xPt: round(xPt, 2),
        yPt: round(yPt, 2),
        pressure: round(clamp(pt[2], 0, 2), 3),
        tiltX: round(clamp(pt[3], -90, 90), 2),
        tiltY: round(clamp(pt[4], -90, 90), 2),
        tOffsetMs: round(clamp(pt[5], 0, 86_400_000), 1),
      };
    });
    if (points.length === 0) continue;
    seededStrokes.push({
      id: s.id,
      inkType: s.tool === 'highlighter' ? 'marker' : 'pen',
      mappedTool: s.tool,
      color: s.color.toLowerCase(),
      opacity: round(clamp(s.opacity, 0.05, 1), 3),
      widthPt: round(clamp(s.widthPt, 0.5, 256), 2),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      points,
    });
  }

  return {
    page: Math.max(1, Math.trunc(page)),
    widthPt: round(safeW, 2),
    heightPt: round(safeH, 2),
    strokes: seededStrokes,
  };
}

export interface ReconcileNativePdfPageOptions {
  idFactory?: () => string;
  nowIso?: string;
}

/**
 * Maps one exported `NativePdfInkPageResult` directly onto `targetWidthPt × targetHeightPt`
 * (using exact normalized `[0, 1]` alignment so strokes land in identical page positions in
 * desktop Chrome `InkNotebookView` across page rotations and zoom scales) and merges
 * by stroke ID:
 * - Existing strokes whose IDs are NOT in `deletedStrokeIds` are ALWAYS preserved (so
 *   unseeded pages, failed remote seed fetches, or concurrent edits on another device
 *   never lose existing ink).
 * - Only IDs explicitly listed in `deletedStrokeIds` (and only when `seedComplete !== false`)
 *   are removed and recorded as tombstones.
 */
export function reconcileNativePdfPageToNotebookStrokes(
  pageResult: NativePdfInkPageResult,
  existingStrokes: readonly InkNotebookStroke[],
  existingTombstones: readonly InkNotebookStrokeTombstone[],
  targetWidthPt: number,
  targetHeightPt: number,
  opts: ReconcileNativePdfPageOptions = {},
): {
  strokes: InkNotebookStroke[];
  tombstones: InkNotebookStrokeTombstone[];
} {
  const safeW = Number.isFinite(targetWidthPt) && targetWidthPt > 0
    ? targetWidthPt
    : (Number.isFinite(pageResult.widthPt) && pageResult.widthPt > 0 ? pageResult.widthPt : 612);
  const safeH = Number.isFinite(targetHeightPt) && targetHeightPt > 0
    ? targetHeightPt
    : (Number.isFinite(pageResult.heightPt) && pageResult.heightPt > 0 ? pageResult.heightPt : 792);
  const idFactory = opts.idFactory ?? generateUlid;
  const nowIso = opts.nowIso && ISO_DATETIME_RE.test(opts.nowIso)
    ? opts.nowIso
    : new Date().toISOString();

  const existingById = new Map<string, InkNotebookStroke>();
  for (const s of existingStrokes) {
    existingById.set(s.id, s);
  }

  const incomingById = new Map<string, InkNotebookStroke>();
  const incomingOrder: InkNotebookStroke[] = [];
  const seenIncomingIds = new Set<string>();

  for (const stroke of pageResult.strokes.slice(0, MAX_INK_PAGE_STROKES)) {
    const points: InkNotebookPoint[] = [];
    for (const pt of stroke.points.slice(0, MAX_INK_PAGE_POINTS_PER_STROKE)) {
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      // Map normalized `[0, 1]` directly into `targetWidthPt × targetHeightPt` so
      // strokes stay millimeter-aligned even if PDFKit/pdf.js page rounding differs slightly.
      const xPt = round(clamp(pt.x * safeW, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT), 2);
      const yPt = round(clamp(pt.y * safeH, INK_PAGE_COORD_MIN_PT, INK_PAGE_COORD_MAX_PT), 2);
      const pressure = round(clamp(pt.pressure, 0, 2), 3);
      const tiltX = round(clamp(pt.tiltX, -90, 90), 2);
      const tiltY = round(clamp(pt.tiltY, -90, 90), 2);
      const tOffsetMs = round(clamp(pt.tOffsetMs, 0, 86_400_000), 1);
      points.push([xPt, yPt, pressure, tiltX, tiltY, tOffsetMs]);
    }
    if (points.length === 0) continue;

    let id = sanitizeStrokeId(stroke.id, idFactory);
    if (seenIncomingIds.has(id)) {
      id = sanitizeStrokeId(`pk_${idFactory()}`, idFactory);
    }
    seenIncomingIds.add(id);

    const prior = existingById.get(id);
    const createdAt =
      prior?.createdAt ??
      (ISO_DATETIME_RE.test(stroke.createdAt) ? stroke.createdAt : nowIso);
    const updatedAt = ISO_DATETIME_RE.test(stroke.updatedAt) ? stroke.updatedAt : nowIso;
    const color = HEX_COLOR_RE.test(stroke.color) ? stroke.color.toLowerCase() : '#0b0b0d';
    const tool = stroke.mappedTool === 'highlighter' ? 'highlighter' : 'pen';
    const widthPt = round(clamp(stroke.widthPt > 0 ? stroke.widthPt : 2, 0.5, 256), 2);
    const opacity = round(clamp(stroke.opacity > 0 ? stroke.opacity : 1, 0.05, 1), 3);

    const converted: InkNotebookStroke = {
      id,
      tool,
      color,
      widthPt,
      opacity,
      createdAt,
      updatedAt,
      points,
    };
    incomingById.set(id, converted);
    incomingOrder.push(converted);
  }

  const allowDeletions = pageResult.seedComplete !== false;
  const deletedSet = new Set<string>(allowDeletions ? (pageResult.deletedStrokeIds ?? []) : []);

  const mergedStrokes: InkNotebookStroke[] = [];
  const emittedIds = new Set<string>();

  for (const existing of existingStrokes) {
    if (emittedIds.has(existing.id)) continue;
    const updated = incomingById.get(existing.id);
    if (updated) {
      mergedStrokes.push(updated);
      emittedIds.add(existing.id);
    } else if (!deletedSet.has(existing.id)) {
      // Preserve existing strokes not explicitly deleted (guards unseeded pages,
      // failed remote seed fetches, and concurrent strokes from other devices).
      mergedStrokes.push(existing);
      emittedIds.add(existing.id);
    }
  }

  for (const stroke of incomingOrder) {
    if (emittedIds.has(stroke.id)) continue;
    if (mergedStrokes.length >= MAX_INK_PAGE_STROKES) break;
    mergedStrokes.push(stroke);
    emittedIds.add(stroke.id);
  }

  const tombstoneById = new Map<string, InkNotebookStrokeTombstone>();
  for (const t of existingTombstones) {
    if (!emittedIds.has(t.id)) {
      tombstoneById.set(t.id, t);
    }
  }
  for (const deletedId of deletedSet) {
    if (emittedIds.has(deletedId)) continue;
    const cleanId = deletedId.trim();
    if (!cleanId || !STROKE_ID_RE.test(cleanId)) continue;
    tombstoneById.set(cleanId, { id: cleanId, deletedAt: nowIso });
  }

  return {
    strokes: mergedStrokes.slice(0, MAX_INK_PAGE_STROKES),
    tombstones: [...tombstoneById.values()],
  };
}

/**
 * Derives the normalized companion `.ink.md` path for a standalone vault PDF using
 * the exact same `buildNewInkNotebookPaths` rules as the server (`ink-notebooks.ts`),
 * so filenames containing repeated spaces, `:`, `?`, Windows reserved names, or >120 chars
 * always resolve to the same companion notebook across sessions.
 */
export function resolveStandalonePdfCompanionPaths(pdfRelPath: string): {
  cleanPdfPath: string;
  dir: string;
  title: string;
  notebookPath: string;
} {
  const cleanPdfPath = pdfRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const lastSlash = cleanPdfPath.lastIndexOf('/');
  const dir = lastSlash >= 0 ? cleanPdfPath.slice(0, lastSlash) : '';
  const baseName = lastSlash >= 0 ? cleanPdfPath.slice(lastSlash + 1) : cleanPdfPath;
  const rawStem = baseName.replace(/\.pdf$/i, '') || 'PDF';
  const planned = buildNewInkNotebookPaths(dir, rawStem);
  return {
    cleanPdfPath,
    dir,
    title: planned.title,
    notebookPath: planned.notebookPath,
  };
}

const MAX_STANDALONE_COMPANION_ATTEMPTS = 50;

function normalizeVaultRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/**
 * Generates deterministic suffixed notebook titles (`<base>`, `<base> (2)`, `<base> (3)`, ...)
 * while keeping total length <= 120 chars so `buildNewInkNotebookPaths` never truncates the suffix.
 */
export function buildSuffixedCompanionTitle(baseTitle: string, attempt: number): string {
  const clean = baseTitle.trim() || 'Untitled Notebook';
  if (attempt <= 1) return clean.slice(0, 120);
  const suffix = ` (${attempt})`;
  const maxPrefixLen = Math.max(1, 120 - suffix.length);
  return `${clean.slice(0, maxPrefixLen).trimEnd()}${suffix}`;
}

/**
 * Returns `true` ONLY when `markdown` is a valid `.ink.md` manifest whose
 * `background.kind === 'pdf'` AND whose resolved background path matches
 * `targetPdfPath` (exact vault-relative path).
 *
 * Refuses paper notebooks, generated planner notebooks, notebooks backed by a
 * different PDF, and unreadable/invalid manifests.
 */
export function isNotebookBackedByPdf(
  markdown: string,
  notebookPath: string,
  targetPdfPath: string,
): boolean {
  const cleanNotebook = normalizeVaultRelPath(notebookPath);
  const cleanTarget = normalizeVaultRelPath(targetPdfPath);
  if (!cleanNotebook || !cleanTarget) return false;
  const parsed = parseInkNotebookFrontmatter(markdown, cleanNotebook);
  if (!parsed.ok) return false;
  if (parsed.metadata.background.kind !== 'pdf') return false;
  if (!parsed.backgroundPath) return false;
  return normalizeVaultRelPath(parsed.backgroundPath) === cleanTarget;
}

export interface StandalonePdfCompanionLookupEntry {
  readonly path: string;
  readonly isDir: boolean;
}

export interface StandalonePdfCompanionApi {
  readNote: (vaultId: string, notePath: string) => Promise<Pick<NoteDocumentResponse, 'path' | 'content'>>;
  createInkNotebookFromPdf: (
    vaultId: string,
    body: CreateInkNotebookFromPdfRequest,
  ) => Promise<Pick<InkNotebookCreateResponse, 'notebook'>>;
}

export interface VerifiedStandalonePdfCompanionLookup {
  readonly companion: ReturnType<typeof resolveStandalonePdfCompanionPaths>;
  /** Exact path of an existing `.ink.md` verified to back `cleanPdfPath`, or `null` if none exists yet. */
  readonly verifiedNotebookPath: string | null;
  /** Lowercased paths of existing `.ink.md` files in the candidate sequence that belong to something else. */
  readonly occupiedPathsLower: ReadonlySet<string>;
}

function isNotFoundApiError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 404;
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown };
    return rec.status === 404;
  }
  return false;
}

function isAlreadyExistsApiError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 409 || /already exists/i.test(err.message);
  }
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; message?: unknown };
    return (
      rec.status === 409 ||
      (typeof rec.message === 'string' && /already exists/i.test(rec.message))
    );
  }
  return false;
}

/**
 * Inspects candidate `.ink.md` entries in `entries` for `pdfRelPath` (checking the base
 * name first — exact casing, then case-insensitive — followed by suffixed companions
 * `<title> (2).ink.md`, `<title> (3).ink.md`, ...), reads each candidate's manifest, and
 * accepts it ONLY if `background.kind === 'pdf'` and its resolved background file equals
 * `cleanPdfPath`. Always returns the existing entry's exact `path` (never recomputed casing).
 */
export async function findVerifiedStandalonePdfCompanion(
  api: Pick<StandalonePdfCompanionApi, 'readNote'>,
  opts: {
    vaultId: string;
    pdfRelPath: string;
    entries: readonly StandalonePdfCompanionLookupEntry[];
  },
): Promise<VerifiedStandalonePdfCompanionLookup> {
  const companion = resolveStandalonePdfCompanionPaths(opts.pdfRelPath);
  const occupiedPathsLower = new Set<string>();

  // Index non-dir `.ink.md` entries by lowercased path (preserving exact paths in case a
  // case-sensitive filesystem holds multiple casing variants like `Report.ink.md` + `report.ink.md`).
  const entriesByLower = new Map<string, string[]>();
  for (const e of opts.entries) {
    if (e.isDir) continue;
    const clean = normalizeVaultRelPath(e.path);
    if (!clean.toLowerCase().endsWith('.ink.md')) continue;
    const key = clean.toLowerCase();
    const list = entriesByLower.get(key);
    if (list) {
      if (!list.includes(clean)) list.push(clean);
    } else {
      entriesByLower.set(key, [clean]);
    }
  }

  const candidatePaths: string[] = [];
  const queuedExact = new Set<string>();

  for (let attempt = 1; attempt <= MAX_STANDALONE_COMPANION_ATTEMPTS; attempt += 1) {
    const candidateTitle = buildSuffixedCompanionTitle(companion.title, attempt);
    const planned = buildNewInkNotebookPaths(companion.dir, candidateTitle);
    const matchingEntries = entriesByLower.get(planned.notebookPath.toLowerCase());
    if (!matchingEntries || matchingEntries.length === 0) continue;

    // Prefer exact-case entry before case-variant entries on case-sensitive filesystems.
    const sorted = [...matchingEntries].sort((a, b) => {
      if (a === planned.notebookPath && b !== planned.notebookPath) return -1;
      if (b === planned.notebookPath && a !== planned.notebookPath) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const exactPath of sorted) {
      if (queuedExact.has(exactPath)) continue;
      queuedExact.add(exactPath);
      candidatePaths.push(exactPath);
    }
  }

  for (const candidatePath of candidatePaths) {
    try {
      const note = await api.readNote(opts.vaultId, candidatePath);
      const actualPath = normalizeVaultRelPath(note.path || candidatePath);
      if (isNotebookBackedByPdf(note.content, actualPath, companion.cleanPdfPath)) {
        return {
          companion,
          verifiedNotebookPath: actualPath,
          occupiedPathsLower,
        };
      }
      occupiedPathsLower.add(candidatePath.toLowerCase());
      occupiedPathsLower.add(actualPath.toLowerCase());
    } catch (err) {
      if (!isNotFoundApiError(err)) {
        // Conservatively treat unreadable/errored candidate as occupied so we never
        // risk writing into an unrelated or broken notebook.
        occupiedPathsLower.add(candidatePath.toLowerCase());
      }
    }
  }

  return {
    companion,
    verifiedNotebookPath: null,
    occupiedPathsLower,
  };
}

/**
 * Ensures a verified PDF-backed companion `.ink.md` exists for `lookup.companion.cleanPdfPath`:
 * - If `lookup.verifiedNotebookPath` is already verified, returns it directly.
 * - Otherwise iterates `<title>`, `<title> (2)`, `<title> (3)`, ... skipping occupied/mismatched
 *   paths, and calls `createInkNotebookFromPdf`.
 * - On `409 already exists` (e.g. stale file tree or concurrent creation), reads and verifies
 *   the existing notebook's manifest BEFORE accepting it; if it belongs to a paper/planner/other-PDF
 *   notebook (or cannot be verified), skips it and advances to the next suffixed name.
 */
export async function ensureVerifiedStandalonePdfCompanion(
  api: StandalonePdfCompanionApi,
  opts: {
    vaultId: string;
    lookup: VerifiedStandalonePdfCompanionLookup;
  },
): Promise<{ notebookPath: string; created: boolean }> {
  if (opts.lookup.verifiedNotebookPath) {
    return { notebookPath: opts.lookup.verifiedNotebookPath, created: false };
  }

  const { companion } = opts.lookup;
  const occupied = new Set<string>(opts.lookup.occupiedPathsLower);

  for (let attempt = 1; attempt <= MAX_STANDALONE_COMPANION_ATTEMPTS; attempt += 1) {
    const candidateTitle = buildSuffixedCompanionTitle(companion.title, attempt);
    const planned = buildNewInkNotebookPaths(companion.dir, candidateTitle);
    const plannedLower = planned.notebookPath.toLowerCase();
    if (occupied.has(plannedLower)) continue;

    try {
      const created = await api.createInkNotebookFromPdf(opts.vaultId, {
        kind: 'pdf',
        name: candidateTitle,
        ...(companion.dir ? { dir: companion.dir } : {}),
        existingPdfPath: companion.cleanPdfPath,
      });
      return {
        notebookPath: normalizeVaultRelPath(created.notebook.path),
        created: true,
      };
    } catch (err) {
      if (!isAlreadyExistsApiError(err)) {
        throw err;
      }
      // 409 already exists: verify the existing notebook actually backs THIS exact PDF
      // before reusing it; otherwise mark it occupied and try the next suffix.
      try {
        const existingNote = await api.readNote(opts.vaultId, planned.notebookPath);
        const actualPath = normalizeVaultRelPath(existingNote.path || planned.notebookPath);
        if (isNotebookBackedByPdf(existingNote.content, actualPath, companion.cleanPdfPath)) {
          return { notebookPath: actualPath, created: false };
        }
      } catch {
        // Could not verify the colliding notebook; refuse to reuse it and try next suffix.
      }
      occupied.add(plannedLower);
    }
  }

  throw new Error(
    `Could not find or create a unique PDF ink companion notebook for "${companion.cleanPdfPath}" after ${MAX_STANDALONE_COMPANION_ATTEMPTS} attempts.`,
  );
}

export interface SaveNativePdfPagesResult {
  savedPages: number[];
  failedPages: Array<{ page: number; error: string }>;
}

/**
 * Persists exported native PDF ink pages to an ink notebook through the existing
 * `InkPageSaveQueue` (giving every page deterministic 409 conflict merge-and-retry),
 * preserving all existing page fields (`stickers`, `textBoxes`, `tombstones`,
 * `stickerTombstones`, `textBoxTombstones`), refusing to overwrite `state === 'invalid'`
 * pages, and reporting partial failures honestly without abandoning remaining pages.
 */
export async function saveNativePdfPagesToNotebook(
  api: InkPageSaveQueueApi,
  opts: {
    vaultId: string;
    notebookPath: string;
    pages: readonly NativePdfInkPageResult[];
    idFactory?: () => string;
    nowIso?: string;
  },
): Promise<SaveNativePdfPagesResult> {
  const savedPages: number[] = [];
  const failedPages: Array<{ page: number; error: string }> = [];
  if (opts.pages.length === 0) {
    return { savedPages, failedPages };
  }

  const idFactory = opts.idFactory ?? generateUlid;
  const queue = new InkPageSaveQueue({
    api,
    vaultId: opts.vaultId,
    notebookPath: opts.notebookPath,
    debounceMs: 0,
    callbacks: {
      onSaveSuccess: (page) => {
        if (!savedPages.includes(page)) savedPages.push(page);
      },
      onSaveError: (page, err) => {
        failedPages.push({
          page,
          error: err instanceof Error ? err.message : `Failed to save page ${page}.`,
        });
      },
    },
  });

  try {
    for (const pageResult of opts.pages) {
      let existingPage;
      try {
        existingPage = await api.readInkNotebookPage(
          opts.vaultId,
          opts.notebookPath,
          pageResult.page,
        );
      } catch (err) {
        failedPages.push({
          page: pageResult.page,
          error:
            err instanceof Error
              ? err.message
              : `Could not load page ${pageResult.page} before saving.`,
        });
        continue;
      }

      if (existingPage.state === 'invalid') {
        failedPages.push({
          page: pageResult.page,
          error: existingPage.error || `Page ${pageResult.page} ink file is invalid.`,
        });
        continue;
      }

      queue.setKnownVersion(pageResult.page, existingPage.version);
      const existingData = existingPage.data;
      const targetW = existingData?.widthPt ?? pageResult.widthPt;
      const targetH = existingData?.heightPt ?? pageResult.heightPt;
      const reconciled = reconcileNativePdfPageToNotebookStrokes(
        pageResult,
        existingData?.strokes ?? [],
        existingData?.tombstones ?? [],
        targetW,
        targetH,
        { idFactory, nowIso: opts.nowIso },
      );

      const nextData: InkNotebookPageData = {
        version: INK_PAGE_SCHEMA_VERSION,
        page: pageResult.page,
        widthPt: targetW,
        heightPt: targetH,
        strokes: reconciled.strokes,
        ...(reconciled.tombstones.length > 0 ? { tombstones: reconciled.tombstones } : {}),
        ...(existingData?.stickers?.length ? { stickers: existingData.stickers } : {}),
        ...(existingData?.textBoxes?.length ? { textBoxes: existingData.textBoxes } : {}),
        ...(existingData?.stickerTombstones?.length
          ? { stickerTombstones: existingData.stickerTombstones }
          : {}),
        ...(existingData?.textBoxTombstones?.length
          ? { textBoxTombstones: existingData.textBoxTombstones }
          : {}),
        updatedAt: opts.nowIso ?? new Date().toISOString(),
      };
      queue.enqueueSave(pageResult.page, nextData);
    }

    queue.flushAll();
    await queue.waitForIdle();
  } finally {
    queue.dispose();
  }

  return { savedPages, failedPages };
}

export interface NotebookPageCacheEntry {
  strokes: InkNotebookStroke[];
  stickers: NonNullable<InkNotebookPageData['stickers']>;
  textBoxes: NonNullable<InkNotebookPageData['textBoxes']>;
  tombstones: InkNotebookStrokeTombstone[];
  stickerTombstones: InkNotebookStrokeTombstone[];
  textBoxTombstones: InkNotebookStrokeTombstone[];
  loaded: boolean;
  invalidError: string | null;
}

export interface ApplyNativePdfPagesToNotebookStateResult {
  committedPages: number[];
  skippedPages: Array<{ page: number; reason: string }>;
}

/**
 * Applies exported native PDF pages into `InkNotebookView`'s page state without
 * relying on a React re-render between `loadPage` and `commitPage`:
 * - Uses the `NotebookPageCacheEntry` returned directly by `loadPage` so existing
 *   `stickers`, `textBoxes`, `tombstones`, `stickerTombstones`, and `textBoxTombstones`
 *   are preserved even on previously unloaded pages.
 * - Aborts saving any page whose server load failed (`null`) or returned `invalidError`.
 */
export async function applyNativePdfPagesToNotebookState(opts: {
  pages: readonly NativePdfInkPageResult[];
  writtenPages: ReadonlySet<number>;
  getCachedEntry: (storageKey: string) => NotebookPageCacheEntry | undefined;
  loadPage: (pageNumber: number) => Promise<NotebookPageCacheEntry | null>;
  getPageSize: (pageNumber: number) => [number, number];
  commitPage: (
    pageNumber: number,
    strokes: InkNotebookStroke[],
    tombstones: InkNotebookStrokeTombstone[],
    storageKey: string,
    baseEntry: NotebookPageCacheEntry | undefined,
  ) => void;
  idFactory?: () => string;
  nowIso?: string;
}): Promise<ApplyNativePdfPagesToNotebookStateResult> {
  const committedPages: number[] = [];
  const skippedPages: Array<{ page: number; reason: string }> = [];
  const idFactory = opts.idFactory ?? generateUlid;

  for (const pageResult of opts.pages) {
    const pNum = pageResult.page;
    const storageKey = String(pNum);
    let curEntry = opts.getCachedEntry(storageKey);
    if (opts.writtenPages.has(pNum) && !curEntry?.loaded) {
      const loaded = await opts.loadPage(pNum);
      if (!loaded) {
        skippedPages.push({
          page: pNum,
          reason: 'could not load latest page from server',
        });
        continue;
      }
      curEntry = loaded;
    }
    if (curEntry?.invalidError) {
      skippedPages.push({
        page: pNum,
        reason: curEntry.invalidError,
      });
      continue;
    }

    const [wPt, hPt] = opts.getPageSize(pNum);
    const reconciled = reconcileNativePdfPageToNotebookStrokes(
      pageResult,
      curEntry?.strokes ?? [],
      curEntry?.tombstones ?? [],
      wPt,
      hPt,
      { idFactory, nowIso: opts.nowIso },
    );
    opts.commitPage(pNum, reconciled.strokes, reconciled.tombstones, storageKey, curEntry);
    committedPages.push(pNum);
  }

  return { committedPages, skippedPages };
}

/**
 * Converts one exported `NativePdfInkPageResult` into PocketAgent's non-destructive
 * `.annotations/<note>.ink/<id>.json` Schema v1 (`NoteAnnotationInkData`).
 */
export function nativePdfPageToAnnotationInkData(
  pageResult: NativePdfInkPageResult,
  opts: { idFactory?: () => string; updatedAt?: string } = {},
): NoteAnnotationInkData {
  const idFactory = opts.idFactory ?? generateUlid;
  const refWidth = round(clamp(pageResult.widthPt > 0 ? pageResult.widthPt : 612, 1, 20_000), 2);
  const refHeight = round(clamp(pageResult.heightPt > 0 ? pageResult.heightPt : 792, 1, 20_000), 2);
  const strokes: NoteAnnotationInkStroke[] = [];

  for (const stroke of pageResult.strokes.slice(0, MAX_INK_STROKES)) {
    const pts: NoteAnnotationInkPoint[] = [];
    for (const pt of stroke.points.slice(0, MAX_INK_PAGE_POINTS_PER_STROKE)) {
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      pts.push([
        round(clamp(pt.x, -1, 2), 5),
        round(clamp(pt.y, -1, 2), 5),
        round(clamp(pt.pressure, 0, 2), 3),
      ]);
    }
    if (pts.length === 0) continue;
    strokes.push({
      id: sanitizeStrokeId(stroke.id, idFactory),
      tool: stroke.mappedTool === 'highlighter' ? 'highlighter' : 'pen',
      color: HEX_COLOR_RE.test(stroke.color) ? stroke.color.toLowerCase() : '#0b0b0d',
      width: round(clamp(stroke.widthPt > 0 ? stroke.widthPt : 2, 0.5, 128), 2),
      opacity: round(clamp(stroke.opacity > 0 ? stroke.opacity : 1, 0.05, 1), 3),
      points: pts,
    });
  }

  return {
    version: 1,
    mode: 'prose_overlay',
    refWidth,
    refHeight,
    strokes,
    ...(opts.updatedAt && ISO_DATETIME_RE.test(opts.updatedAt) ? { updatedAt: opts.updatedAt } : {}),
  };
}

/**
 * Converts a hydrated `.annotations/` ink annotation (`targetRef: "pdf-page:<N>"`)
 * back into a `NativePdfInkPageSeed` for round-trip editing in `NativePdfInkView`.
 */
export function noteAnnotationInkToNativePdfSeed(
  annotation: NoteAnnotation,
): NativePdfInkPageSeed | null {
  if (annotation.kind !== 'ink' || annotation.deleted === true || !annotation.inkData) {
    return null;
  }
  const page = parsePdfPageTargetRef(annotation.targetRef);
  if (!page) return null;
  const ink = annotation.inkData;
  const widthPt = Number.isFinite(ink.refWidth) && ink.refWidth > 0 ? ink.refWidth : 612;
  const heightPt = Number.isFinite(ink.refHeight) && ink.refHeight > 0 ? ink.refHeight : 792;
  const ts = annotation.updatedAt || annotation.createdAt || '2026-01-01T00:00:00.000Z';

  const strokes: NativePdfInkStroke[] = [];
  for (const s of ink.strokes) {
    const points = s.points.map(([nx, ny, pressure]) => {
      const cx = clamp(nx, 0, 1);
      const cy = clamp(ny, 0, 1);
      return {
        x: round(cx, 5),
        y: round(cy, 5),
        xPt: round(cx * widthPt, 2),
        yPt: round(cy * heightPt, 2),
        pressure: round(clamp(pressure, 0, 2), 3),
        tiltX: 0,
        tiltY: 0,
        tOffsetMs: 0,
      };
    });
    if (points.length === 0) continue;
    strokes.push({
      id: s.id,
      inkType: s.tool === 'highlighter' ? 'marker' : 'pen',
      mappedTool: s.tool,
      color: s.color.toLowerCase(),
      opacity: round(clamp(s.opacity, 0.05, 1), 3),
      widthPt: round(clamp(s.width, 0.5, 256), 2),
      createdAt: ts,
      updatedAt: ts,
      points,
    });
  }

  return {
    page,
    widthPt: round(widthPt, 2),
    heightPt: round(heightPt, 2),
    strokes,
  };
}

export interface NativePdfAnnotationsApi {
  listNoteAnnotations: (
    vaultId: string,
    notePath: string,
    signal?: AbortSignal,
  ) => Promise<NoteAnnotationsListResponse>;
  createNoteAnnotation: (
    vaultId: string,
    body: CreateNoteAnnotationRequest,
  ) => Promise<{ annotation: NoteAnnotation; version: string }>;
  updateNoteAnnotation: (
    vaultId: string,
    annId: string,
    body: UpdateNoteAnnotationRequest,
  ) => Promise<{ annotation: NoteAnnotation; version: string }>;
}

/**
 * Loads existing non-destructive `.annotations/` PDF-page ink overlays (`pdf-page:<N>`)
 * into `NativePdfInkPageSeed[]`. Returns an empty list if sidecar is absent or invalid.
 */
export async function loadNativePdfSeedsFromAnnotations(
  api: Pick<NativePdfAnnotationsApi, 'listNoteAnnotations'>,
  vaultId: string,
  notePath: string,
  signal?: AbortSignal,
): Promise<{ seeds: NativePdfInkPageSeed[]; version: string | null; sidecarState: 'ok' | 'invalid' }> {
  const list = await api.listNoteAnnotations(vaultId, notePath, signal);
  if (list.state === 'invalid') {
    return { seeds: [], version: list.version, sidecarState: 'invalid' };
  }
  const byPage = new Map<number, NativePdfInkPageSeed>();
  for (const ann of list.annotations) {
    const seed = noteAnnotationInkToNativePdfSeed(ann);
    if (seed) {
      byPage.set(seed.page, seed);
    }
  }
  const seeds = [...byPage.values()].sort((a, b) => a.page - b.page);
  return { seeds, version: list.version, sidecarState: 'ok' };
}

export interface SaveNativePdfAnnotationsOptions {
  vaultId: string;
  notePath: string;
  pages?: readonly NativePdfInkPageResult[];
  highlightAction?: NativePdfInkActionPayload | null;
  syncInkPagesToSidecar?: boolean;
}

export interface SaveNativePdfAnnotationsResult {
  savedAnnotations: NoteAnnotation[];
  version: string | null;
}

function normalizeAnnotationColor(raw: string | null | undefined): NoteAnnotationColor {
  const lower = (raw ?? '').trim().toLowerCase();
  if (VALID_ANN_COLORS.has(lower)) return lower as NoteAnnotationColor;
  return 'yellow';
}

/**
 * Builds a schema-valid `CreateNoteAnnotationRequest` for Apple Pencil Pro
 * **Highlight → Annotate** actions (including region-only highlights where no
 * PDF text was selected).
 *
 * PocketAgent's `.annotations/` validator (`normalizeCreateNoteAnnotationInput`
 * in `@pocketagent/protocol`) requires `anchorType: 'text'` and a non-whitespace
 * `quote.exact` (1..4000 chars) for `'highlight'` and `'remark'` annotations,
 * while preserving `targetRef: "pdf-page:<N>"` for page linking.
 */
export function buildNativePdfHighlightAnnotationRequest(opts: {
  notePath: string;
  baseVersion: string | null;
  action: NativePdfInkActionPayload;
}): CreateNoteAnnotationRequest {
  const act = opts.action;
  const page = Number.isInteger(act.page) && act.page >= 1 ? act.page : 1;
  const trimmedSelected = (act.selectedText ?? '').trim();
  let quoteExact: string;
  if (trimmedSelected.length > 0) {
    quoteExact = trimmedSelected.slice(0, MAX_ANNOTATION_QUOTE_EXACT_CHARS);
  } else if (
    act.regionNorm &&
    Number.isFinite(act.regionNorm.x) &&
    Number.isFinite(act.regionNorm.y) &&
    Number.isFinite(act.regionNorm.width) &&
    Number.isFinite(act.regionNorm.height)
  ) {
    const xPct = Math.round(clamp(act.regionNorm.x, 0, 1) * 100);
    const yPct = Math.round(clamp(act.regionNorm.y, 0, 1) * 100);
    const wPct = Math.max(1, Math.round(clamp(act.regionNorm.width, 0, 1) * 100));
    const hPct = Math.max(1, Math.round(clamp(act.regionNorm.height, 0, 1) * 100));
    quoteExact = `Page ${page} region (${xPct}%, ${yPct}% · ${wPct}%×${hPct}%)`;
  } else {
    quoteExact = `Page ${page} highlighted region`;
  }
  const remark = (act.remark ?? '').trim().slice(0, MAX_ANNOTATION_BODY_CHARS);
  const kind: 'highlight' | 'remark' = remark.length > 0 ? 'remark' : 'highlight';
  const targetRef = pdfPageTargetRef(page);
  const color = normalizeAnnotationColor(act.color);

  return {
    path: opts.notePath,
    baseVersion: opts.baseVersion,
    kind,
    anchorType: 'text',
    targetRef,
    color,
    displayMode: 'popover',
    title: `Page ${page}`,
    body: remark,
    quote: {
      exact: quoteExact,
      prefix: '',
      suffix: '',
    },
    startOffset: 0,
    endOffset: quoteExact.length,
    source: 'user',
  };
}

/**
 * Saves non-destructive `.annotations/` entries (Apple Pencil Pro Highlight → Annotate
 * highlights/remarks and optional per-page `pdf-page:<N>` ink overlays) with strict
 * `baseVersion` optimistic concurrency + 409 refetch-and-retry, refusing to overwrite
 * invalid/newer-version sidecars and never modifying the PDF or Markdown source.
 */
export async function saveNativePdfResultToAnnotations(
  api: NativePdfAnnotationsApi,
  opts: SaveNativePdfAnnotationsOptions,
): Promise<SaveNativePdfAnnotationsResult> {
  const initial = await api.listNoteAnnotations(opts.vaultId, opts.notePath);
  if (initial.state === 'invalid') {
    throw new Error(initial.error || 'Annotation sidecar is invalid and read-only.');
  }

  let currentVersion = initial.version;
  let knownAnnotations = initial.annotations;
  const savedAnnotations: NoteAnnotation[] = [];

  if (opts.syncInkPagesToSidecar && opts.pages && opts.pages.length > 0) {
    for (const pageResult of opts.pages) {
      const targetRef = pdfPageTargetRef(pageResult.page);
      const inkData = nativePdfPageToAnnotationInkData(pageResult);
      const existing = knownAnnotations.find(
        (a) => a.kind === 'ink' && a.deleted !== true && a.targetRef === targetRef,
      );

      if (existing) {
        const { result } = await runAnnotationMutationWithRetry({
          getVersion: () => currentVersion,
          refetch: async () => {
            const fresh = await api.listNoteAnnotations(opts.vaultId, opts.notePath);
            currentVersion = fresh.version;
            knownAnnotations = fresh.annotations;
            return fresh;
          },
          canRetryAfterRefetch: (fresh) =>
            fresh.annotations.some((a) => a.id === existing.id && a.deleted !== true),
          mutate: (baseVersion) => {
            if (!baseVersion) {
              throw new Error('Missing sidecar baseVersion for annotation update.');
            }
            return api.updateNoteAnnotation(opts.vaultId, existing.id, {
              path: opts.notePath,
              baseVersion,
              inkData,
            });
          },
        });
        currentVersion = result.version;
        savedAnnotations.push(result.annotation);
      } else if (inkData.strokes.length > 0) {
        const { result } = await runAnnotationMutationWithRetry({
          getVersion: () => currentVersion,
          refetch: async () => {
            const fresh = await api.listNoteAnnotations(opts.vaultId, opts.notePath);
            currentVersion = fresh.version;
            knownAnnotations = fresh.annotations;
            return fresh;
          },
          mutate: (baseVersion) =>
            api.createNoteAnnotation(opts.vaultId, {
              path: opts.notePath,
              baseVersion,
              kind: 'ink',
              anchorType: 'block',
              targetRef,
              color: 'yellow',
              displayMode: 'inline',
              source: 'user',
              title: `PDF Page ${pageResult.page} Ink`,
              body: '',
              inkData,
            }),
        });
        currentVersion = result.version;
        knownAnnotations = [...knownAnnotations, result.annotation];
        savedAnnotations.push(result.annotation);
      }
    }
  }

  if (opts.highlightAction && opts.highlightAction.kind === 'highlight-annotate') {
    const act = opts.highlightAction;
    const { result } = await runAnnotationMutationWithRetry({
      getVersion: () => currentVersion,
      refetch: async () => {
        const fresh = await api.listNoteAnnotations(opts.vaultId, opts.notePath);
        currentVersion = fresh.version;
        knownAnnotations = fresh.annotations;
        return fresh;
      },
      mutate: (baseVersion) =>
        api.createNoteAnnotation(
          opts.vaultId,
          buildNativePdfHighlightAnnotationRequest({
            notePath: opts.notePath,
            baseVersion,
            action: act,
          }),
        ),
    });
    currentVersion = result.version;
    savedAnnotations.push(result.annotation);
  }

  return {
    savedAnnotations,
    version: currentVersion,
  };
}

/**
 * Decodes an in-memory cropped region PNG from an Apple Pencil Pro "Ask AI about circled region"
 * action without using `fetch('data:...')` (compatible with `APP_CSP` `connect-src 'self'`).
 */
export function nativePdfCropToPngFile(
  action: Pick<NativePdfInkActionPayload, 'cropPngBase64' | 'page' | 'createdAt'>,
  title?: string,
): File | null {
  if (!action.cropPngBase64) return null;
  const bytes = decodeNativeInkBase64(action.cropPngBase64);
  if (!bytes || !isValidPngBytes(bytes)) return null;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stem = `${title ? `${title}-` : ''}pdf-p${Math.max(1, action.page)}`;
  return new File([copy], formatNativeInkFilename(stem, action.createdAt), {
    type: 'image/png',
  });
}

export function buildNativePdfAskAiPrompt(
  action: Pick<NativePdfInkActionPayload, 'page' | 'selectedText'>,
  title?: string,
): string {
  const docLabel = title?.trim() ? ` of "${title.trim()}"` : '';
  const excerpt = action.selectedText?.trim();
  if (excerpt) {
    const clipped = excerpt.length > 360 ? `${excerpt.slice(0, 360)}…` : excerpt;
    return `Explain the circled region on page ${action.page}${docLabel} (excerpt: "${clipped}"): `;
  }
  return `Explain the circled region on page ${action.page}${docLabel} (attached PDF crop): `;
}

export function describeNativePdfInkCancelReason(
  reason: string | undefined,
): string | null {
  switch (reason) {
    case 'locked':
      return 'Unlock PocketAgent to annotate PDFs with Apple Pencil.';
    case 'too_large':
      return 'PDF exceeds the 50 MB native annotation limit.';
    case 'invalid_pdf':
      return 'Could not open this PDF for native annotation.';
    case 'fetch_failed':
      return 'Could not download the PDF from the server.';
    case 'unauthorized_origin':
      return 'Blocked native PDF open from an unauthorized origin.';
    case 'busy':
      return 'Another native sheet is already open.';
    case 'failed':
      return 'Native PDF annotator encountered an error.';
    default:
      return null;
  }
}
