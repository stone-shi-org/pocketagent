import {
  ANNOTATION_COLORS,
  INK_PAGE_COORD_MAX_PT,
  INK_PAGE_COORD_MIN_PT,
  MAX_INK_PAGE_POINTS_PER_STROKE,
  MAX_INK_PAGE_STROKES,
  MAX_INK_STROKES,
  generateUlid,
  type CreateNoteAnnotationRequest,
  type InkNotebookPoint,
  type InkNotebookStroke,
  type InkNotebookStrokeTombstone,
  type NoteAnnotation,
  type NoteAnnotationColor,
  type NoteAnnotationInkData,
  type NoteAnnotationInkPoint,
  type NoteAnnotationInkStroke,
  type NoteAnnotationsListResponse,
  type UpdateNoteAnnotationRequest,
} from '@pocketagent/protocol';
import type {
  NativePdfInkActionPayload,
  NativePdfInkPageResult,
  NativePdfInkPageSeed,
  NativePdfInkStroke,
} from '../native-bridge.js';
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
 * tombstones for erased strokes.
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

  const nextStrokes: InkNotebookStroke[] = [];
  const seenIds = new Set<string>();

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
    if (seenIds.has(id)) {
      id = sanitizeStrokeId(`pk_${idFactory()}`, idFactory);
    }
    seenIds.add(id);

    const prior = existingById.get(id);
    const createdAt =
      prior?.createdAt ??
      (ISO_DATETIME_RE.test(stroke.createdAt) ? stroke.createdAt : nowIso);
    const updatedAt = ISO_DATETIME_RE.test(stroke.updatedAt) ? stroke.updatedAt : nowIso;
    const color = HEX_COLOR_RE.test(stroke.color) ? stroke.color.toLowerCase() : '#0b0b0d';
    const tool = stroke.mappedTool === 'highlighter' ? 'highlighter' : 'pen';
    const widthPt = round(clamp(stroke.widthPt > 0 ? stroke.widthPt : 2, 0.5, 256), 2);
    const opacity = round(clamp(stroke.opacity > 0 ? stroke.opacity : 1, 0.05, 1), 3);

    nextStrokes.push({
      id,
      tool,
      color,
      widthPt,
      opacity,
      createdAt,
      updatedAt,
      points,
    });
  }

  const deletedSet = new Set<string>(pageResult.deletedStrokeIds ?? []);
  const tombstoneById = new Map<string, InkNotebookStrokeTombstone>();
  for (const t of existingTombstones) {
    if (!seenIds.has(t.id)) {
      tombstoneById.set(t.id, t);
    }
  }
  for (const deletedId of deletedSet) {
    if (seenIds.has(deletedId)) continue;
    const cleanId = deletedId.trim();
    if (!cleanId || !STROKE_ID_RE.test(cleanId)) continue;
    tombstoneById.set(cleanId, { id: cleanId, deletedAt: nowIso });
  }

  return {
    strokes: nextStrokes,
    tombstones: [...tombstoneById.values()],
  };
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
    const excerpt = (act.selectedText ?? '').trim().slice(0, 4_000);
    const remark = (act.remark ?? '').trim().slice(0, 20_000);
    const kind: 'highlight' | 'remark' = remark.length > 0 ? 'remark' : 'highlight';
    const targetRef = pdfPageTargetRef(act.page);
    const color = normalizeAnnotationColor(act.color);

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
          kind,
          anchorType: 'block',
          targetRef,
          color,
          displayMode: 'popover',
          title: `Page ${act.page}`,
          body: remark,
          quote: {
            exact: excerpt,
            prefix: '',
            suffix: '',
          },
          startOffset: 0,
          endOffset: 0,
          source: 'user',
        }),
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
