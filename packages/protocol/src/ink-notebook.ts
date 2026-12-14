import { z } from 'zod';
import { escapeWindowsReservedFilename } from './filename-safety.js';
import { readerTier, SUPPORTED_FORMAT_VERSIONS } from './format-version.js';
import {
  INK_PLANNER_DEFAULT_SIZE_PT,
  InkPaperOrientation,
  InkPaperSizePreset,
  InkPaperTemplate,
  InkPlannerTemplateStyle,
  InkPlannerWeekStart,
  isValidPlannerDateKey,
  parsePlannerDateKey,
  PLANNER_MAX_YEAR,
  PLANNER_MIN_YEAR,
} from './ink-planner-template.js';
import { NoteDocumentResponse } from './notes.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): PDF-backed ink notebook manifest,
 * sparse per-page ink schema (version 2 — absolute PDF point coordinates with
 * pressure, tilt, and per-point timestamps), canonical serialization, and
 * deterministic 3-way stroke merge for git sync.
 *
 * Vault storage layout:
 * - `<dir>/<name>.pdf`                  — immutable background PDF (copied once, never modified)
 * - `<dir>/<name>.ink.md`               — plain Markdown manifest (frontmatter: format stamp, background ref, pageCount, page sizes)
 * - `<dir>/<name>.ink/page-NNNN.json`   — sparse per-page strokes + tombstones, created ONLY for written-on pages
 */

export const INK_NOTEBOOK_FORMAT_ID = 'pa-ink-notebook' as const;
export const INK_NOTEBOOK_FRONTMATTER_KEY = 'pa-ink-notebook' as const;
export const INK_NOTEBOOK_SUPPORTED_VERSION = SUPPORTED_FORMAT_VERSIONS['pa-ink-notebook'];

export const INK_NOTEBOOK_EXTENSION = '.ink.md' as const;
export const INK_NOTEBOOK_EXTENSIONS = [INK_NOTEBOOK_EXTENSION] as const;
export const INK_NOTEBOOK_DIR_SUFFIX = '.ink' as const;

/** Schema version 2: absolute PDF page points (pt) + pressure + tilt + timestamps (distinct from PA-285 v1 normalized overlay ink). */
export const INK_PAGE_SCHEMA_VERSION = 2 as const;

export const MAX_INK_NOTEBOOK_PAGES = 2_000;
export const MAX_INK_NOTEBOOK_PDF_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_INK_PAGE_BYTES = 2 * 1024 * 1024; // 2 MiB per page-NNNN.json
export const MAX_INK_PAGE_STROKES = 5_000;
export const MAX_INK_PAGE_TOMBSTONES = 5_000;
export const MAX_INK_PAGE_POINTS_PER_STROKE = 20_000;
export const MAX_INK_PAGE_DIM_PT = 20_000;
export const INK_PAGE_COORD_MIN_PT = -1_000;
export const INK_PAGE_COORD_MAX_PT = 21_000;
export const INK_PAGE_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const INK_STROKE_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const INK_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const PAGE_JSON_FILE_RE = /^page-(\d{4,6})\.json$/;
export const INK_PAPER_PAGE_ID_RE = /^p_[a-z0-9_-]{1,40}$/;
const PAPER_PAGE_JSON_FILE_RE = /^(p_[a-z0-9_-]{1,40})\.json$/;
const PLANNER_DATE_JSON_FILE_RE = /^(\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?|-W(?:0[1-9]|[1-4]\d|5[0-3]))?)\.json$/;
export const INK_PAGE_KEY_RE = /^(?:[1-9]\d{0,5}|p_[a-z0-9_-]{1,40}|\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?|-W(?:0[1-9]|[1-4]\d|5[0-3]))?)$/;
const PROTECTED_SEGMENT_RE = /^(\.git|\.obsidian|\.worktrees|\.annotations|\.pocketagent.*)$/i;

const UTF8_ENCODER = new TextEncoder();

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function roundTo(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizePosixRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function hasUnsafeOrHiddenSegment(clean: string): boolean {
  if (!clean) return true;
  const parts = clean.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return true;
    if (part.startsWith('.')) return true;
    if (PROTECTED_SEGMENT_RE.test(part)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Path helpers

/** True when `relPath` is an ink notebook manifest (`<name>.ink.md`, case-insensitive). */
export function isInkNotebookPath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (!clean) return false;
  const base = clean.split('/').pop() ?? '';
  return base.toLowerCase().endsWith(INK_NOTEBOOK_EXTENSION) && base.length > INK_NOTEBOOK_EXTENSION.length;
}

/** Strips `.ink.md` (or `.md`) suffix from a notebook filename or path. */
export function stripInkNotebookExtension(pathOrName: string): string {
  if (pathOrName.toLowerCase().endsWith(INK_NOTEBOOK_EXTENSION)) {
    return pathOrName.slice(0, -INK_NOTEBOOK_EXTENSION.length);
  }
  return pathOrName.replace(/\.(md|markdown)$/i, '');
}

/** Returns `<dir>/<name>.ink` companion folder path for `<dir>/<name>.ink.md`. */
export function inkNotebookDirRelPath(notebookRelPath: string): string {
  const clean = normalizePosixRelPath(notebookRelPath);
  if (clean.toLowerCase().endsWith(INK_NOTEBOOK_EXTENSION)) {
    return `${clean.slice(0, -INK_NOTEBOOK_EXTENSION.length)}${INK_NOTEBOOK_DIR_SUFFIX}`;
  }
  return `${clean}${INK_NOTEBOOK_DIR_SUFFIX}`;
}

/** Formats a 1-based page number (`page-0001.json`) or string page key (`2027.json`, `2027-12-14.json`, `p_abc.json`). */
export function inkNotebookPageFilename(pageOrKey: number | string): string {
  if (typeof pageOrKey === 'string') {
    return `${pageOrKey.trim()}.json`;
  }
  const p = Math.max(1, Math.trunc(pageOrKey));
  const width = p >= 10_000 ? String(p).length : 4;
  return `page-${String(p).padStart(width, '0')}.json`;
}

/** Returns `<dir>/<name>.ink/<pageFile>.json` for a notebook and 1-based page number or pageKey. */
export function inkNotebookPageRelPath(notebookRelPath: string, pageOrKey: number | string): string {
  return `${inkNotebookDirRelPath(notebookRelPath)}/${inkNotebookPageFilename(pageOrKey)}`;
}

/**
 * Parses a vault-relative ink notebook page path (`<dir>/<name>.ink/page-NNNN.json`,
 * `<dir>/<name>.ink/2027-12-14.json`, or `<dir>/<name>.ink/p_<id>.json`)
 * and returns its owning notebook manifest path, ink dir, 1-based page number, and pageKey.
 * Returns `null` for any non-matching, hidden, or protected path (including `.annotations/`).
 */
export function parseInkNotebookPageRelPath(
  relPath: string,
): {
  notebookRelPath: string;
  inkDirRelPath: string;
  page: number;
  pageKey?: string;
} | null {
  const clean = normalizePosixRelPath(relPath);
  if (hasUnsafeOrHiddenSegment(clean)) return null;
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx <= 0) return null;
  const parent = clean.slice(0, slashIdx);
  const file = clean.slice(slashIdx + 1);
  if (!parent.toLowerCase().endsWith(INK_NOTEBOOK_DIR_SUFFIX)) return null;
  const parentBase = parent.split('/').pop() ?? '';
  if (parentBase.length <= INK_NOTEBOOK_DIR_SUFFIX.length) return null;

  const notebookRelPath = `${parent}.md`;

  const pageMatch = PAGE_JSON_FILE_RE.exec(file);
  if (pageMatch?.[1]) {
    const page = Number(pageMatch[1]);
    if (!Number.isSafeInteger(page) || page < 1 || page > MAX_INK_NOTEBOOK_PAGES) return null;
    // Reject non-canonical zero-padding (e.g. `page-00001.json` for page 1) so
    // one page maps to exactly one path in git sync and storage.
    if (file !== inkNotebookPageFilename(page)) return null;
    return { notebookRelPath, inkDirRelPath: parent, page };
  }

  const paperMatch = PAPER_PAGE_JSON_FILE_RE.exec(file);
  if (paperMatch?.[1]) {
    return {
      notebookRelPath,
      inkDirRelPath: parent,
      page: 1,
      pageKey: paperMatch[1],
    };
  }

  const plannerMatch = PLANNER_DATE_JSON_FILE_RE.exec(file);
  if (plannerMatch?.[1] && isValidPlannerDateKey(plannerMatch[1])) {
    return {
      notebookRelPath,
      inkDirRelPath: parent,
      page: 1,
      pageKey: plannerMatch[1],
    };
  }

  return null;
}

/** True when `relPath` is a valid ink notebook page file `<notebook>.ink/page-NNNN.json`. */
export function isInkNotebookPageJsonPath(relPath: string): boolean {
  return parseInkNotebookPageRelPath(relPath) !== null;
}

/**
 * True when `dirRelPath` is a `<name>.ink` folder paired with an existing `<name>.ink.md`
 * sibling in `filePaths` (used by `VaultFileTree` to hide companion storage folders
 * while leaving orphaned `.ink` folders visible).
 */
export function isCompanionInkNotebookDir(
  dirRelPath: string,
  filePathsLower: ReadonlySet<string>,
): boolean {
  const clean = normalizePosixRelPath(dirRelPath);
  if (!clean.toLowerCase().endsWith(INK_NOTEBOOK_DIR_SUFFIX)) return false;
  return filePathsLower.has(`${clean}.md`.toLowerCase());
}

/**
 * Sanitizes a notebook name and computes its vault-relative `.ink.md`, `.ink/` dir,
 * and companion PDF path (placed beside the notebook by default).
 */
export function buildNewInkNotebookPaths(
  folder: string,
  rawName: string,
  rawPdfName?: string,
): {
  title: string;
  notebookPath: string;
  inkDirPath: string;
  pdfPath: string;
  backgroundFileRef: string;
} {
  const cleanFolder = normalizePosixRelPath(folder);
  const stripped = stripInkNotebookExtension(
    rawName
      .trim()
      .replace(/\.pdf$/i, '')
      .replace(/[/\\:\0*?<>|"]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  ).trim();
  const baseTitle = escapeWindowsReservedFilename((stripped || 'Untitled Notebook').slice(0, 120));

  const pdfBaseRaw = (rawPdfName ?? `${baseTitle}.pdf`)
    .trim()
    .replace(/[/\\:\0*?<>|"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const pdfStem = escapeWindowsReservedFilename(
    (pdfBaseRaw.replace(/\.pdf$/i, '').trim() || baseTitle).slice(0, 120),
  );
  const pdfFileName = `${pdfStem}.pdf`;

  const prefix = cleanFolder ? `${cleanFolder}/` : '';
  return {
    title: baseTitle,
    notebookPath: `${prefix}${baseTitle}${INK_NOTEBOOK_EXTENSION}`,
    inkDirPath: `${prefix}${baseTitle}${INK_NOTEBOOK_DIR_SUFFIX}`,
    pdfPath: `${prefix}${pdfFileName}`,
    backgroundFileRef: pdfFileName,
  };
}

/**
 * Resolves `background.file` from `.ink.md` frontmatter against the notebook's
 * vault-relative path, returning a normalized vault-relative POSIX path or `null`
 * if the reference escapes the vault root.
 */
export function resolveInkNotebookBackgroundPath(
  notebookRelPath: string,
  rawBackgroundFile: string,
): string | null {
  const trimmed = rawBackgroundFile.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0')) return null;

  const isVaultAbsolute = trimmed.startsWith('/');
  const cleanNotebook = normalizePosixRelPath(notebookRelPath);
  const slashIdx = cleanNotebook.lastIndexOf('/');
  const baseParts = !isVaultAbsolute && slashIdx >= 0 ? cleanNotebook.slice(0, slashIdx).split('/') : [];

  const resolved: string[] = [...baseParts];
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      if (seg.startsWith('.') || PROTECTED_SEGMENT_RE.test(seg)) return null;
      resolved.push(seg);
    }
  }
  const out = resolved.join('/');
  return out.length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// Manifest (.ink.md) frontmatter schema, builder & parser

export const InkNotebookPageSize = z.tuple([
  z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
  z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
]);
export type InkNotebookPageSize = z.infer<typeof InkNotebookPageSize>;

export const InkNotebookPdfBackground = z.object({
  kind: z.literal('pdf'),
  /** Path to the immutable background PDF, relative to the `.ink.md` folder (or vault-rooted with leading `/`). */
  file: z.string().min(1).max(1024),
  pageCount: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  /** Most common `[widthPt, heightPt]` across the PDF's pages (accounting for `/Rotate`). */
  defaultSize: InkNotebookPageSize,
  /** Sparse overrides for pages whose `[widthPt, heightPt]` differs from `defaultSize` (1-based string keys). */
  pageSizes: z.record(z.string().regex(/^[1-9]\d{0,5}$/), InkNotebookPageSize).optional(),
  /** 1-based PDF page numbers hidden from the ink notebook view (underlying PDF is never modified). */
  hiddenPages: z.array(z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES)).max(MAX_INK_NOTEBOOK_PAGES).optional(),
});
export type InkNotebookPdfBackground = z.infer<typeof InkNotebookPdfBackground>;

/** Normalizes a list of 1-based hidden PDF page numbers: bounds-checked, deduplicated, sorted ascending. */
export function normalizeHiddenPdfPages(
  pages: readonly number[] | undefined,
  pageCount?: number,
): number[] {
  if (!pages || pages.length === 0) return [];
  const maxPage = pageCount !== undefined ? Math.min(pageCount, MAX_INK_NOTEBOOK_PAGES) : MAX_INK_NOTEBOOK_PAGES;
  const set = new Set<number>();
  for (const p of pages) {
    if (Number.isInteger(p) && p >= 1 && p <= maxPage) {
      set.add(p);
    }
  }
  return [...set].sort((a, b) => a - b);
}

/** PA-300: Generated vector planner template background (pages keyed by date, open-ended). */
export const InkNotebookPlannerBackground = z.object({
  kind: z.literal('planner'),
  template: InkPlannerTemplateStyle.default('pro-daily'),
  startYear: z.number().int().min(PLANNER_MIN_YEAR).max(PLANNER_MAX_YEAR),
  weekStart: InkPlannerWeekStart.default('sunday'),
  defaultSize: InkNotebookPageSize.default([INK_PLANNER_DEFAULT_SIZE_PT[0], INK_PLANNER_DEFAULT_SIZE_PT[1]]),
});
export type InkNotebookPlannerBackground = z.infer<typeof InkNotebookPlannerBackground>;

/** PA-300: Single page descriptor inside a blank/paper notebook manifest (stable page ID survives reorder). */
export const InkPaperPageEntry = z.object({
  id: z.string().regex(INK_PAPER_PAGE_ID_RE),
  template: InkPaperTemplate.optional(),
  size: InkNotebookPageSize.optional(),
});
export type InkPaperPageEntry = z.infer<typeof InkPaperPageEntry>;

/** PA-300: Blank & paper notebook background with ordered stable-ID pages and per-page templates. */
export const InkNotebookPaperBackground = z.object({
  kind: z.literal('paper'),
  defaultTemplate: InkPaperTemplate.default('lined'),
  defaultSize: InkNotebookPageSize.default([595.28, 841.89]),
  pageCount: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pages: z.array(InkPaperPageEntry).min(1).max(MAX_INK_NOTEBOOK_PAGES),
});
export type InkNotebookPaperBackground = z.infer<typeof InkNotebookPaperBackground>;

export const InkNotebookBackground = z.discriminatedUnion('kind', [
  InkNotebookPdfBackground,
  InkNotebookPlannerBackground,
  InkNotebookPaperBackground,
]);
export type InkNotebookBackground = z.infer<typeof InkNotebookBackground>;

export const InkNotebookPageKind = z.enum(['day', 'week', 'month', 'year', 'other']);
export type InkNotebookPageKind = z.infer<typeof InkNotebookPageKind>;

export const InkNotebookPageDateSource = z.enum(['label', 'text', 'link', 'vision', 'rule', 'manual']);
export type InkNotebookPageDateSource = z.infer<typeof InkNotebookPageDateSource>;

export const InkNotebookPageDate = z.object({
  kind: InkNotebookPageKind,
  /** ISO date (`YYYY-MM-DD`), ISO week (`YYYY-Www`), month (`YYYY-MM`), or year (`YYYY`). */
  date: z.string().max(32).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  label: z.string().max(120).optional(),
  source: InkNotebookPageDateSource.optional(),
});
export type InkNotebookPageDate = z.infer<typeof InkNotebookPageDate>;

export const InkNotebookDateDetectionSummary = z.object({
  totalPages: z.number().int().nonnegative(),
  dayPages: z.number().int().nonnegative(),
  weekPages: z.number().int().nonnegative(),
  monthPages: z.number().int().nonnegative(),
  yearPages: z.number().int().nonnegative(),
  otherPages: z.number().int().nonnegative(),
  detectedCount: z.number().int().nonnegative(),
  profileId: z.string().nullable(),
  message: z.string(),
  confirmed: z.boolean().optional(),
});
export type InkNotebookDateDetectionSummary = z.infer<typeof InkNotebookDateDetectionSummary>;

export const InkNotebookDateManualRule = z.object({
  kind: z.literal('sequence'),
  startPage: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  unit: z.enum(['day', 'week', 'month']).default('day'),
  count: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES).optional(),
});
export type InkNotebookDateManualRule = z.infer<typeof InkNotebookDateManualRule>;

export const InkNotebookRectPt = z.object({
  xPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
  yPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
  widthPt: z.number().finite().positive().max(MAX_INK_PAGE_DIM_PT),
  heightPt: z.number().finite().positive().max(MAX_INK_PAGE_DIM_PT),
});
export type InkNotebookRectPt = z.infer<typeof InkNotebookRectPt>;

export const InkNotebookRegionKind = z.enum([
  'day-cell',
  'week-row',
  'month-block',
  'time-slot',
  'section',
]);
export type InkNotebookRegionKind = z.infer<typeof InkNotebookRegionKind>;

export const InkNotebookLayoutRegion = z.object({
  id: z.string().min(1).max(160),
  kind: InkNotebookRegionKind,
  date: z.string().max(32).optional(),
  time: z.string().max(32).optional(),
  label: z.string().max(160).optional(),
  rect: InkNotebookRectPt,
  labelRect: InkNotebookRectPt.optional(),
  source: z.enum(['link', 'text', 'manual', 'template']).optional(),
});
export type InkNotebookLayoutRegion = z.infer<typeof InkNotebookLayoutRegion>;

export const InkNotebookLayoutPage = z.object({
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  widthPt: z.number().finite().positive(),
  heightPt: z.number().finite().positive(),
  pageDate: InkNotebookPageDate.nullable(),
  regions: z.array(InkNotebookLayoutRegion),
});
export type InkNotebookLayoutPage = z.infer<typeof InkNotebookLayoutPage>;

export interface InkNotebookMetadata {
  formatVersion: string;
  minReaderVersion: string;
  background: InkNotebookBackground;
  datesConfirmed?: boolean;
  pageDates?: Record<string, InkNotebookPageDate>;
  regionOverrides?: Record<string, InkNotebookLayoutRegion[]>;
  /** Bookmarked / flagged page keys (`"1"`, `"p_..."`, `"2027-12-14"`). */
  flaggedPages?: string[];
}

/** Normalizes flagged page keys: validates against `INK_PAGE_KEY_RE`, deduplicates, and sorts deterministically. */
export function normalizeFlaggedNotebookPages(pages: readonly string[] | undefined): string[] {
  if (!pages || pages.length === 0) return [];
  const set = new Set<string>();
  for (const raw of pages) {
    const clean = String(raw).trim();
    if (clean && INK_PAGE_KEY_RE.test(clean)) {
      set.add(clean);
    }
  }
  return [...set].sort((a, b) => {
    const aNum = /^[1-9]\d*$/.test(a);
    const bNum = /^[1-9]\d*$/.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    return compareAscii(a, b);
  });
}

/** Returns `[widthPt, heightPt]` for 1-based `page` (or paper pageId) from any notebook background. */
export function pageSizeForNotebookPage(
  bg: InkNotebookBackground,
  pageOrKey: number | string,
): [number, number] {
  if (bg.kind === 'pdf') {
    const override = bg.pageSizes?.[String(pageOrKey)];
    if (override) return [override[0], override[1]];
    return [bg.defaultSize[0], bg.defaultSize[1]];
  }
  if (bg.kind === 'paper') {
    const entry =
      typeof pageOrKey === 'number'
        ? bg.pages[pageOrKey - 1]
        : bg.pages.find((p) => p.id === pageOrKey) ??
          (/^[1-9]\d*$/.test(pageOrKey) ? bg.pages[Number(pageOrKey) - 1] : undefined);
    if (entry?.size) return [entry.size[0], entry.size[1]];
    return [bg.defaultSize[0], bg.defaultSize[1]];
  }
  return [bg.defaultSize[0], bg.defaultSize[1]];
}

/** Returns the effective paper template for a page in a paper notebook. */
export function paperTemplateForNotebookPage(
  bg: InkNotebookPaperBackground,
  pageOrKey: number | string,
): InkPaperTemplate {
  const entry =
    typeof pageOrKey === 'number'
      ? bg.pages[pageOrKey - 1]
      : bg.pages.find((p) => p.id === pageOrKey) ??
        (/^[1-9]\d*$/.test(pageOrKey) ? bg.pages[Number(pageOrKey) - 1] : undefined);
  return entry?.template ?? bg.defaultTemplate;
}

/**
 * Summarizes an array of per-page `[widthPt, heightPt]` dimensions into a
 * compact `{ defaultSize, pageSizes }` representation so a 506-page uniform
 * planner stores one `defaultSize` and an empty `pageSizes` override map.
 */
export function summarizeNotebookPageSizes(
  sizes: ReadonlyArray<readonly [number, number]>,
): { defaultSize: [number, number]; pageSizes?: Record<string, [number, number]> } {
  if (sizes.length === 0) {
    return { defaultSize: [612, 792] };
  }
  const normalized: Array<[number, number]> = sizes.map(([w, h]) => [
    roundTo(Math.max(1, Math.min(MAX_INK_PAGE_DIM_PT, w)), 2),
    roundTo(Math.max(1, Math.min(MAX_INK_PAGE_DIM_PT, h)), 2),
  ]);

  const counts = new Map<string, { size: [number, number]; count: number }>();
  for (const sz of normalized) {
    const key = `${sz[0]}x${sz[1]}`;
    const prev = counts.get(key);
    if (prev) prev.count += 1;
    else counts.set(key, { size: sz, count: 1 });
  }

  let best = { size: normalized[0]!, count: 0 };
  for (const entry of counts.values()) {
    if (entry.count > best.count) best = entry;
  }

  const overrides: Record<string, [number, number]> = {};
  let hasOverrides = false;
  for (let i = 0; i < normalized.length; i++) {
    const sz = normalized[i]!;
    if (sz[0] !== best.size[0] || sz[1] !== best.size[1]) {
      overrides[String(i + 1)] = sz;
      hasOverrides = true;
    }
  }

  return hasOverrides
    ? { defaultSize: best.size, pageSizes: overrides }
    : { defaultSize: best.size };
}

function serializeBackgroundYamlLines(background: InkNotebookBackground): string[] {
  const lines: string[] = ['background:'];
  if (background.kind === 'pdf') {
    lines.push(
      '  kind: pdf',
      `  file: ${JSON.stringify(background.file)}`,
      `  pageCount: ${background.pageCount}`,
      `  defaultSize: [${roundTo(background.defaultSize[0], 2)}, ${roundTo(background.defaultSize[1], 2)}]`,
    );
    const overrideKeys = background.pageSizes
      ? Object.keys(background.pageSizes).sort((a, b) => Number(a) - Number(b))
      : [];
    if (overrideKeys.length > 0 && background.pageSizes) {
      lines.push('  pageSizes:');
      for (const k of overrideKeys) {
        const sz = background.pageSizes[k]!;
        lines.push(`    "${k}": [${roundTo(sz[0], 2)}, ${roundTo(sz[1], 2)}]`);
      }
    }
    const hidden = normalizeHiddenPdfPages(background.hiddenPages, background.pageCount);
    if (hidden.length > 0) {
      lines.push(`  hiddenPages: [${hidden.join(', ')}]`);
    }
    return lines;
  }

  if (background.kind === 'planner') {
    lines.push(
      '  kind: planner',
      `  template: ${background.template}`,
      `  startYear: ${background.startYear}`,
      `  weekStart: ${background.weekStart}`,
      `  defaultSize: [${roundTo(background.defaultSize[0], 2)}, ${roundTo(background.defaultSize[1], 2)}]`,
    );
    return lines;
  }

  // kind === 'paper'
  lines.push(
    '  kind: paper',
    `  defaultTemplate: ${background.defaultTemplate}`,
    `  defaultSize: [${roundTo(background.defaultSize[0], 2)}, ${roundTo(background.defaultSize[1], 2)}]`,
    `  pageCount: ${background.pages.length}`,
    '  pages:',
  );
  for (const p of background.pages) {
    const cleanEntry: InkPaperPageEntry = {
      id: p.id,
      ...(p.template ? { template: p.template } : {}),
      ...(p.size ? { size: [roundTo(p.size[0], 2), roundTo(p.size[1], 2)] } : {}),
    };
    lines.push(`    - ${JSON.stringify(cleanEntry)}`);
  }
  return lines;
}

/** Creates initial plain-Markdown `.ink.md` content for a newly created PDF, generated planner, or paper notebook. */
export function createInkNotebookMarkdown(opts: {
  title: string;
  pdfRelPath?: string;
  background:
    | InkNotebookBackground
    | {
        kind?: 'pdf';
        file?: string;
        pageCount: number;
        defaultSize: InkNotebookPageSize;
        pageSizes?: Record<string, InkNotebookPageSize>;
        hiddenPages?: number[];
      };
  pageDates?: Record<string, InkNotebookPageDate>;
  datesConfirmed?: boolean;
}): string {
  const { title, pageDates, datesConfirmed } = opts;
  const rawBg = opts.background;
  const pdfHidden =
    rawBg.kind !== 'planner' && rawBg.kind !== 'paper'
      ? normalizeHiddenPdfPages(rawBg.hiddenPages, rawBg.pageCount)
      : [];
  const background: InkNotebookBackground =
    rawBg.kind === 'planner' || rawBg.kind === 'paper'
      ? rawBg
      : {
          kind: 'pdf',
          file: rawBg.file ?? opts.pdfRelPath ?? '',
          pageCount: rawBg.pageCount,
          defaultSize: rawBg.defaultSize,
          ...(rawBg.pageSizes ? { pageSizes: rawBg.pageSizes } : {}),
          ...(pdfHidden.length > 0 ? { hiddenPages: pdfHidden } : {}),
        };
  const lines: string[] = [
    '---',
    `${INK_NOTEBOOK_FRONTMATTER_KEY}: ${JSON.stringify(INK_NOTEBOOK_SUPPORTED_VERSION)}`,
    `${INK_NOTEBOOK_FRONTMATTER_KEY}-min: "1.0"`,
    ...serializeBackgroundYamlLines(background),
  ];

  if (datesConfirmed !== undefined) {
    lines.push(`datesConfirmed: ${datesConfirmed ? 'true' : 'false'}`);
  }
  if (pageDates && Object.keys(pageDates).length > 0) {
    lines.push('pageDates:');
    for (const k of Object.keys(pageDates).sort((a, b) => Number(a) - Number(b))) {
      lines.push(`  "${k}": ${JSON.stringify(pageDates[k])}`);
    }
  }

  const subtitle =
    background.kind === 'pdf'
      ? `PDF-backed ink notebook (\`${background.file}\`, ${background.pageCount} ${background.pageCount === 1 ? 'page' : 'pages'}).`
      : background.kind === 'planner'
        ? `Generated planner notebook (${background.startYear}, ${background.template}, week starts ${background.weekStart}).`
        : `Paper ink notebook (${background.defaultTemplate}, ${background.pages.length} ${background.pages.length === 1 ? 'page' : 'pages'}).`;

  lines.push('---', '', `# ${title}`, '', subtitle, '');
  return lines.join('\n');
}

function parseYamlStringScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlSizeTuple(raw: string): [number, number] | null {
  const m = /^\[\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*\]$/.exec(raw.trim());
  if (!m?.[1] || !m?.[2]) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return [w, h];
}

function parseInlineYamlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to simple flow map parser (`{ kind: day, date: 2026-12-13 }`)
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        const inner = trimmed.slice(1, -1).trim();
        const out: Record<string, unknown> = {};
        if (!inner) return out;
        for (const part of inner.split(',')) {
          const colon = part.indexOf(':');
          if (colon <= 0) continue;
          const k = parseYamlStringScalar(part.slice(0, colon).trim());
          const v = parseYamlStringScalar(part.slice(colon + 1).trim());
          if (k) out[k] = v;
        }
        return out;
      }
      return undefined;
    }
  }
  return parseYamlStringScalar(trimmed);
}

export type ParseInkNotebookManifestResult =
  | { ok: true; metadata: InkNotebookMetadata; backgroundPath: string | null }
  | { ok: false; error: string };

/**
 * Parses `.ink.md` YAML frontmatter into strongly validated `InkNotebookMetadata`.
 * Never throws; tolerates additional user/future frontmatter keys (tags, icon)
 * while reading PA-297 `pageDates`, `datesConfirmed`, and `regionOverrides`.
 */
export function parseInkNotebookFrontmatter(
  markdown: string,
  notebookRelPath?: string,
): ParseInkNotebookManifestResult {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized);
  if (!fmMatch?.[1]) {
    return { ok: false, error: 'Ink notebook is missing YAML frontmatter.' };
  }

  const yamlLines = fmMatch[1].split(/\r?\n/);
  let formatVersion: string = INK_NOTEBOOK_SUPPORTED_VERSION;
  let minReaderVersion = '1.0';
  let bgKind: string | null = null;
  let bgFile: string | null = null;
  let bgPageCount: number | null = null;
  let bgDefaultSize: [number, number] | null = null;
  const bgPageSizes: Record<string, [number, number]> = {};
  let hasPageSizeOverrides = false;
  const bgHiddenPages: number[] = [];
  // Planner & paper background fields (PA-300)
  let bgTemplate: string | null = null;
  let bgStartYear: number | null = null;
  let bgWeekStart: string | null = null;
  let bgDefaultTemplate: string | null = null;
  const bgPaperPages: InkPaperPageEntry[] = [];

  let datesConfirmed: boolean | undefined;
  const pageDates: Record<string, InkNotebookPageDate> = {};
  let hasPageDates = false;
  const regionOverrides: Record<string, InkNotebookLayoutRegion[]> = {};
  let hasRegionOverrides = false;
  const flaggedPagesRaw: string[] = [];

  let section:
    | 'root'
    | 'background'
    | 'pageSizes'
    | 'hiddenPages'
    | 'paperPages'
    | 'pageDates'
    | 'pageDateItem'
    | 'regionOverrides'
    | 'flaggedPages'
    | 'other' = 'root';
  let bgIndent = 0;
  let psIndent = 0;
  let hpIndent = 0;
  let ppIndent = 0;
  let pdIndent = 0;
  let pdItemKey: string | null = null;
  let pdItemIndent = 0;
  let roIndent = 0;
  let fpIndent = 0;

  for (const rawLine of yamlLines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      section = 'root';
      pdItemKey = null;
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      if (key === INK_NOTEBOOK_FRONTMATTER_KEY && val) {
        formatVersion = parseYamlStringScalar(val);
      } else if (key === `${INK_NOTEBOOK_FRONTMATTER_KEY}-min` && val) {
        minReaderVersion = parseYamlStringScalar(val);
      } else if (key === 'datesConfirmed' && val) {
        if (val === 'true') datesConfirmed = true;
        else if (val === 'false') datesConfirmed = false;
      } else if (key === 'background') {
        section = 'background';
        bgIndent = 0;
      } else if (key === 'pageDates') {
        section = 'pageDates';
        pdIndent = 0;
      } else if (key === 'regionOverrides') {
        section = 'regionOverrides';
        roIndent = 0;
      } else if (key === 'flaggedPages') {
        if (val.startsWith('[')) {
          const parsedList = parseInlineYamlValue(val);
          if (Array.isArray(parsedList)) {
            for (const item of parsedList) {
              if (typeof item === 'string' || typeof item === 'number') {
                flaggedPagesRaw.push(String(item));
              }
            }
          }
          section = 'root';
        } else {
          section = 'flaggedPages';
          fpIndent = 0;
        }
      } else {
        section = 'other';
      }
      continue;
    }

    if (section === 'pageSizes') {
      if (indent <= psIndent) {
        section = indent > bgIndent ? 'background' : 'root';
      } else {
        const colon = line.indexOf(':');
        if (colon > 0) {
          const rawKey = parseYamlStringScalar(line.slice(0, colon).trim());
          const rawVal = line.slice(colon + 1).trim();
          const sz = parseYamlSizeTuple(rawVal);
          if (/^[1-9]\d{0,5}$/.test(rawKey) && sz) {
            bgPageSizes[rawKey] = sz;
            hasPageSizeOverrides = true;
          }
        }
        continue;
      }
    }

    if (section === 'hiddenPages') {
      if (indent <= hpIndent) {
        section = indent > bgIndent ? 'background' : 'root';
      } else {
        if (line.startsWith('-')) {
          const n = Number(line.slice(1).trim());
          if (Number.isInteger(n) && n >= 1 && n <= MAX_INK_NOTEBOOK_PAGES) {
            bgHiddenPages.push(n);
          }
        }
        continue;
      }
    }

    if (section === 'paperPages') {
      if (indent <= ppIndent) {
        section = indent > bgIndent ? 'background' : 'root';
      } else {
        if (line.startsWith('-')) {
          const itemRaw = line.slice(1).trim();
          const parsedItem = parseInlineYamlValue(itemRaw);
          const validatedEntry = InkPaperPageEntry.safeParse(parsedItem);
          if (validatedEntry.success) {
            bgPaperPages.push(validatedEntry.data);
          }
        }
        continue;
      }
    }

    if (section === 'pageDateItem' && pdItemKey) {
      if (indent <= pdItemIndent) {
        section = 'pageDates';
        pdItemKey = null;
      } else {
        const colon = line.indexOf(':');
        if (colon > 0) {
          const k = parseYamlStringScalar(line.slice(0, colon).trim());
          const v = parseYamlStringScalar(line.slice(colon + 1).trim());
          const existing = (pageDates[pdItemKey] ?? { kind: 'other' }) as Record<string, unknown>;
          existing[k] = v;
          const validatedItem = InkNotebookPageDate.safeParse(existing);
          if (validatedItem.success) {
            pageDates[pdItemKey] = validatedItem.data;
            hasPageDates = true;
          }
        }
        continue;
      }
    }

    if (section === 'pageDates') {
      if (indent <= pdIndent) {
        section = 'root';
      } else {
        const colon = line.indexOf(':');
        if (colon > 0) {
          const rawKey = parseYamlStringScalar(line.slice(0, colon).trim());
          const rawVal = line.slice(colon + 1).trim();
          if (/^[1-9]\d{0,5}$/.test(rawKey)) {
            if (!rawVal) {
              section = 'pageDateItem';
              pdItemKey = rawKey;
              pdItemIndent = indent;
              pageDates[rawKey] = { kind: 'other' };
            } else {
              const parsedObj = parseInlineYamlValue(rawVal);
              const validatedItem = InkNotebookPageDate.safeParse(parsedObj);
              if (validatedItem.success) {
                pageDates[rawKey] = validatedItem.data;
                hasPageDates = true;
              }
            }
          }
        }
        continue;
      }
    }

    if (section === 'flaggedPages') {
      if (indent <= fpIndent) {
        section = 'root';
      } else {
        if (line.startsWith('-')) {
          const item = parseYamlStringScalar(line.slice(1).trim());
          if (item) flaggedPagesRaw.push(item);
        }
        continue;
      }
    }

    if (section === 'regionOverrides') {
      if (indent <= roIndent) {
        section = 'root';
      } else {
        const colon = line.indexOf(':');
        if (colon > 0) {
          const rawKey = parseYamlStringScalar(line.slice(0, colon).trim());
          const rawVal = line.slice(colon + 1).trim();
          if (INK_PAGE_KEY_RE.test(rawKey) && rawVal) {
            const parsedArr = parseInlineYamlValue(rawVal);
            const validatedArr = z.array(InkNotebookLayoutRegion).safeParse(parsedArr);
            if (validatedArr.success) {
              regionOverrides[rawKey] = validatedArr.data;
              hasRegionOverrides = true;
            }
          }
        }
        continue;
      }
    }

    if (section === 'background') {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      if (key === 'kind') {
        bgKind = parseYamlStringScalar(val);
      } else if (key === 'file') {
        bgFile = parseYamlStringScalar(val);
      } else if (key === 'pageCount') {
        const n = Number(val);
        if (Number.isInteger(n)) bgPageCount = n;
      } else if (key === 'defaultSize') {
        bgDefaultSize = parseYamlSizeTuple(val);
      } else if (key === 'pageSizes') {
        section = 'pageSizes';
        psIndent = indent;
      } else if (key === 'hiddenPages') {
        if (val.startsWith('[')) {
          const parsedList = parseInlineYamlValue(val);
          if (Array.isArray(parsedList)) {
            for (const item of parsedList) {
              const n = Number(item);
              if (Number.isInteger(n) && n >= 1 && n <= MAX_INK_NOTEBOOK_PAGES) {
                bgHiddenPages.push(n);
              }
            }
          }
        } else {
          section = 'hiddenPages';
          hpIndent = indent;
        }
      } else if (key === 'template') {
        bgTemplate = parseYamlStringScalar(val);
      } else if (key === 'startYear') {
        const n = Number(val);
        if (Number.isInteger(n)) bgStartYear = n;
      } else if (key === 'weekStart') {
        bgWeekStart = parseYamlStringScalar(val);
      } else if (key === 'defaultTemplate') {
        bgDefaultTemplate = parseYamlStringScalar(val);
      } else if (key === 'pages') {
        if (val.startsWith('[')) {
          const parsedList = parseInlineYamlValue(val);
          if (Array.isArray(parsedList)) {
            for (const item of parsedList) {
              const v = InkPaperPageEntry.safeParse(item);
              if (v.success) bgPaperPages.push(v.data);
            }
          }
        } else {
          section = 'paperPages';
          ppIndent = indent;
        }
      }
    }
  }

  let bgCandidate: unknown;
  if (bgKind === 'planner') {
    bgCandidate = {
      kind: 'planner',
      ...(bgTemplate ? { template: bgTemplate } : {}),
      startYear: bgStartYear,
      ...(bgWeekStart ? { weekStart: bgWeekStart } : {}),
      ...(bgDefaultSize ? { defaultSize: bgDefaultSize } : {}),
    };
  } else if (bgKind === 'paper') {
    bgCandidate = {
      kind: 'paper',
      ...(bgDefaultTemplate ? { defaultTemplate: bgDefaultTemplate } : {}),
      ...(bgDefaultSize ? { defaultSize: bgDefaultSize } : {}),
      pageCount: bgPaperPages.length > 0 ? bgPaperPages.length : bgPageCount,
      pages: bgPaperPages,
    };
  } else {
    const normalizedHidden = normalizeHiddenPdfPages(bgHiddenPages, bgPageCount ?? undefined);
    bgCandidate = {
      kind: bgKind,
      file: bgFile,
      pageCount: bgPageCount,
      defaultSize: bgDefaultSize,
      ...(hasPageSizeOverrides ? { pageSizes: bgPageSizes } : {}),
      ...(normalizedHidden.length > 0 ? { hiddenPages: normalizedHidden } : {}),
    };
  }

  const validated = InkNotebookBackground.safeParse(bgCandidate);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `Invalid notebook background metadata (${loc}${issue?.message ?? 'validation failed'}).`,
    };
  }

  let backgroundPath: string | null = null;
  if (validated.data.kind === 'pdf') {
    backgroundPath = notebookRelPath
      ? resolveInkNotebookBackgroundPath(notebookRelPath, validated.data.file)
      : null;
    if (notebookRelPath && !backgroundPath) {
      return {
        ok: false,
        error: `Invalid notebook background file path: ${validated.data.file}`,
      };
    }
  }

  const normalizedFlagged = normalizeFlaggedNotebookPages(flaggedPagesRaw);

  return {
    ok: true,
    metadata: {
      formatVersion,
      minReaderVersion,
      background: validated.data,
      ...(datesConfirmed !== undefined ? { datesConfirmed } : {}),
      ...(hasPageDates ? { pageDates } : {}),
      ...(hasRegionOverrides ? { regionOverrides } : {}),
      ...(normalizedFlagged.length > 0 ? { flaggedPages: normalizedFlagged } : {}),
    },
    backgroundPath,
  };
}

const MANAGED_INK_FM_KEYS = new Set(['datesConfirmed', 'pageDates', 'regionOverrides', 'flaggedPages']);

/**
 * Updates `background`, `datesConfirmed`, `pageDates`, `regionOverrides`, and/or `flaggedPages`
 * in an existing `.ink.md` YAML frontmatter block while preserving all other
 * frontmatter keys (such as `tags`, `icon`) and the Markdown body untouched.
 */
export function spliceInkNotebookFrontmatter(
  markdown: string,
  updates: {
    background?: InkNotebookBackground;
    datesConfirmed?: boolean | null;
    pageDates?: Record<string, InkNotebookPageDate> | null;
    regionOverrides?: Record<string, InkNotebookLayoutRegion[]> | null;
    flaggedPages?: string[] | null;
  },
): string {
  const hasBom = markdown.startsWith('\uFEFF');
  const normalized = hasBom ? markdown.slice(1) : markdown;
  const eol = normalized.includes('\r\n') ? '\r\n' : '\n';
  const fmMatch = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(normalized);
  if (!fmMatch) return markdown;

  const openFence = fmMatch[1]!;
  const inner = fmMatch[2]!;
  const closeFence = fmMatch[3]!;
  const body = normalized.slice(fmMatch[0].length);

  const keysToStrip = new Set(MANAGED_INK_FM_KEYS);
  if (updates.background !== undefined) keysToStrip.add('background');

  // Strip managed top-level blocks so we rewrite them deterministically.
  const keptLines: string[] = [];
  const rawLines = inner.split(/\r?\n/);
  let skippingManaged = false;
  for (const line of rawLines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (indent === 0 && trimmed && !trimmed.startsWith('#')) {
      const colon = trimmed.indexOf(':');
      const key = colon > 0 ? trimmed.slice(0, colon).trim() : '';
      if (keysToStrip.has(key)) {
        skippingManaged = true;
        continue;
      }
      skippingManaged = false;
    } else if (skippingManaged && (indent > 0 || !trimmed)) {
      continue;
    } else {
      skippingManaged = false;
    }
    keptLines.push(line);
  }

  // Re-append updated values (or preserved values when update field is undefined).
  const parsedExisting = parseInkNotebookFrontmatter(markdown);
  const existingMeta = parsedExisting.ok ? parsedExisting.metadata : null;

  if (updates.background !== undefined) {
    keptLines.push(...serializeBackgroundYamlLines(updates.background));
  }

  const nextDatesConfirmed =
    updates.datesConfirmed === null
      ? undefined
      : updates.datesConfirmed !== undefined
        ? updates.datesConfirmed
        : existingMeta?.datesConfirmed;

  const nextPageDates =
    updates.pageDates === null
      ? undefined
      : updates.pageDates !== undefined
        ? updates.pageDates
        : existingMeta?.pageDates;

  const nextRegionOverrides =
    updates.regionOverrides === null
      ? undefined
      : updates.regionOverrides !== undefined
        ? updates.regionOverrides
        : existingMeta?.regionOverrides;

  const nextFlaggedPages =
    updates.flaggedPages === null
      ? undefined
      : updates.flaggedPages !== undefined
        ? normalizeFlaggedNotebookPages(updates.flaggedPages)
        : existingMeta?.flaggedPages
          ? normalizeFlaggedNotebookPages(existingMeta.flaggedPages)
          : undefined;

  if (nextDatesConfirmed !== undefined) {
    keptLines.push(`datesConfirmed: ${nextDatesConfirmed ? 'true' : 'false'}`);
  }
  if (nextPageDates && Object.keys(nextPageDates).length > 0) {
    keptLines.push('pageDates:');
    for (const k of Object.keys(nextPageDates).sort((a, b) => Number(a) - Number(b))) {
      keptLines.push(`  "${k}": ${JSON.stringify(nextPageDates[k])}`);
    }
  }
  if (nextRegionOverrides && Object.keys(nextRegionOverrides).length > 0) {
    keptLines.push('regionOverrides:');
    for (const k of Object.keys(nextRegionOverrides).sort(compareAscii)) {
      const list = nextRegionOverrides[k];
      if (list && list.length > 0) {
        keptLines.push(`  "${k}": ${JSON.stringify(list)}`);
      }
    }
  }
  if (nextFlaggedPages && nextFlaggedPages.length > 0) {
    keptLines.push(`flaggedPages: ${JSON.stringify(nextFlaggedPages)}`);
  }

  return `${hasBom ? '\uFEFF' : ''}${openFence}${keptLines.join(eol)}${closeFence}${body}`;
}

const INK_PAGES_SECTION_START = '<!-- pa-ink-pages:start -->';
const INK_PAGES_SECTION_END = '<!-- pa-ink-pages:end -->';

export interface InkRecognizedMarkdownLine {
  groupId: string;
  text: string;
  contextLabel?: string | null;
  effectiveDate?: string | null;
  confidence?: number;
}

/**
 * PA-298: Formats one recognized ink group into a Markdown bullet tagged with
 * an Obsidian-invisible HTML comment carrying its group id:
 * e.g. `- 12:00 · Promo <!-- pa-ink:g_a1b2c3d4e5 -->`
 */
export function formatInkRecognizedMarkdownLine(line: InkRecognizedMarkdownLine): string | null {
  const cleanText = line.text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleanText) return null;
  const cleanCtx = line.contextLabel
    ? line.contextLabel
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
    : null;
  const safeId = line.groupId.replace(/[^A-Za-z0-9_.:-]/g, '');
  const marker = safeId ? ` <!-- pa-ink:${safeId} -->` : '';
  return cleanCtx ? `- ${cleanCtx} · ${cleanText}${marker}` : `- ${cleanText}${marker}`;
}

export interface InkNotebookPageMarkdownSummary {
  page: number;
  pageKey?: string;
  pageDate?: InkNotebookPageDate | null;
  strokeCount: number;
  stickerNames: string[];
  textBoxes: string[];
  recognizedText?: string;
  recognizedGroups?: readonly InkRecognizedMarkdownLine[];
}

/**
 * Updates the date-headed index section inside `<notebook>.ink.md` so
 * `search_notes`, `fleet_search_notes`, and `read_note` show dates, text boxes,
 * stickers, and recognized handwriting alongside user notes outside the markers.
 */
export function syncInkNotebookDateSectionsInMarkdown(
  markdown: string,
  pages: readonly InkNotebookPageMarkdownSummary[],
): string {
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n';
  const sorted = [...pages]
    .filter(
      (p) =>
        p.strokeCount > 0 ||
        p.stickerNames.length > 0 ||
        p.textBoxes.length > 0 ||
        Boolean(p.recognizedText?.trim()) ||
        Boolean(p.recognizedGroups && p.recognizedGroups.some((g) => g.text.trim().length > 0)),
    )
    .sort((a, b) => {
      if (a.page !== b.page) return a.page - b.page;
      return compareAscii(a.pageKey ?? '', b.pageKey ?? '');
    });

  let sectionBlock = '';
  if (sorted.length > 0) {
    const out: string[] = [INK_PAGES_SECTION_START];
    for (const entry of sorted) {
      const dateStr = entry.pageDate?.date ?? null;
      const kindStr = entry.pageDate?.kind && entry.pageDate.kind !== 'other' ? entry.pageDate.kind : null;
      const isDateKeyed = Boolean(entry.pageKey && !/^[1-9]\d*$/.test(entry.pageKey) && !INK_PAPER_PAGE_ID_RE.test(entry.pageKey));
      const heading = isDateKeyed && dateStr
        ? `## ${dateStr}${kindStr && kindStr !== 'day' ? ` (${kindStr})` : ''}`
        : dateStr
          ? `## ${dateStr}${kindStr && kindStr !== 'day' ? ` (${kindStr})` : ''} — Page ${entry.page}`
          : `## Page ${entry.page}`;
      out.push('', heading);
      const formattedRecLines: string[] = [];
      if (entry.recognizedGroups && entry.recognizedGroups.length > 0) {
        for (const rg of entry.recognizedGroups) {
          const ctx =
            rg.contextLabel ||
            (rg.effectiveDate && rg.effectiveDate !== dateStr ? rg.effectiveDate : null);
          const formatted = formatInkRecognizedMarkdownLine({ ...rg, contextLabel: ctx });
          if (formatted) formattedRecLines.push(formatted);
        }
      }
      if (formattedRecLines.length > 0) {
        for (const line of formattedRecLines) out.push(line);
      } else if (entry.recognizedText?.trim()) {
        out.push('', entry.recognizedText.trim());
      }
      if (entry.textBoxes.length > 0) {
        for (const tb of entry.textBoxes) {
          const sanitized = tb.replace(/<!--[\s\S]*?-->/g, ' ').trim();
          if (!sanitized) continue;
          const lines = sanitized.split(/\r?\n/).map((l) => l.trimEnd());
          if (lines.length === 1) {
            out.push(`- ${lines[0]}`);
          } else {
            out.push(`- ${lines[0]}`);
            for (let li = 1; li < lines.length; li++) {
              out.push(lines[li] ? `  ${lines[li]}` : '');
            }
          }
        }
      }
      if (entry.stickerNames.length > 0) {
        out.push(`- Stickers: ${entry.stickerNames.join(', ')}`);
      }
      if (
        entry.strokeCount > 0 &&
        entry.textBoxes.length === 0 &&
        formattedRecLines.length === 0 &&
        !entry.recognizedText?.trim()
      ) {
        out.push(`- ${entry.strokeCount} ink ${entry.strokeCount === 1 ? 'stroke' : 'strokes'}`);
      }
    }
    out.push('', INK_PAGES_SECTION_END);
    sectionBlock = out.join(eol);
  }

  const startIdx = markdown.indexOf(INK_PAGES_SECTION_START);
  const endIdx = markdown.indexOf(INK_PAGES_SECTION_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = markdown.slice(0, startIdx).replace(/[ \t\r\n]+$/, '');
    const after = markdown.slice(endIdx + INK_PAGES_SECTION_END.length).replace(/^[ \t\r\n]+/, '');
    if (!sectionBlock) {
      return after ? `${before}${eol}${eol}${after}` : `${before}${eol}`;
    }
    return after
      ? `${before}${eol}${eol}${sectionBlock}${eol}${eol}${after}`
      : `${before}${eol}${eol}${sectionBlock}${eol}`;
  }

  if (!sectionBlock) return markdown;
  const trimmed = markdown.replace(/[ \t\r\n]+$/, '');
  return `${trimmed}${eol}${eol}${sectionBlock}${eol}`;
}

// ---------------------------------------------------------------------------
// Ink Page Schema Version 2 (absolute page coordinates in pt)

export const INK_NOTEBOOK_TOOLS = ['pen', 'highlighter'] as const;
export type InkNotebookTool = (typeof INK_NOTEBOOK_TOOLS)[number];
export const InkNotebookTool = z.enum(INK_NOTEBOOK_TOOLS);

/**
 * Single stylus/pointer sample in absolute page coordinates (PDF points, top-left origin):
 * `[xPt, yPt, pressure, tiltX, tiltY, tOffsetMs]`
 * - `xPt`, `yPt`: page coordinates in pt (top-left origin, matching viewport scale=1)
 * - `pressure`: normalized pressure (`0..2`, default `0.5` for mouse/touch)
 * - `tiltX`, `tiltY`: stylus tilt in degrees (`-90..90`, `0` when absent)
 * - `tOffsetMs`: milliseconds elapsed since `stroke.createdAt` (`>= 0`)
 */
export const InkNotebookPoint = z.tuple([
  z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
  z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
  z.number().finite().min(0).max(2),
  z.number().finite().min(-90).max(90),
  z.number().finite().min(-90).max(90),
  z.number().finite().min(0).max(86_400_000),
]);
export type InkNotebookPoint = z.infer<typeof InkNotebookPoint>;

export const InkNotebookStroke = z
  .object({
    id: z.string().regex(INK_STROKE_ID_RE, 'Stroke id must be 1..80 safe characters'),
    tool: InkNotebookTool,
    color: z.string().regex(INK_HEX_COLOR_RE, 'Stroke color must be a hex color'),
    widthPt: z.number().finite().gt(0).max(256),
    opacity: z.number().finite().gt(0).max(1),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    points: z.array(InkNotebookPoint).min(1).max(MAX_INK_PAGE_POINTS_PER_STROKE),
  })
  .strict();
export type InkNotebookStroke = z.infer<typeof InkNotebookStroke>;

export const MAX_INK_PAGE_STICKERS = 500;
export const MAX_INK_PAGE_TEXT_BOXES = 200;

/** PA-299: Font size (pt) and color presets for ink notebook text boxes. */
export const INK_TEXT_BOX_FONT_SIZES = [11, 14, 18, 24, 32] as const;
export const INK_TEXT_BOX_COLORS = [
  { id: 'charcoal', label: 'Charcoal', hex: '#1f2937' },
  { id: 'navy', label: 'Navy', hex: '#1d4ed8' },
  { id: 'crimson', label: 'Crimson', hex: '#dc2626' },
  { id: 'forest', label: 'Forest', hex: '#15803d' },
  { id: 'plum', label: 'Plum', hex: '#7c3aed' },
  { id: 'amber', label: 'Amber', hex: '#b45309' },
] as const;

export const InkNotebookStrokeTombstone = z
  .object({
    id: z.string().regex(INK_STROKE_ID_RE, 'Tombstone stroke id must be 1..80 safe characters'),
    deletedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookStrokeTombstone = z.infer<typeof InkNotebookStrokeTombstone>;

export const InkNotebookSticker = z
  .object({
    id: z.string().regex(INK_STROKE_ID_RE, 'Sticker instance id must be 1..80 safe characters'),
    stickerId: z.string().min(1).max(160),
    /** Vault-relative path to the copied asset under `Assets/clipart/...` (for cross-device git sync). */
    assetPath: z.string().min(1).max(512),
    name: z.string().max(160).optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    xPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
    yPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
    widthPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    heightPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    rotationDeg: z.number().finite().min(-360).max(360).default(0),
    opacity: z.number().finite().gt(0).max(1).default(1),
    source: z.enum(['user', 'agent']).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookSticker = z.infer<typeof InkNotebookSticker>;

export const InkNotebookTextBox = z
  .object({
    id: z.string().regex(INK_STROKE_ID_RE, 'Text box id must be 1..80 safe characters'),
    text: z.string().min(1).max(8_000),
    xPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
    yPt: z.number().finite().min(INK_PAGE_COORD_MIN_PT).max(INK_PAGE_COORD_MAX_PT),
    widthPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    heightPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    fontSizePt: z.number().finite().min(6).max(144).default(14),
    color: z.string().regex(INK_HEX_COLOR_RE, 'Text box color must be a hex color').default('#1f2937'),
    source: z.enum(['user', 'agent']).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookTextBox = z.infer<typeof InkNotebookTextBox>;

export const InkNotebookPageData = z
  .object({
    version: z.literal(INK_PAGE_SCHEMA_VERSION),
    page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
    /** Optional non-numeric page key for generated planner dates (`2027-12-14`) or paper stable IDs (`p_...`). */
    pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
    widthPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    heightPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    strokes: z.array(InkNotebookStroke).max(MAX_INK_PAGE_STROKES),
    tombstones: z.array(InkNotebookStrokeTombstone).max(MAX_INK_PAGE_TOMBSTONES).optional(),
    stickers: z.array(InkNotebookSticker).max(MAX_INK_PAGE_STICKERS).optional(),
    stickerTombstones: z.array(InkNotebookStrokeTombstone).max(MAX_INK_PAGE_TOMBSTONES).optional(),
    textBoxes: z.array(InkNotebookTextBox).max(MAX_INK_PAGE_TEXT_BOXES).optional(),
    textBoxTombstones: z.array(InkNotebookStrokeTombstone).max(MAX_INK_PAGE_TOMBSTONES).optional(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookPageData = z.infer<typeof InkNotebookPageData>;

/** True when a page carries zero strokes, stickers, text boxes, and tombstones. */
export function isInkNotebookPageEmpty(page: InkNotebookPageData): boolean {
  return (
    page.strokes.length === 0 &&
    (page.tombstones?.length ?? 0) === 0 &&
    (page.stickers?.length ?? 0) === 0 &&
    (page.stickerTombstones?.length ?? 0) === 0 &&
    (page.textBoxes?.length ?? 0) === 0 &&
    (page.textBoxTombstones?.length ?? 0) === 0
  );
}

// ---------------------------------------------------------------------------
// Canonicalization, validation, serialization & tombstone compaction

export function canonicalizeInkNotebookPoint(pt: InkNotebookPoint): InkNotebookPoint {
  return [
    roundTo(pt[0], 2),
    roundTo(pt[1], 2),
    roundTo(pt[2], 3),
    roundTo(pt[3], 1),
    roundTo(pt[4], 1),
    Math.max(0, Math.round(pt[5])),
  ];
}

export function canonicalizeInkNotebookStroke(s: InkNotebookStroke): InkNotebookStroke {
  return {
    id: s.id,
    tool: s.tool,
    color: s.color.toLowerCase(),
    widthPt: roundTo(s.widthPt, 2),
    opacity: roundTo(s.opacity, 3),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    points: s.points.map(canonicalizeInkNotebookPoint),
  };
}

export function serializeInkNotebookStroke(s: InkNotebookStroke): string {
  return JSON.stringify(canonicalizeInkNotebookStroke(s));
}

export function canonicalizeInkNotebookTombstone(
  t: InkNotebookStrokeTombstone,
): InkNotebookStrokeTombstone {
  return {
    id: t.id,
    deletedAt: t.deletedAt,
  };
}

export function compactExpiredInkPageTombstones(
  tombstones: readonly InkNotebookStrokeTombstone[],
  nowMs = Date.now(),
  retentionMs = INK_PAGE_TOMBSTONE_RETENTION_MS,
): InkNotebookStrokeTombstone[] {
  return tombstones.filter((t) => {
    const ts = Date.parse(t.deletedAt);
    if (!Number.isFinite(ts)) return true;
    return nowMs - ts <= retentionMs;
  });
}

function compareIsoTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta < tb ? -1 : 1;
  }
  return compareAscii(a, b);
}

export function canonicalizeInkNotebookSticker(s: InkNotebookSticker): InkNotebookSticker {
  return {
    id: s.id,
    stickerId: s.stickerId,
    assetPath: s.assetPath,
    ...(s.name !== undefined ? { name: s.name } : {}),
    sha256: s.sha256.toLowerCase(),
    xPt: roundTo(s.xPt, 2),
    yPt: roundTo(s.yPt, 2),
    widthPt: roundTo(s.widthPt, 2),
    heightPt: roundTo(s.heightPt, 2),
    rotationDeg: roundTo(s.rotationDeg ?? 0, 2),
    opacity: roundTo(s.opacity ?? 1, 3),
    ...(s.source !== undefined ? { source: s.source } : {}),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

export function canonicalizeInkNotebookTextBox(t: InkNotebookTextBox): InkNotebookTextBox {
  return {
    id: t.id,
    text: t.text,
    xPt: roundTo(t.xPt, 2),
    yPt: roundTo(t.yPt, 2),
    widthPt: roundTo(t.widthPt, 2),
    heightPt: roundTo(t.heightPt, 2),
    fontSizePt: roundTo(t.fontSizePt ?? 14, 1),
    color: (t.color ?? '#1f2937').toLowerCase(),
    ...(t.source !== undefined ? { source: t.source } : {}),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

type ItemOrTombstone<T> =
  | { kind: 'item'; item: T; ts: string; createdAt: string; id: string }
  | { kind: 'tombstone'; tombstone: InkNotebookStrokeTombstone; ts: string; id: string };

function pickNewerItemState<T>(
  a: ItemOrTombstone<T>,
  b: ItemOrTombstone<T>,
  serializeItem: (item: T) => string,
): ItemOrTombstone<T> {
  const cmp = compareIsoTimestamps(a.ts, b.ts);
  if (cmp !== 0) return cmp > 0 ? a : b;
  if (a.kind === 'tombstone' && b.kind === 'tombstone') return a;
  if (a.kind === 'tombstone') return a;
  if (b.kind === 'tombstone') return b;
  return serializeItem(a.item) >= serializeItem(b.item) ? a : b;
}

function canonicalizeItemCollection<
  T extends { id: string; createdAt: string; updatedAt: string },
>(
  items: readonly T[],
  tombstonesIn: readonly InkNotebookStrokeTombstone[],
  canonicalizeItem: (item: T) => T,
  serializeItem: (item: T) => string,
): { items: T[]; tombstones: InkNotebookStrokeTombstone[] } {
  const stateById = new Map<string, ItemOrTombstone<T>>();
  for (const raw of items) {
    const canon = canonicalizeItem(raw);
    const entry: ItemOrTombstone<T> = {
      kind: 'item',
      item: canon,
      ts: canon.updatedAt,
      createdAt: canon.createdAt,
      id: canon.id,
    };
    const prev = stateById.get(canon.id);
    stateById.set(canon.id, prev ? pickNewerItemState(prev, entry, serializeItem) : entry);
  }
  for (const rawT of tombstonesIn) {
    const canon = canonicalizeInkNotebookTombstone(rawT);
    const entry: ItemOrTombstone<T> = {
      kind: 'tombstone',
      tombstone: canon,
      ts: canon.deletedAt,
      id: canon.id,
    };
    const prev = stateById.get(canon.id);
    stateById.set(canon.id, prev ? pickNewerItemState(prev, entry, serializeItem) : entry);
  }

  const outItems: T[] = [];
  const outTombstones: InkNotebookStrokeTombstone[] = [];
  for (const entry of stateById.values()) {
    if (entry.kind === 'item') outItems.push(entry.item);
    else outTombstones.push(entry.tombstone);
  }
  outItems.sort((a, b) => {
    const tCmp = compareIsoTimestamps(a.createdAt, b.createdAt);
    return tCmp !== 0 ? tCmp : compareAscii(a.id, b.id);
  });
  outTombstones.sort((a, b) => compareAscii(a.id, b.id));
  return { items: outItems, tombstones: outTombstones };
}

function mergeItemCollections<
  T extends { id: string; createdAt: string; updatedAt: string },
>(opts: {
  oursItems: readonly T[];
  oursTombstones: readonly InkNotebookStrokeTombstone[];
  theirsItems: readonly T[];
  theirsTombstones: readonly InkNotebookStrokeTombstone[];
  baseTombstones: readonly InkNotebookStrokeTombstone[];
  serializeItem: (item: T) => string;
  nowMs?: number;
}): { items: T[]; tombstones: InkNotebookStrokeTombstone[] } {
  const baseTombstoneById = new Map<string, InkNotebookStrokeTombstone>();
  for (const t of opts.baseTombstones) {
    baseTombstoneById.set(t.id, t);
  }

  const collect = (
    items: readonly T[],
    tombstones: readonly InkNotebookStrokeTombstone[],
  ): Map<string, ItemOrTombstone<T>> => {
    const map = new Map<string, ItemOrTombstone<T>>();
    for (const item of items) {
      map.set(item.id, {
        kind: 'item',
        item,
        ts: item.updatedAt,
        createdAt: item.createdAt,
        id: item.id,
      });
    }
    for (const t of tombstones) {
      const entry: ItemOrTombstone<T> = {
        kind: 'tombstone',
        tombstone: t,
        ts: t.deletedAt,
        id: t.id,
      };
      const prev = map.get(t.id);
      map.set(t.id, prev ? pickNewerItemState(prev, entry, opts.serializeItem) : entry);
    }
    return map;
  };

  const oursMap = collect(opts.oursItems, opts.oursTombstones);
  const theirsMap = collect(opts.theirsItems, opts.theirsTombstones);
  const allIds = new Set<string>([...oursMap.keys(), ...theirsMap.keys()]);

  const mergedItems: T[] = [];
  let mergedTombstones: InkNotebookStrokeTombstone[] = [];

  for (const id of allIds) {
    const o = oursMap.get(id);
    const t = theirsMap.get(id);
    if (o && t) {
      const winner = pickNewerItemState(o, t, opts.serializeItem);
      if (winner.kind === 'item') mergedItems.push(winner.item);
      else mergedTombstones.push(winner.tombstone);
    } else if (o) {
      if (o.kind === 'tombstone') {
        const b = baseTombstoneById.get(id);
        if (b && b.deletedAt === o.tombstone.deletedAt) continue;
        mergedTombstones.push(o.tombstone);
      } else {
        mergedItems.push(o.item);
      }
    } else if (t) {
      if (t.kind === 'tombstone') {
        const b = baseTombstoneById.get(id);
        if (b && b.deletedAt === t.tombstone.deletedAt) continue;
        mergedTombstones.push(t.tombstone);
      } else {
        mergedItems.push(t.item);
      }
    }
  }

  if (opts.nowMs !== undefined) {
    mergedTombstones = compactExpiredInkPageTombstones(mergedTombstones, opts.nowMs);
  }
  return { items: mergedItems, tombstones: mergedTombstones };
}

/**
 * Produces a deterministic canonical page object:
 * - Resolves duplicate stroke/sticker/textBox/tombstone IDs by newer timestamp
 * - Sorts items by `(createdAt, id)` ascending and tombstones by `id` ascending
 * - Omits empty optional arrays for byte-identical PA-296 compatibility
 */
export function canonicalizeInkNotebookPage(page: InkNotebookPageData): InkNotebookPageData {
  const strokeResult = canonicalizeItemCollection(
    page.strokes,
    page.tombstones ?? [],
    canonicalizeInkNotebookStroke,
    serializeInkNotebookStroke,
  );
  const stickerResult = canonicalizeItemCollection(
    page.stickers ?? [],
    page.stickerTombstones ?? [],
    canonicalizeInkNotebookSticker,
    (s) => JSON.stringify(canonicalizeInkNotebookSticker(s)),
  );
  const textBoxResult = canonicalizeItemCollection(
    page.textBoxes ?? [],
    page.textBoxTombstones ?? [],
    canonicalizeInkNotebookTextBox,
    (tb) => JSON.stringify(canonicalizeInkNotebookTextBox(tb)),
  );

  return {
    version: INK_PAGE_SCHEMA_VERSION,
    page: page.page,
    ...(page.pageKey !== undefined ? { pageKey: page.pageKey } : {}),
    widthPt: roundTo(page.widthPt, 2),
    heightPt: roundTo(page.heightPt, 2),
    strokes: strokeResult.items,
    ...(strokeResult.tombstones.length > 0 ? { tombstones: strokeResult.tombstones } : {}),
    ...(stickerResult.items.length > 0 ? { stickers: stickerResult.items } : {}),
    ...(stickerResult.tombstones.length > 0 ? { stickerTombstones: stickerResult.tombstones } : {}),
    ...(textBoxResult.items.length > 0 ? { textBoxes: textBoxResult.items } : {}),
    ...(textBoxResult.tombstones.length > 0 ? { textBoxTombstones: textBoxResult.tombstones } : {}),
    updatedAt: page.updatedAt,
  };
}

function appendJsonLineArray(lines: string[], key: string, arr: readonly unknown[]): void {
  if (arr.length === 0) {
    lines.push(`  ${JSON.stringify(key)}: [],`);
    return;
  }
  lines.push(`  ${JSON.stringify(key)}: [`);
  for (let i = 0; i < arr.length; i++) {
    const comma = i + 1 < arr.length ? ',' : '';
    lines.push(`    ${JSON.stringify(arr[i])}${comma}`);
  }
  lines.push('  ],');
}

/**
 * Canonical serialization for `<notebook>.ink/page-NNNN.json`:
 * one compact JSON line per stroke, sticker, textBox, and tombstone with trailing newline.
 */
export function serializeInkNotebookPage(page: InkNotebookPageData): string {
  const canon = canonicalizeInkNotebookPage(page);
  const lines: string[] = [
    '{',
    `  "version": ${canon.version},`,
    `  "page": ${canon.page},`,
    ...(canon.pageKey !== undefined ? [`  "pageKey": ${JSON.stringify(canon.pageKey)},`] : []),
    `  "widthPt": ${canon.widthPt},`,
    `  "heightPt": ${canon.heightPt},`,
  ];

  appendJsonLineArray(lines, 'strokes', canon.strokes);
  if (canon.tombstones && canon.tombstones.length > 0) {
    appendJsonLineArray(lines, 'tombstones', canon.tombstones);
  }
  if (canon.stickers && canon.stickers.length > 0) {
    appendJsonLineArray(lines, 'stickers', canon.stickers);
  }
  if (canon.stickerTombstones && canon.stickerTombstones.length > 0) {
    appendJsonLineArray(lines, 'stickerTombstones', canon.stickerTombstones);
  }
  if (canon.textBoxes && canon.textBoxes.length > 0) {
    appendJsonLineArray(lines, 'textBoxes', canon.textBoxes);
  }
  if (canon.textBoxTombstones && canon.textBoxTombstones.length > 0) {
    appendJsonLineArray(lines, 'textBoxTombstones', canon.textBoxTombstones);
  }

  lines.push(`  "updatedAt": ${JSON.stringify(canon.updatedAt)}`, '}');
  return `${lines.join('\n')}\n`;
}

export function measureInkNotebookPageBytes(page: InkNotebookPageData): number {
  return UTF8_ENCODER.encode(serializeInkNotebookPage(page)).byteLength;
}

export function validateInkNotebookPageData(
  raw: unknown,
):
  | { ok: true; value: InkNotebookPageData; serialized: string }
  | { ok: false; code: 'bad_request' | 'too_large' | 'newer_version'; message: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rawVer = (raw as { version?: unknown }).version;
    if (typeof rawVer === 'number' && rawVer > INK_PAGE_SCHEMA_VERSION) {
      return {
        ok: false,
        code: 'newer_version',
        message: `Ink page schema version ${rawVer} is newer than supported version ${INK_PAGE_SCHEMA_VERSION}.`,
      };
    }
  }
  const parsed = InkNotebookPageData.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      code: 'bad_request',
      message: `Invalid ink page schema (${loc}${issue?.message ?? 'validation failed'}).`,
    };
  }

  const canonical = canonicalizeInkNotebookPage(parsed.data);
  if (canonical.strokes.length > MAX_INK_PAGE_STROKES) {
    return {
      ok: false,
      code: 'too_large',
      message: `Ink page exceeds maximum stroke count (${MAX_INK_PAGE_STROKES}).`,
    };
  }
  if ((canonical.tombstones?.length ?? 0) > MAX_INK_PAGE_TOMBSTONES) {
    return {
      ok: false,
      code: 'too_large',
      message: `Ink page exceeds maximum tombstone count (${MAX_INK_PAGE_TOMBSTONES}).`,
    };
  }
  if ((canonical.stickers?.length ?? 0) > MAX_INK_PAGE_STICKERS) {
    return {
      ok: false,
      code: 'too_large',
      message: `Ink page exceeds maximum sticker count (${MAX_INK_PAGE_STICKERS}).`,
    };
  }
  if ((canonical.textBoxes?.length ?? 0) > MAX_INK_PAGE_TEXT_BOXES) {
    return {
      ok: false,
      code: 'too_large',
      message: `Ink page exceeds maximum text box count (${MAX_INK_PAGE_TEXT_BOXES}).`,
    };
  }
  const serialized = serializeInkNotebookPage(canonical);
  if (UTF8_ENCODER.encode(serialized).byteLength > MAX_INK_PAGE_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      message: `Ink page exceeds maximum size (${MAX_INK_PAGE_BYTES} bytes).`,
    };
  }
  return { ok: true, value: canonical, serialized };
}

export function parseInkNotebookPageJson(
  rawText: string,
): { ok: true; page: InkNotebookPageData } | { ok: false; error: string } {
  if (UTF8_ENCODER.encode(rawText).byteLength > MAX_INK_PAGE_BYTES * 2) {
    return { ok: false, error: `Ink page JSON exceeds size limit (${MAX_INK_PAGE_BYTES} bytes).` };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid ink page JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return { ok: false, error: 'Ink page root must be a JSON object.' };
  }
  const validated = validateInkNotebookPageData(parsedJson);
  if (!validated.ok) {
    return { ok: false, error: validated.message };
  }
  return { ok: true, page: validated.value };
}

// ---------------------------------------------------------------------------
// Deterministic 3-way merge for `<notebook>.ink/page-NNNN.json` (git sync)

export type InkNotebookPageMergeResult =
  | { ok: true; serialized: string; page: InkNotebookPageData }
  | { ok: false; reason: string };

/**
 * PA-296 / PA-297: Deterministic 3-way merge of an ink notebook page (`page-NNNN.json`),
 * extending PA-281's sidecar auto-merge rules uniformly across strokes, stickers,
 * and text boxes.
 */
export function mergeInkNotebookPages(opts: {
  oursRaw: string | null;
  theirsRaw: string | null;
  baseRaw: string | null;
  nowMs?: number;
}): InkNotebookPageMergeResult {
  const { oursRaw, theirsRaw, baseRaw, nowMs } = opts;
  if (oursRaw === null || theirsRaw === null) {
    return { ok: false, reason: 'delete_modify_conflict' };
  }

  const oursParsed = parseInkNotebookPageJson(oursRaw);
  if (!oursParsed.ok) return { ok: false, reason: `ours: ${oursParsed.error}` };

  const theirsParsed = parseInkNotebookPageJson(theirsRaw);
  if (!theirsParsed.ok) return { ok: false, reason: `theirs: ${theirsParsed.error}` };

  const oursKey = oursParsed.page.pageKey;
  const theirsKey = theirsParsed.page.pageKey;
  if (oursKey !== theirsKey) {
    return {
      ok: false,
      reason: `mismatched_page_key (${oursKey ?? String(oursParsed.page.page)} vs ${theirsKey ?? String(theirsParsed.page.page)})`,
    };
  }
  if (!oursKey && oursParsed.page.page !== theirsParsed.page.page) {
    return {
      ok: false,
      reason: `mismatched_page_number (${oursParsed.page.page} vs ${theirsParsed.page.page})`,
    };
  }

  let basePage: InkNotebookPageData | null = null;
  if (baseRaw !== null) {
    const baseParsed = parseInkNotebookPageJson(baseRaw);
    if (!baseParsed.ok) return { ok: false, reason: `base: ${baseParsed.error}` };
    if (oursKey ? baseParsed.page.pageKey !== oursKey : baseParsed.page.page !== oursParsed.page.page) {
      return { ok: false, reason: 'mismatched_base_page_number' };
    }
    basePage = baseParsed.page;
  }

  const strokesMerged = mergeItemCollections({
    oursItems: oursParsed.page.strokes,
    oursTombstones: oursParsed.page.tombstones ?? [],
    theirsItems: theirsParsed.page.strokes,
    theirsTombstones: theirsParsed.page.tombstones ?? [],
    baseTombstones: basePage?.tombstones ?? [],
    serializeItem: serializeInkNotebookStroke,
    nowMs,
  });

  const stickersMerged = mergeItemCollections({
    oursItems: oursParsed.page.stickers ?? [],
    oursTombstones: oursParsed.page.stickerTombstones ?? [],
    theirsItems: theirsParsed.page.stickers ?? [],
    theirsTombstones: theirsParsed.page.stickerTombstones ?? [],
    baseTombstones: basePage?.stickerTombstones ?? [],
    serializeItem: (s) => JSON.stringify(canonicalizeInkNotebookSticker(s)),
    nowMs,
  });

  const textBoxesMerged = mergeItemCollections({
    oursItems: oursParsed.page.textBoxes ?? [],
    oursTombstones: oursParsed.page.textBoxTombstones ?? [],
    theirsItems: theirsParsed.page.textBoxes ?? [],
    theirsTombstones: theirsParsed.page.textBoxTombstones ?? [],
    baseTombstones: basePage?.textBoxTombstones ?? [],
    serializeItem: (tb) => JSON.stringify(canonicalizeInkNotebookTextBox(tb)),
    nowMs,
  });

  if (strokesMerged.items.length > MAX_INK_PAGE_STROKES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_STROKES} strokes (${strokesMerged.items.length}).`,
    };
  }
  if (strokesMerged.tombstones.length > MAX_INK_PAGE_TOMBSTONES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_TOMBSTONES} tombstones (${strokesMerged.tombstones.length}).`,
    };
  }
  if (stickersMerged.items.length > MAX_INK_PAGE_STICKERS) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_STICKERS} stickers (${stickersMerged.items.length}).`,
    };
  }
  if (textBoxesMerged.items.length > MAX_INK_PAGE_TEXT_BOXES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_TEXT_BOXES} text boxes (${textBoxesMerged.items.length}).`,
    };
  }

  const newerPage =
    compareIsoTimestamps(oursParsed.page.updatedAt, theirsParsed.page.updatedAt) >= 0
      ? oursParsed.page
      : theirsParsed.page;

  const candidate: InkNotebookPageData = canonicalizeInkNotebookPage({
    version: INK_PAGE_SCHEMA_VERSION,
    page: oursParsed.page.page,
    ...(oursKey !== undefined ? { pageKey: oursKey } : {}),
    widthPt: newerPage.widthPt,
    heightPt: newerPage.heightPt,
    strokes: strokesMerged.items,
    ...(strokesMerged.tombstones.length > 0 ? { tombstones: strokesMerged.tombstones } : {}),
    ...(stickersMerged.items.length > 0 ? { stickers: stickersMerged.items } : {}),
    ...(stickersMerged.tombstones.length > 0 ? { stickerTombstones: stickersMerged.tombstones } : {}),
    ...(textBoxesMerged.items.length > 0 ? { textBoxes: textBoxesMerged.items } : {}),
    ...(textBoxesMerged.tombstones.length > 0 ? { textBoxTombstones: textBoxesMerged.tombstones } : {}),
    updatedAt: newerPage.updatedAt,
  });

  const serialized = serializeInkNotebookPage(candidate);
  if (UTF8_ENCODER.encode(serialized).byteLength > MAX_INK_PAGE_BYTES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_BYTES} bytes.`,
    };
  }

  return { ok: true, serialized, page: candidate };
}

// ---------------------------------------------------------------------------
// PA-300: Deterministic, lossless 3-way merge for `.ink.md` manifest conflicts
// (field-wise frontmatter merge + safe managed index block merge/rebuild)

export type InkNotebookManifestMergeResult =
  | {
      ok: true;
      serialized: string;
      metadata: InkNotebookMetadata;
      needsIndexRebuild: boolean;
    }
  | { ok: false; reason: string };

const KNOWN_MANAGED_FM_KEYS = new Set([
  INK_NOTEBOOK_FRONTMATTER_KEY,
  `${INK_NOTEBOOK_FRONTMATTER_KEY}-min`,
  'background',
  'datesConfirmed',
  'pageDates',
  'regionOverrides',
  'flaggedPages',
]);

const KNOWN_BG_KEYS_BY_KIND: Readonly<Record<InkNotebookBackground['kind'], ReadonlySet<string>>> = {
  pdf: new Set(['kind', 'file', 'pageCount', 'defaultSize', 'pageSizes', 'hiddenPages']),
  planner: new Set(['kind', 'template', 'startYear', 'weekStart', 'defaultSize']),
  paper: new Set(['kind', 'defaultTemplate', 'defaultSize', 'pageCount', 'pages']),
};

function canonicalizeForEquality(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeForEquality(item));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort(compareAscii)) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) {
      out[k] = canonicalizeForEquality(v);
    }
  }
  return out;
}

function deepEqualCanonical(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(canonicalizeForEquality(a)) === JSON.stringify(canonicalizeForEquality(b));
}

function mergeThreeWayScalar<T>(
  base: T,
  ours: T,
  theirs: T,
  conflictReason: string,
): { ok: true; value: T; changed: boolean } | { ok: false; reason: string } {
  const oChanged = !deepEqualCanonical(ours, base);
  const tChanged = !deepEqualCanonical(theirs, base);
  if (oChanged && tChanged) {
    if (deepEqualCanonical(ours, theirs)) return { ok: true, value: ours, changed: true };
    return { ok: false, reason: conflictReason };
  }
  if (tChanged) return { ok: true, value: theirs, changed: true };
  if (oChanged) return { ok: true, value: ours, changed: true };
  return { ok: true, value: base, changed: false };
}

function mergeThreeWayRecord<T>(
  base: Readonly<Record<string, T>> | undefined,
  ours: Readonly<Record<string, T>> | undefined,
  theirs: Readonly<Record<string, T>> | undefined,
  conflictReason: string,
): { ok: true; value: Record<string, T> | undefined; changed: boolean } | { ok: false; reason: string } {
  const allKeys = new Set<string>([
    ...Object.keys(base ?? {}),
    ...Object.keys(ours ?? {}),
    ...Object.keys(theirs ?? {}),
  ]);
  const sortedKeys = [...allKeys].sort(compareAscii);
  const out: Record<string, T> = {};
  let changed = false;

  for (const k of sortedKeys) {
    const res = mergeThreeWayScalar(base?.[k], ours?.[k], theirs?.[k], conflictReason);
    if (!res.ok) return res;
    if (res.changed) changed = true;
    if (res.value !== undefined) {
      out[k] = res.value;
    }
  }

  return {
    ok: true,
    value: Object.keys(out).length > 0 ? out : undefined,
    changed,
  };
}

interface InspectedFrontmatter {
  hasBom: boolean;
  eol: '\n' | '\r\n';
  metadata: InkNotebookMetadata;
  hasExplicitFormatVersion: boolean;
  hasExplicitMinReaderVersion: boolean;
  topComments: string[];
  extraBlocks: Map<string, string>;
  extraKeyOrder: string[];
  body: string;
}

function inspectManifestFrontmatter(
  raw: string,
): { ok: true; info: InspectedFrontmatter } | { ok: false; reason: string } {
  const hasBom = raw.startsWith('\uFEFF');
  const normalized = hasBom ? raw.slice(1) : raw;
  const eol: '\n' | '\r\n' = normalized.includes('\r\n') ? '\r\n' : '\n';
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized);
  if (!fmMatch) {
    return { ok: false, reason: 'invalid_manifest_frontmatter' };
  }

  const parsed = parseInkNotebookFrontmatter(raw);
  if (!parsed.ok) {
    return { ok: false, reason: 'invalid_manifest_frontmatter' };
  }

  if (
    readerTier(
      INK_NOTEBOOK_SUPPORTED_VERSION,
      parsed.metadata.formatVersion,
      parsed.metadata.minReaderVersion,
    ) === 'refuse'
  ) {
    return { ok: false, reason: 'unsupported_format_version' };
  }

  const innerLines = fmMatch[1]!.split(/\r?\n/);
  const blocksByKey = new Map<string, string[]>();
  const topComments: string[] = [];
  const extraKeyOrder: string[] = [];
  let currentKey: string | null = null;

  for (const line of innerLines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      if (!trimmed) {
        if (currentKey !== null) {
          blocksByKey.get(currentKey)!.push(line);
        }
        continue;
      }
      if (trimmed.startsWith('#')) {
        if (currentKey !== null && !KNOWN_MANAGED_FM_KEYS.has(currentKey)) {
          blocksByKey.get(currentKey)!.push(line);
        } else {
          topComments.push(line.trimEnd());
        }
        continue;
      }
      const colon = trimmed.indexOf(':');
      if (colon <= 0) {
        return { ok: false, reason: 'unparseable_frontmatter_line' };
      }
      const key = trimmed.slice(0, colon).trim();
      if (!key || blocksByKey.has(key)) {
        return { ok: false, reason: 'duplicate_frontmatter_key' };
      }
      blocksByKey.set(key, [line.trimEnd()]);
      if (!KNOWN_MANAGED_FM_KEYS.has(key)) {
        extraKeyOrder.push(key);
      }
      currentKey = key;
    } else {
      if (currentKey === null) {
        return { ok: false, reason: 'unparseable_frontmatter_line' };
      }
      blocksByKey.get(currentKey)!.push(line.trimEnd());
    }
  }

  // Strictly validate known blocks so malformed or unrecognised nested fields
  // are never silently discarded during an auto-merge.
  const dcBlock = blocksByKey.get('datesConfirmed');
  if (dcBlock) {
    const nonEmpty = dcBlock.filter((l) => l.trim() && !l.trim().startsWith('#'));
    const firstVal = nonEmpty[0]?.slice(nonEmpty[0].indexOf(':') + 1).trim();
    if (nonEmpty.length !== 1 || (firstVal !== 'true' && firstVal !== 'false')) {
      return { ok: false, reason: 'unparseable_dates_confirmed' };
    }
  }

  const bgBlock = blocksByKey.get('background');
  if (!bgBlock) {
    return { ok: false, reason: 'invalid_manifest_frontmatter' };
  }
  const allowedBgKeys = KNOWN_BG_KEYS_BY_KIND[parsed.metadata.background.kind];
  let bgChildIndent: number | null = null;
  let subSection: 'none' | 'pageSizes' | 'pages' = 'none';
  let subSectionIndent = 0;
  let paperPagesItemCount = 0;
  let pageSizesCount = 0;
  const seenBgKeys = new Set<string>();
  const seenPageSizeKeys = new Set<string>();

  for (let i = 1; i < bgBlock.length; i++) {
    const rawLine = bgBlock[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (subSection !== 'none' && indent <= subSectionIndent) {
      subSection = 'none';
    }
    if (subSection === 'pages') {
      if (!trimmed.startsWith('-')) {
        return { ok: false, reason: 'unparseable_paper_page_entry' };
      }
      paperPagesItemCount += 1;
      continue;
    }
    if (subSection === 'pageSizes') {
      const colon = trimmed.indexOf(':');
      if (colon <= 0) return { ok: false, reason: 'unparseable_page_sizes_entry' };
      const psKey = parseYamlStringScalar(trimmed.slice(0, colon).trim());
      if (
        seenPageSizeKeys.has(psKey) ||
        parsed.metadata.background.kind !== 'pdf' ||
        !parsed.metadata.background.pageSizes?.[psKey]
      ) {
        return { ok: false, reason: 'unparseable_page_sizes_entry' };
      }
      seenPageSizeKeys.add(psKey);
      pageSizesCount += 1;
      continue;
    }

    if (bgChildIndent === null) bgChildIndent = indent;
    if (indent !== bgChildIndent) {
      return { ok: false, reason: 'unknown_background_field' };
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) return { ok: false, reason: 'unknown_background_field' };
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1).trim();
    if (!allowedBgKeys.has(key) || seenBgKeys.has(key)) {
      return { ok: false, reason: 'unknown_background_field' };
    }
    seenBgKeys.add(key);

    if (key === 'pages') {
      if (val.startsWith('[')) {
        const inlineList = parseInlineYamlValue(val);
        if (
          !Array.isArray(inlineList) ||
          parsed.metadata.background.kind !== 'paper' ||
          inlineList.length !== parsed.metadata.background.pages.length
        ) {
          return { ok: false, reason: 'unparseable_paper_page_entry' };
        }
        paperPagesItemCount = inlineList.length;
      } else {
        subSection = 'pages';
        subSectionIndent = indent;
      }
    } else if (key === 'pageSizes') {
      if (val) return { ok: false, reason: 'unparseable_page_sizes_entry' };
      subSection = 'pageSizes';
      subSectionIndent = indent;
    }
  }

  if (
    parsed.metadata.background.kind === 'paper' &&
    paperPagesItemCount !== parsed.metadata.background.pages.length
  ) {
    return { ok: false, reason: 'unparseable_paper_page_entry' };
  }
  if (
    parsed.metadata.background.kind === 'pdf' &&
    pageSizesCount !== Object.keys(parsed.metadata.background.pageSizes ?? {}).length
  ) {
    return { ok: false, reason: 'unparseable_page_sizes_entry' };
  }

  // Strictly verify every `pageDates` entry was parsed cleanly (no silent drop).
  const pdBlock = blocksByKey.get('pageDates');
  if (pdBlock) {
    const firstVal = pdBlock[0]?.slice(pdBlock[0].indexOf(':') + 1).trim();
    if (firstVal) return { ok: false, reason: 'unparseable_page_dates_entry' };
    let childIndent: number | null = null;
    const seenPdKeys = new Set<string>();
    for (let i = 1; i < pdBlock.length; i++) {
      const rawLine = pdBlock[i]!;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (childIndent === null) childIndent = indent;
      if (indent < childIndent) return { ok: false, reason: 'unparseable_page_dates_entry' };
      if (indent > childIndent) continue; // Multi-line pageDateItem fields
      const colon = trimmed.indexOf(':');
      if (colon <= 0) return { ok: false, reason: 'unparseable_page_dates_entry' };
      const k = parseYamlStringScalar(trimmed.slice(0, colon).trim());
      if (seenPdKeys.has(k) || !parsed.metadata.pageDates?.[k]) {
        return { ok: false, reason: 'unparseable_page_dates_entry' };
      }
      seenPdKeys.add(k);
    }
  }

  // Strictly verify every `regionOverrides` entry was parsed cleanly.
  const roBlock = blocksByKey.get('regionOverrides');
  if (roBlock) {
    const firstVal = roBlock[0]?.slice(roBlock[0].indexOf(':') + 1).trim();
    if (firstVal) return { ok: false, reason: 'unparseable_region_overrides_entry' };
    let childIndent: number | null = null;
    const seenRoKeys = new Set<string>();
    for (let i = 1; i < roBlock.length; i++) {
      const rawLine = roBlock[i]!;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (childIndent === null) childIndent = indent;
      if (indent !== childIndent) return { ok: false, reason: 'unparseable_region_overrides_entry' };
      const colon = trimmed.indexOf(':');
      if (colon <= 0) return { ok: false, reason: 'unparseable_region_overrides_entry' };
      const k = parseYamlStringScalar(trimmed.slice(0, colon).trim());
      if (seenRoKeys.has(k) || !parsed.metadata.regionOverrides?.[k]) {
        return { ok: false, reason: 'unparseable_region_overrides_entry' };
      }
      seenRoKeys.add(k);
    }
  }

  const extraBlocks = new Map<string, string>();
  for (const key of extraKeyOrder) {
    const lines = blocksByKey.get(key)!;
    while (lines.length > 1 && lines[lines.length - 1]!.trim() === '') {
      lines.pop();
    }
    extraBlocks.set(key, lines.join('\n'));
  }

  return {
    ok: true,
    info: {
      hasBom,
      eol,
      metadata: parsed.metadata,
      hasExplicitFormatVersion: blocksByKey.has(INK_NOTEBOOK_FRONTMATTER_KEY),
      hasExplicitMinReaderVersion: blocksByKey.has(`${INK_NOTEBOOK_FRONTMATTER_KEY}-min`),
      topComments,
      extraBlocks,
      extraKeyOrder,
      body: normalized.slice(fmMatch[0].length),
    },
  };
}

interface SplitInkBody {
  beforeIndex: string;
  indexBlock: string | null;
  afterIndex: string;
  malformed: boolean;
}

function splitInkBody(bodyRaw: string): SplitInkBody {
  const norm = bodyRaw.replace(/\r\n/g, '\n');
  const firstStart = norm.indexOf(INK_PAGES_SECTION_START);
  const firstEnd = norm.indexOf(INK_PAGES_SECTION_END);

  if (firstStart < 0 && firstEnd < 0) {
    return {
      beforeIndex: norm.replace(/[ \t\n]+$/, ''),
      indexBlock: null,
      afterIndex: '',
      malformed: false,
    };
  }
  if (
    firstStart < 0 ||
    firstEnd < 0 ||
    firstEnd < firstStart ||
    norm.indexOf(INK_PAGES_SECTION_START, firstStart + INK_PAGES_SECTION_START.length) >= 0 ||
    norm.indexOf(INK_PAGES_SECTION_END, firstEnd + INK_PAGES_SECTION_END.length) >= 0
  ) {
    return { beforeIndex: '', indexBlock: null, afterIndex: '', malformed: true };
  }

  const beforeIndex = norm.slice(0, firstStart).replace(/[ \t\n]+$/, '');
  const indexBlock = norm.slice(firstStart, firstEnd + INK_PAGES_SECTION_END.length);
  const afterIndex = norm.slice(firstEnd + INK_PAGES_SECTION_END.length).replace(/^[ \t\n]+/, '').replace(/[ \t\n]+$/, '');
  return { beforeIndex, indexBlock, afterIndex, malformed: false };
}

/**
 * Returns `true` when an auto-generated `<!-- pa-ink-pages:start/end -->` block
 * contains recognized handwriting entries (`<!-- pa-ink:... -->` or plain
 * recognized text paragraphs) that cannot be reconstructed purely from `.ink/*.json`
 * page files during git sync (because recognition caches live locally in `dataDir`).
 */
export function indexBlockHasRecognizedText(block: string | null): boolean {
  if (!block) return false;
  const lines = block.replace(/\r\n/g, '\n').split('\n');
  let prevWasBullet = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      prevWasBullet = false;
      continue;
    }
    if (trimmed === INK_PAGES_SECTION_START || trimmed === INK_PAGES_SECTION_END) {
      prevWasBullet = false;
      continue;
    }
    if (/<!--\s*pa-ink:/.test(rawLine)) {
      return true;
    }
    if (/^##\s+/.test(trimmed)) {
      prevWasBullet = false;
      continue;
    }
    if (rawLine.startsWith('- ')) {
      prevWasBullet = true;
      continue;
    }
    if (rawLine.startsWith('  ') && prevWasBullet) {
      // Multi-line text box continuation emitted by `syncInkNotebookDateSectionsInMarkdown`.
      continue;
    }
    // Plain paragraph or unrecognized content (e.g. `recognizedText` fallback).
    return true;
  }
  return false;
}

function posixBasenameWithoutExt(assetPath: string): string {
  const clean = assetPath.replace(/\\/g, '/');
  const slash = clean.lastIndexOf('/');
  const base = slash >= 0 ? clean.slice(slash + 1) : clean;
  return base.replace(/\.[^.]+$/, '');
}

/**
 * Shared pure summary builder turning one parsed `.ink/*.json` page + notebook
 * metadata into an `InkNotebookPageMarkdownSummary` for the `.ink.md` index
 * block. Returns `null` for orphaned paper page files not present in `background.pages`.
 */
export function buildInkNotebookPageMarkdownSummary(opts: {
  page: number;
  pageKey?: string;
  pageData: InkNotebookPageData;
  background: InkNotebookBackground;
  pageDates?: Readonly<Record<string, InkNotebookPageDate>>;
  recognizedGroups?: readonly InkRecognizedMarkdownLine[];
}): InkNotebookPageMarkdownSummary | null {
  const { pageData, background, pageDates = {}, recognizedGroups = [] } = opts;
  const stickerNames = (pageData.stickers ?? []).map(
    (s) => s.name || posixBasenameWithoutExt(s.assetPath),
  );
  const textBoxes = (pageData.textBoxes ?? []).map((tb) => tb.text);

  let resolvedPageNum = opts.page;
  let resolvedPageDate: InkNotebookPageDate | null = pageDates[String(opts.page)] ?? null;
  if (background.kind === 'planner' && opts.pageKey) {
    const parsedDate = parsePlannerDateKey(opts.pageKey, background.weekStart);
    if (parsedDate) {
      resolvedPageDate = {
        kind: parsedDate.kind,
        date: parsedDate.date,
        startDate: parsedDate.startDate,
        endDate: parsedDate.endDate,
        label: parsedDate.label,
        source: 'rule',
      };
    }
  } else if (background.kind === 'paper' && opts.pageKey) {
    const idx = background.pages.findIndex((p) => p.id === opts.pageKey);
    if (idx < 0) return null; // Orphaned file for deleted page
    resolvedPageNum = idx + 1;
    resolvedPageDate = pageDates[String(resolvedPageNum)] ?? null;
  }

  return {
    page: resolvedPageNum,
    ...(opts.pageKey ? { pageKey: opts.pageKey } : {}),
    pageDate: resolvedPageDate,
    strokeCount: pageData.strokes.length,
    stickerNames,
    textBoxes,
    ...(recognizedGroups.length > 0 ? { recognizedGroups } : {}),
  };
}

/**
 * PA-300: Deterministic, lossless 3-way merge for `.ink.md` manifests during git sync.
 *
 * Safety invariants (any violation returns `{ ok: false, reason }` so PA-190 pauses safely):
 * 1. Every frontmatter field is 3-way merged individually: `pa-ink-notebook` (`formatVersion`),
 *    `pa-ink-notebook-min` (`minReaderVersion`), `datesConfirmed`, `pageDates` (per page key),
 *    `regionOverrides` (per page key), `background`, top-level comments, and all unrecognised
 *    custom frontmatter keys (per key). Conflicting edits to the same field/key are declined.
 * 2. Non-paper backgrounds (`pdf` and `planner`) are declined unless `ours` and `theirs` have
 *    identical backgrounds (background-free diff or identical change).
 * 3. Paper backgrounds (`kind: 'paper'`) 3-way merge `defaultTemplate`, `defaultSize`, page
 *    deletions (declining delete-vs-modify), non-conflicting reorders (declining concurrent
 *    conflicting reorders), page additions (declining case-insensitive ID collisions), and
 *    per-page `template`/`size` (declining same-field conflicts).
 * 4. User-authored Markdown prose before and after `<!-- pa-ink-pages:start/end -->` is 3-way
 *    merged strictly; conflicting prose edits are declined.
 * 5. The auto-generated `<!-- pa-ink-pages:start/end -->` index block is never silently dropped:
 *    if both sides changed it differently (or frontmatter reordered paper pages / updated
 *    `pageDates` against an existing block), the merge is declined unless `allowRebuildManagedIndex`
 *    is set by the caller AND neither side's block contains unrebuildable recognized handwriting
 *    entries (`<!-- pa-ink:... -->` / plain recognized text).
 */
export function mergeInkNotebookManifests(opts: {
  oursRaw: string | null;
  theirsRaw: string | null;
  baseRaw: string | null;
  /** Set `true` ONLY when caller will rebuild `<!-- pa-ink-pages:start/end -->` from merged `.ink/*.json` files whenever `needsIndexRebuild` is returned. */
  allowRebuildManagedIndex?: boolean;
  /** Set `true` when companion `.ink/*.json` files were concurrently modified/merged so the caller must refresh the index block. */
  forceRebuildManagedIndex?: boolean;
}): InkNotebookManifestMergeResult {
  const { oursRaw, theirsRaw, baseRaw } = opts;
  if (oursRaw === null || theirsRaw === null || baseRaw === null) {
    return { ok: false, reason: 'missing_manifest_version' };
  }

  const baseInspected = inspectManifestFrontmatter(baseRaw);
  const oursInspected = inspectManifestFrontmatter(oursRaw);
  const theirsInspected = inspectManifestFrontmatter(theirsRaw);
  if (!baseInspected.ok) return baseInspected;
  if (!oursInspected.ok) return oursInspected;
  if (!theirsInspected.ok) return theirsInspected;

  const baseInfo = baseInspected.info;
  const oursInfo = oursInspected.info;
  const theirsInfo = theirsInspected.info;

  const baseMeta = baseInfo.metadata;
  const oursMeta = oursInfo.metadata;
  const theirsMeta = theirsInfo.metadata;

  // 1. 3-way merge format versions & reader compatibility
  const formatVerMerged = mergeThreeWayScalar(
    baseInfo.hasExplicitFormatVersion ? baseMeta.formatVersion : undefined,
    oursInfo.hasExplicitFormatVersion ? oursMeta.formatVersion : undefined,
    theirsInfo.hasExplicitFormatVersion ? theirsMeta.formatVersion : undefined,
    'format_version_conflict',
  );
  if (!formatVerMerged.ok) return formatVerMerged;

  const minReaderMerged = mergeThreeWayScalar(
    baseInfo.hasExplicitMinReaderVersion ? baseMeta.minReaderVersion : undefined,
    oursInfo.hasExplicitMinReaderVersion ? oursMeta.minReaderVersion : undefined,
    theirsInfo.hasExplicitMinReaderVersion ? theirsMeta.minReaderVersion : undefined,
    'min_reader_version_conflict',
  );
  if (!minReaderMerged.ok) return minReaderMerged;

  const mergedFormatVersion = formatVerMerged.value ?? INK_NOTEBOOK_SUPPORTED_VERSION;
  const mergedMinReaderVersion = minReaderMerged.value ?? '1.0';
  if (
    readerTier(INK_NOTEBOOK_SUPPORTED_VERSION, mergedFormatVersion, mergedMinReaderVersion) === 'refuse'
  ) {
    return { ok: false, reason: 'unsupported_format_version' };
  }

  // 2. 3-way merge `datesConfirmed`, `pageDates` (per key), `regionOverrides` (per page key)
  const datesConfirmedMerged = mergeThreeWayScalar(
    baseMeta.datesConfirmed,
    oursMeta.datesConfirmed,
    theirsMeta.datesConfirmed,
    'dates_confirmed_conflict',
  );
  if (!datesConfirmedMerged.ok) return datesConfirmedMerged;

  const pageDatesMerged = mergeThreeWayRecord(
    baseMeta.pageDates,
    oursMeta.pageDates,
    theirsMeta.pageDates,
    'page_dates_conflict',
  );
  if (!pageDatesMerged.ok) return pageDatesMerged;

  const regionOverridesMerged = mergeThreeWayRecord(
    baseMeta.regionOverrides,
    oursMeta.regionOverrides,
    theirsMeta.regionOverrides,
    'region_overrides_conflict',
  );
  if (!regionOverridesMerged.ok) return regionOverridesMerged;

  const baseFlagged = new Set(normalizeFlaggedNotebookPages(baseMeta.flaggedPages));
  const oursFlagged = new Set(normalizeFlaggedNotebookPages(oursMeta.flaggedPages));
  const theirsFlagged = new Set(normalizeFlaggedNotebookPages(theirsMeta.flaggedPages));
  const unionFlagged = new Set<string>([...baseFlagged, ...oursFlagged, ...theirsFlagged]);
  const mergedFlaggedRaw: string[] = [];
  for (const key of unionFlagged) {
    const inBase = baseFlagged.has(key);
    const inOurs = oursFlagged.has(key);
    const inTheirs = theirsFlagged.has(key);
    const keep = inOurs === inTheirs ? inOurs : inOurs === inBase ? inTheirs : inOurs;
    if (keep) mergedFlaggedRaw.push(key);
  }
  const mergedFlaggedPages = normalizeFlaggedNotebookPages(mergedFlaggedRaw);

  // 3. 3-way merge top-level comments and all unrecognised custom frontmatter keys
  const commentsMerged = mergeThreeWayScalar(
    baseInfo.topComments,
    oursInfo.topComments,
    theirsInfo.topComments,
    'frontmatter_comment_conflict',
  );
  if (!commentsMerged.ok) return commentsMerged;

  const allExtraKeysOrdered: string[] = [];
  const seenExtraKeys = new Set<string>();
  for (const k of baseInfo.extraKeyOrder) {
    if (!seenExtraKeys.has(k)) {
      seenExtraKeys.add(k);
      allExtraKeysOrdered.push(k);
    }
  }
  const newlyAddedExtraKeys: string[] = [];
  for (const k of [...oursInfo.extraKeyOrder, ...theirsInfo.extraKeyOrder]) {
    if (!seenExtraKeys.has(k)) {
      seenExtraKeys.add(k);
      newlyAddedExtraKeys.push(k);
    }
  }
  newlyAddedExtraKeys.sort(compareAscii);
  allExtraKeysOrdered.push(...newlyAddedExtraKeys);

  const mergedExtraBlocks: string[] = [];
  for (const k of allExtraKeysOrdered) {
    const res = mergeThreeWayScalar(
      baseInfo.extraBlocks.get(k),
      oursInfo.extraBlocks.get(k),
      theirsInfo.extraBlocks.get(k),
      'unknown_frontmatter_key_conflict',
    );
    if (!res.ok) return res;
    if (res.value !== undefined) {
      mergedExtraBlocks.push(res.value);
    }
  }

  // 4. 3-way merge `background`
  const baseBg = baseMeta.background;
  const oursBg = oursMeta.background;
  const theirsBg = theirsMeta.background;
  if (oursBg.kind !== theirsBg.kind || oursBg.kind !== baseBg.kind) {
    return { ok: false, reason: 'background_kind_changed' };
  }

  let mergedBg: InkNotebookBackground;
  let paperOrderOrPagesChanged = false;

  if (oursBg.kind === 'pdf' && theirsBg.kind === 'pdf' && baseBg.kind === 'pdf') {
    const stripHidden = (bg: InkNotebookPdfBackground) => ({
      kind: bg.kind,
      file: bg.file,
      pageCount: bg.pageCount,
      defaultSize: bg.defaultSize,
      ...(bg.pageSizes ? { pageSizes: bg.pageSizes } : {}),
    });
    if (!deepEqualCanonical(stripHidden(oursBg), stripHidden(theirsBg))) {
      return { ok: false, reason: 'non_paper_background_changed' };
    }
    const baseHidden = new Set(normalizeHiddenPdfPages(baseBg.hiddenPages, baseBg.pageCount));
    const oursHidden = new Set(normalizeHiddenPdfPages(oursBg.hiddenPages, oursBg.pageCount));
    const theirsHidden = new Set(normalizeHiddenPdfPages(theirsBg.hiddenPages, theirsBg.pageCount));
    const unionPages = new Set<number>([...baseHidden, ...oursHidden, ...theirsHidden]);
    const mergedHiddenList: number[] = [];
    for (const p of unionPages) {
      const inBase = baseHidden.has(p);
      const inOurs = oursHidden.has(p);
      const inTheirs = theirsHidden.has(p);
      const keep = inOurs === inTheirs ? inOurs : inOurs === inBase ? inTheirs : inOurs;
      if (keep) mergedHiddenList.push(p);
    }
    const normalizedMergedHidden = normalizeHiddenPdfPages(mergedHiddenList, oursBg.pageCount);
    if (normalizedMergedHidden.length >= oursBg.pageCount) {
      return { ok: false, reason: 'non_paper_background_changed' };
    }
    mergedBg = {
      ...stripHidden(oursBg),
      ...(normalizedMergedHidden.length > 0 ? { hiddenPages: normalizedMergedHidden } : {}),
    };
  } else if (oursBg.kind !== 'paper' || theirsBg.kind !== 'paper' || baseBg.kind !== 'paper') {
    // Non-paper backgrounds (`planner`): decline unless identical.
    if (!deepEqualCanonical(oursBg, theirsBg)) {
      return { ok: false, reason: 'non_paper_background_changed' };
    }
    mergedBg = oursBg;
  } else {
    const defTemplateMerged = mergeThreeWayScalar(
      baseBg.defaultTemplate,
      oursBg.defaultTemplate,
      theirsBg.defaultTemplate,
      'paper_default_template_conflict',
    );
    if (!defTemplateMerged.ok) return defTemplateMerged;

    const defSizeMerged = mergeThreeWayScalar(
      baseBg.defaultSize,
      oursBg.defaultSize,
      theirsBg.defaultSize,
      'paper_default_size_conflict',
    );
    if (!defSizeMerged.ok) return defSizeMerged;

    const mapUniquePages = (
      pages: readonly InkPaperPageEntry[],
    ): Map<string, InkPaperPageEntry> | null => {
      const m = new Map<string, InkPaperPageEntry>();
      const lowerSeen = new Set<string>();
      for (const p of pages) {
        const lk = p.id.toLowerCase();
        if (lowerSeen.has(lk)) return null;
        lowerSeen.add(lk);
        m.set(p.id, p);
      }
      return m;
    };

    const baseById = mapUniquePages(baseBg.pages);
    const oursById = mapUniquePages(oursBg.pages);
    const theirsById = mapUniquePages(theirsBg.pages);
    if (!baseById || !oursById || !theirsById) {
      return { ok: false, reason: 'duplicate_paper_page_id' };
    }

    // Check deletions and guard against delete-vs-modify conflicts
    const deletedIds = new Set<string>();
    let oursDeletedAny = false;
    let theirsDeletedAny = false;
    for (const [id, bEntry] of baseById) {
      const inOurs = oursById.has(id);
      const inTheirs = theirsById.has(id);
      if (!inOurs && !inTheirs) {
        deletedIds.add(id);
        oursDeletedAny = true;
        theirsDeletedAny = true;
      } else if (!inOurs && inTheirs) {
        if (!deepEqualCanonical(theirsById.get(id), bEntry)) {
          return { ok: false, reason: 'paper_page_delete_modify_conflict' };
        }
        deletedIds.add(id);
        oursDeletedAny = true;
      } else if (inOurs && !inTheirs) {
        if (!deepEqualCanonical(oursById.get(id), bEntry)) {
          return { ok: false, reason: 'paper_page_delete_modify_conflict' };
        }
        deletedIds.add(id);
        theirsDeletedAny = true;
      }
    }

    const baseSurviving = baseBg.pages.map((p) => p.id).filter((id) => !deletedIds.has(id));
    const oursSurviving = oursBg.pages.map((p) => p.id).filter((id) => baseById.has(id) && !deletedIds.has(id));
    const theirsSurviving = theirsBg.pages.map((p) => p.id).filter((id) => baseById.has(id) && !deletedIds.has(id));

    const oursReordered = JSON.stringify(oursSurviving) !== JSON.stringify(baseSurviving);
    const theirsReordered = JSON.stringify(theirsSurviving) !== JSON.stringify(baseSurviving);

    let orderedIds: string[];
    if (oursReordered && theirsReordered && JSON.stringify(oursSurviving) !== JSON.stringify(theirsSurviving)) {
      return { ok: false, reason: 'concurrent_conflicting_page_reorder' };
    } else if (theirsReordered && !oursReordered) {
      orderedIds = [...theirsSurviving];
    } else {
      orderedIds = [...oursSurviving];
    }

    const addedByOurs = oursBg.pages.map((p) => p.id).filter((id) => !baseById.has(id));
    const addedByTheirs = theirsBg.pages.map((p) => p.id).filter((id) => !baseById.has(id));

    // Reject case-insensitive collisions across surviving + added page IDs
    const lowerMap = new Map<string, string>();
    for (const id of [...orderedIds, ...addedByOurs, ...addedByTheirs]) {
      const lk = id.toLowerCase();
      const prev = lowerMap.get(lk);
      if (prev && prev !== id) {
        return { ok: false, reason: 'case_insensitive_page_id_collision' };
      }
      lowerMap.set(lk, id);
    }

    let finalIds: string[];
    if (!theirsReordered && addedByTheirs.length === 0 && !theirsDeletedAny) {
      finalIds = oursBg.pages.map((p) => p.id);
    } else if (!oursReordered && addedByOurs.length === 0 && !oursDeletedAny) {
      finalIds = theirsBg.pages.map((p) => p.id);
    } else {
      const addedUnique: string[] = [];
      const seen = new Set(orderedIds);
      for (const id of [...addedByOurs, ...addedByTheirs]) {
        if (!seen.has(id)) {
          seen.add(id);
          addedUnique.push(id);
        }
      }
      addedUnique.sort(compareAscii);
      finalIds = [...orderedIds, ...addedUnique];
    }

    if (finalIds.length === 0) {
      return { ok: false, reason: 'all_pages_deleted' };
    }

    const mergedPages: InkPaperPageEntry[] = [];
    for (const id of finalIds) {
      const b = baseById.get(id);
      const o = oursById.get(id);
      const t = theirsById.get(id);
      if (o && t) {
        if (!b) {
          // Both sides independently added the exact same page id -> must match identically
          if (!deepEqualCanonical(o, t)) {
            return { ok: false, reason: 'paper_page_entry_conflict' };
          }
          mergedPages.push(o);
        } else {
          const tplMerged = mergeThreeWayScalar(
            b.template,
            o.template,
            t.template,
            'paper_page_template_conflict',
          );
          if (!tplMerged.ok) return tplMerged;
          const szMerged = mergeThreeWayScalar(
            b.size,
            o.size,
            t.size,
            'paper_page_size_conflict',
          );
          if (!szMerged.ok) return szMerged;
          mergedPages.push({
            id,
            ...(tplMerged.value !== undefined ? { template: tplMerged.value } : {}),
            ...(szMerged.value !== undefined ? { size: szMerged.value } : {}),
          });
        }
      } else if (o) {
        mergedPages.push(o);
      } else if (t) {
        mergedPages.push(t);
      }
    }

    mergedBg = {
      kind: 'paper',
      defaultTemplate: defTemplateMerged.value,
      defaultSize: defSizeMerged.value,
      pageCount: mergedPages.length,
      pages: mergedPages,
    };

    const baseIds = baseBg.pages.map((p) => p.id);
    paperOrderOrPagesChanged = JSON.stringify(finalIds) !== JSON.stringify(baseIds);
  }

  // 5. 3-way merge Markdown body (user prose before/after + managed index block)
  const baseBody = splitInkBody(baseInfo.body);
  const oursBody = splitInkBody(oursInfo.body);
  const theirsBody = splitInkBody(theirsInfo.body);
  if (baseBody.malformed || oursBody.malformed || theirsBody.malformed) {
    return { ok: false, reason: 'malformed_index_markers' };
  }

  const beforeMerged = mergeThreeWayScalar(
    baseBody.beforeIndex,
    oursBody.beforeIndex,
    theirsBody.beforeIndex,
    'user_markdown_body_conflict',
  );
  if (!beforeMerged.ok) return beforeMerged;

  const afterMerged = mergeThreeWayScalar(
    baseBody.afterIndex,
    oursBody.afterIndex,
    theirsBody.afterIndex,
    'user_markdown_body_conflict',
  );
  if (!afterMerged.ok) return afterMerged;

  const oursIndexChanged = oursBody.indexBlock !== baseBody.indexBlock;
  const theirsIndexChanged = theirsBody.indexBlock !== baseBody.indexBlock;
  const indexConflicted =
    oursIndexChanged && theirsIndexChanged && oursBody.indexBlock !== theirsBody.indexBlock;

  const winningIndexBlock = indexConflicted
    ? oursBody.indexBlock
    : theirsIndexChanged && !oursIndexChanged
      ? theirsBody.indexBlock
      : oursBody.indexBlock;

  const hasAnyIndexOrCompanion =
    baseBody.indexBlock !== null ||
    oursBody.indexBlock !== null ||
    theirsBody.indexBlock !== null ||
    Boolean(opts.forceRebuildManagedIndex);

  // Detect whether frontmatter changes (paper page reorder/delete or pageDates edits)
  // invalidate an existing index block written without those changes.
  const oursChangedPageDates = !deepEqualCanonical(oursMeta.pageDates, baseMeta.pageDates);
  const theirsChangedPageDates = !deepEqualCanonical(theirsMeta.pageDates, baseMeta.pageDates);
  const oursChangedPaperOrder =
    oursBg.kind === 'paper' &&
    baseBg.kind === 'paper' &&
    JSON.stringify(oursBg.pages.map((p) => p.id)) !== JSON.stringify(baseBg.pages.map((p) => p.id));
  const theirsChangedPaperOrder =
    theirsBg.kind === 'paper' &&
    baseBg.kind === 'paper' &&
    JSON.stringify(theirsBg.pages.map((p) => p.id)) !== JSON.stringify(baseBg.pages.map((p) => p.id));

  const indexNeedsHeadingRefresh =
    hasAnyIndexOrCompanion &&
    ((oursChangedPageDates && theirsIndexChanged) ||
      (theirsChangedPageDates && oursIndexChanged) ||
      (oursChangedPageDates && theirsChangedPageDates) ||
      (oursChangedPaperOrder && theirsIndexChanged) ||
      (theirsChangedPaperOrder && oursIndexChanged) ||
      (paperOrderOrPagesChanged && (oursBody.indexBlock !== null || theirsBody.indexBlock !== null)) ||
      (pageDatesMerged.changed && (oursBody.indexBlock !== null || theirsBody.indexBlock !== null)));

  const needsIndexRebuild =
    indexConflicted || indexNeedsHeadingRefresh || Boolean(opts.forceRebuildManagedIndex);

  if (needsIndexRebuild) {
    if (
      indexBlockHasRecognizedText(oursBody.indexBlock) ||
      indexBlockHasRecognizedText(theirsBody.indexBlock)
    ) {
      return { ok: false, reason: 'managed_index_has_recognized_text' };
    }
    if (!opts.allowRebuildManagedIndex) {
      return {
        ok: false,
        reason: indexConflicted
          ? 'managed_index_block_conflict'
          : 'managed_index_requires_rebuild',
      };
    }
  }

  // 6. Reconstruct frontmatter deterministically from EVERY merged field
  const eol = oursInfo.eol;
  const fmLines: string[] = [];
  for (const comment of commentsMerged.value) {
    fmLines.push(comment);
  }
  if (formatVerMerged.value !== undefined || oursInfo.hasExplicitFormatVersion || theirsInfo.hasExplicitFormatVersion) {
    fmLines.push(`${INK_NOTEBOOK_FRONTMATTER_KEY}: ${JSON.stringify(mergedFormatVersion)}`);
  }
  if (minReaderMerged.value !== undefined || oursInfo.hasExplicitMinReaderVersion || theirsInfo.hasExplicitMinReaderVersion) {
    fmLines.push(`${INK_NOTEBOOK_FRONTMATTER_KEY}-min: ${JSON.stringify(mergedMinReaderVersion)}`);
  }
  fmLines.push(...serializeBackgroundYamlLines(mergedBg));

  if (datesConfirmedMerged.value !== undefined) {
    fmLines.push(`datesConfirmed: ${datesConfirmedMerged.value ? 'true' : 'false'}`);
  }
  if (pageDatesMerged.value && Object.keys(pageDatesMerged.value).length > 0) {
    fmLines.push('pageDates:');
    for (const k of Object.keys(pageDatesMerged.value).sort((a, b) => Number(a) - Number(b))) {
      fmLines.push(`  "${k}": ${JSON.stringify(pageDatesMerged.value[k])}`);
    }
  }
  if (regionOverridesMerged.value && Object.keys(regionOverridesMerged.value).length > 0) {
    fmLines.push('regionOverrides:');
    for (const k of Object.keys(regionOverridesMerged.value).sort(compareAscii)) {
      const list = regionOverridesMerged.value[k];
      if (list && list.length > 0) {
        fmLines.push(`  "${k}": ${JSON.stringify(list)}`);
      }
    }
  }
  if (mergedFlaggedPages.length > 0) {
    fmLines.push(`flaggedPages: ${JSON.stringify(mergedFlaggedPages)}`);
  }
  for (const extraBlock of mergedExtraBlocks) {
    fmLines.push(...extraBlock.split('\n'));
  }

  // Reconstruct body preserving user prose before/after and index block
  const beforeOut = beforeMerged.value.replace(/\n/g, eol);
  const afterOut = afterMerged.value.replace(/\n/g, eol);
  const idxOut = winningIndexBlock ? winningIndexBlock.replace(/\n/g, eol) : null;

  let bodyOut: string;
  if (idxOut) {
    const prefix = beforeOut ? `${beforeOut}${eol}${eol}` : '';
    bodyOut = afterOut
      ? `${prefix}${idxOut}${eol}${eol}${afterOut}${eol}`
      : `${prefix}${idxOut}${eol}`;
  } else if (afterOut) {
    bodyOut = beforeOut ? `${beforeOut}${eol}${eol}${afterOut}${eol}` : `${afterOut}${eol}`;
  } else {
    bodyOut = beforeOut ? `${beforeOut}${eol}` : '';
  }

  const serialized = `${oursInfo.hasBom ? '\uFEFF' : ''}---${eol}${fmLines.join(eol)}${eol}---${eol}${bodyOut}`;
  const mergedMetadata: InkNotebookMetadata = {
    formatVersion: mergedFormatVersion,
    minReaderVersion: mergedMinReaderVersion,
    background: mergedBg,
    ...(datesConfirmedMerged.value !== undefined ? { datesConfirmed: datesConfirmedMerged.value } : {}),
    ...(pageDatesMerged.value ? { pageDates: pageDatesMerged.value } : {}),
    ...(regionOverridesMerged.value ? { regionOverrides: regionOverridesMerged.value } : {}),
    ...(mergedFlaggedPages.length > 0 ? { flaggedPages: mergedFlaggedPages } : {}),
  };

  return {
    ok: true,
    serialized,
    metadata: mergedMetadata,
    needsIndexRebuild,
  };
}

// ---------------------------------------------------------------------------
// PA-297: Free-space sticker & text box placement geometry

export type StickerPlacementAnchor = 'auto' | 'corner' | 'beside-number';
export type StickerPlacementSize = 'auto' | 'small' | 'medium';

export function rectOverlapArea(a: InkNotebookRectPt, b: InkNotebookRectPt): number {
  const ox = Math.max(0, Math.min(a.xPt + a.widthPt, b.xPt + b.widthPt) - Math.max(a.xPt, b.xPt));
  const oy = Math.max(0, Math.min(a.yPt + a.heightPt, b.yPt + b.heightPt) - Math.max(a.yPt, b.yPt));
  return ox * oy;
}

export function strokeBoundingBoxPt(stroke: InkNotebookStroke): InkNotebookRectPt | null {
  if (!stroke.points.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const pad = Math.max(1, stroke.widthPt / 2);
  for (const p of stroke.points) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return {
    xPt: minX - pad,
    yPt: minY - pad,
    widthPt: Math.max(2, maxX - minX + pad * 2),
    heightPt: Math.max(2, maxY - minY + pad * 2),
  };
}

export function collectPageObstacleRects(page: InkNotebookPageData | null | undefined): InkNotebookRectPt[] {
  if (!page) return [];
  const out: InkNotebookRectPt[] = [];
  for (const s of page.stickers ?? []) {
    out.push({ xPt: s.xPt, yPt: s.yPt, widthPt: s.widthPt, heightPt: s.heightPt });
  }
  for (const tb of page.textBoxes ?? []) {
    out.push({ xPt: tb.xPt, yPt: tb.yPt, widthPt: tb.widthPt, heightPt: tb.heightPt });
  }
  for (const st of page.strokes) {
    const box = strokeBoundingBoxPt(st);
    if (box) out.push(box);
  }
  return out;
}

/**
 * Computes an aspect-preserving sticker rectangle inside `cellRect` that avoids
 * `labelRect` (printed day number / heading) and existing `obstacles` (ink,
 * stickers, text boxes). Never places outside `cellRect` bounds.
 */
export function computeStickerPlacementRect(opts: {
  cellRect: InkNotebookRectPt;
  labelRect?: InkNotebookRectPt | null;
  obstacles?: readonly InkNotebookRectPt[];
  stickerAspect?: number;
  anchor?: StickerPlacementAnchor;
  size?: StickerPlacementSize;
}): InkNotebookRectPt {
  const { cellRect, labelRect = null, obstacles = [] } = opts;
  const aspect = Number.isFinite(opts.stickerAspect) && (opts.stickerAspect ?? 0) > 0 ? opts.stickerAspect! : 1;
  const anchor = opts.anchor ?? 'auto';
  const size = opts.size ?? 'auto';

  const padX = Math.min(6, cellRect.widthPt * 0.08);
  const padY = Math.min(6, cellRect.heightPt * 0.08);
  const innerW = Math.max(6, cellRect.widthPt - padX * 2);
  const innerH = Math.max(6, cellRect.heightPt - padY * 2);

  const sizeFactor = size === 'small' ? 0.34 : size === 'medium' ? 0.56 : 0.44;
  const targetMaxDim = Math.max(8, Math.min(innerW, innerH) * sizeFactor);

  let w = aspect >= 1 ? targetMaxDim : targetMaxDim * aspect;
  let h = aspect >= 1 ? targetMaxDim / aspect : targetMaxDim;
  if (w > innerW * 0.85) {
    const k = (innerW * 0.85) / w;
    w *= k;
    h *= k;
  }
  if (h > innerH * 0.85) {
    const k = (innerH * 0.85) / h;
    w *= k;
    h *= k;
  }
  w = Math.max(4, roundTo(w, 2));
  h = Math.max(4, roundTo(h, 2));

  const minX = cellRect.xPt + padX;
  const maxX = Math.max(minX, cellRect.xPt + cellRect.widthPt - padX - w);
  const minY = cellRect.yPt + padY;
  const maxY = Math.max(minY, cellRect.yPt + cellRect.heightPt - padY - h);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  const candidates: Array<{ xPt: number; yPt: number; priority: number }> = [];
  if (anchor === 'beside-number' && labelRect) {
    const rightOfLabelX = Math.min(maxX, labelRect.xPt + labelRect.widthPt + 3);
    const belowLabelY = Math.min(maxY, labelRect.yPt + labelRect.heightPt + 3);
    candidates.push(
      { xPt: rightOfLabelX, yPt: Math.max(minY, Math.min(maxY, labelRect.yPt)), priority: 0 },
      { xPt: Math.max(minX, Math.min(maxX, labelRect.xPt)), yPt: belowLabelY, priority: 1 },
    );
  }
  if (anchor === 'corner') {
    candidates.push(
      { xPt: maxX, yPt: maxY, priority: 0 },
      { xPt: maxX, yPt: minY, priority: 1 },
      { xPt: minX, yPt: maxY, priority: 2 },
      { xPt: minX, yPt: minY, priority: 3 },
    );
  } else {
    // 'auto' and fallback positions: bottom-right, top-right, bottom-left, center-right, bottom-center, center, top-left
    candidates.push(
      { xPt: maxX, yPt: maxY, priority: 10 },
      { xPt: maxX, yPt: minY, priority: 11 },
      { xPt: minX, yPt: maxY, priority: 12 },
      { xPt: maxX, yPt: midY, priority: 13 },
      { xPt: midX, yPt: maxY, priority: 14 },
      { xPt: midX, yPt: midY, priority: 15 },
      { xPt: minX, yPt: minY, priority: 16 },
    );
    // Add a 3x3 fine grid inside the cell so busy cells still find open pockets
    for (let gy = 0; gy <= 2; gy++) {
      for (let gx = 0; gx <= 2; gx++) {
        candidates.push({
          xPt: minX + ((maxX - minX) * gx) / 2,
          yPt: minY + ((maxY - minY) * gy) / 2,
          priority: 20 + gy * 3 + gx,
        });
      }
    }
  }

  const allBlocking: Array<{ rect: InkNotebookRectPt; weight: number }> = [];
  if (labelRect) {
    // Expand labelRect slightly by 2pt so stickers never graze printed day digits
    allBlocking.push({
      rect: {
        xPt: labelRect.xPt - 2,
        yPt: labelRect.yPt - 2,
        widthPt: labelRect.widthPt + 4,
        heightPt: labelRect.heightPt + 4,
      },
      weight: 10,
    });
  }
  for (const ob of obstacles) {
    allBlocking.push({ rect: ob, weight: 5 });
  }

  let bestRect: InkNotebookRectPt = { xPt: roundTo(maxX, 2), yPt: roundTo(maxY, 2), widthPt: w, heightPt: h };
  let bestScore = Number.POSITIVE_INFINITY;

  for (const c of candidates) {
    const rect: InkNotebookRectPt = {
      xPt: roundTo(c.xPt, 2),
      yPt: roundTo(c.yPt, 2),
      widthPt: w,
      heightPt: h,
    };
    let overlapScore = 0;
    for (const blk of allBlocking) {
      overlapScore += rectOverlapArea(rect, blk.rect) * blk.weight;
    }
    const score = overlapScore + c.priority * 0.001;
    if (score < bestScore) {
      bestScore = score;
      bestRect = rect;
    }
  }

  // If even the best position still heavily overlaps labelRect inside a tight cell,
  // shrink slightly to fit the non-overlapping corner.
  if (labelRect && rectOverlapArea(bestRect, labelRect) > 0 && size === 'auto') {
    const shrunkenW = Math.max(4, roundTo(w * 0.72, 2));
    const shrunkenH = Math.max(4, roundTo(h * 0.72, 2));
    const sMaxX = Math.max(minX, cellRect.xPt + cellRect.widthPt - padX - shrunkenW);
    const sMaxY = Math.max(minY, cellRect.yPt + cellRect.heightPt - padY - shrunkenH);
    for (const [cx, cy] of [
      [sMaxX, sMaxY],
      [sMaxX, minY],
      [minX, sMaxY],
      [minX, minY],
    ] as const) {
      const cand: InkNotebookRectPt = { xPt: roundTo(cx, 2), yPt: roundTo(cy, 2), widthPt: shrunkenW, heightPt: shrunkenH };
      let ov = rectOverlapArea(cand, labelRect) * 10;
      for (const ob of obstacles) ov += rectOverlapArea(cand, ob) * 5;
      if (ov < bestScore) {
        bestScore = ov;
        bestRect = cand;
      }
    }
  }

  return bestRect;
}

export function computeTextBoxPlacementRect(opts: {
  cellRect: InkNotebookRectPt;
  labelRect?: InkNotebookRectPt | null;
  obstacles?: readonly InkNotebookRectPt[];
  preferredWidthPt?: number;
  preferredHeightPt?: number;
}): InkNotebookRectPt {
  const { cellRect, labelRect = null, obstacles = [] } = opts;
  const pad = Math.min(8, cellRect.widthPt * 0.06, cellRect.heightPt * 0.06);
  const availW = Math.max(24, cellRect.widthPt - pad * 2);
  const availH = Math.max(18, cellRect.heightPt - pad * 2);
  const w = roundTo(Math.min(availW, opts.preferredWidthPt ?? Math.max(80, availW * 0.8)), 2);
  const h = roundTo(Math.min(availH, opts.preferredHeightPt ?? Math.max(28, Math.min(80, availH * 0.5))), 2);
  const minX = cellRect.xPt + pad;
  const maxX = Math.max(minX, cellRect.xPt + cellRect.widthPt - pad - w);
  const minY = labelRect
    ? Math.min(cellRect.yPt + cellRect.heightPt - pad - h, Math.max(cellRect.yPt + pad, labelRect.yPt + labelRect.heightPt + 4))
    : cellRect.yPt + pad;
  const maxY = Math.max(minY, cellRect.yPt + cellRect.heightPt - pad - h);

  let best: InkNotebookRectPt = { xPt: roundTo(minX, 2), yPt: roundTo(minY, 2), widthPt: w, heightPt: h };
  let bestScore = Number.POSITIVE_INFINITY;
  for (let row = 0; row <= 3; row++) {
    const cy = minY + ((maxY - minY) * row) / 3;
    for (let col = 0; col <= 1; col++) {
      const cx = minX + (maxX - minX) * col;
      const cand: InkNotebookRectPt = { xPt: roundTo(cx, 2), yPt: roundTo(cy, 2), widthPt: w, heightPt: h };
      let score = labelRect ? rectOverlapArea(cand, labelRect) * 10 : 0;
      for (const ob of obstacles) score += rectOverlapArea(cand, ob) * 5;
      score += row * 0.01 + col * 0.005;
      if (score < bestScore) {
        bestScore = score;
        best = cand;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// API DTOs

export const CreateInkNotebookFromPdfRequest = z.object({
  kind: z.literal('pdf').optional(),
  name: z.string().trim().min(1).max(160),
  /** Optional vault-relative destination folder for `<name>.ink.md` and `<name>.ink/`. */
  dir: z.string().trim().max(1024).optional(),
  /** Vault-relative path to an existing PDF already inside the vault. */
  existingPdfPath: z.string().trim().min(1).max(1024),
});
export type CreateInkNotebookFromPdfRequest = z.infer<typeof CreateInkNotebookFromPdfRequest>;

/** PA-300: Create a generated planner notebook (year/month/week/day vector template, date-keyed sparse pages). */
export const CreateInkNotebookPlannerRequest = z.object({
  kind: z.literal('planner'),
  name: z.string().trim().min(1).max(160),
  dir: z.string().trim().max(1024).optional(),
  template: InkPlannerTemplateStyle.default('pro-daily'),
  startYear: z.number().int().min(PLANNER_MIN_YEAR).max(PLANNER_MAX_YEAR),
  weekStart: InkPlannerWeekStart.default('sunday'),
  defaultSize: InkNotebookPageSize.optional(),
});
export type CreateInkNotebookPlannerRequest = z.infer<typeof CreateInkNotebookPlannerRequest>;

/** PA-300: Create a blank/paper notebook (`blank`, `lined`, `grid`, `dotted` in A4, Letter, iPad, or custom size). */
export const CreateInkNotebookPaperRequest = z.object({
  kind: z.literal('paper'),
  name: z.string().trim().min(1).max(160),
  dir: z.string().trim().max(1024).optional(),
  template: InkPaperTemplate.default('lined'),
  sizePreset: InkPaperSizePreset.default('a4'),
  orientation: InkPaperOrientation.default('portrait'),
  customSize: InkNotebookPageSize.optional(),
  initialPages: z.number().int().min(1).max(50).default(1),
});
export type CreateInkNotebookPaperRequest = z.infer<typeof CreateInkNotebookPaperRequest>;

export const CreateInkNotebookRequest = z.union([
  CreateInkNotebookPlannerRequest,
  CreateInkNotebookPaperRequest,
  CreateInkNotebookFromPdfRequest,
]);
export type CreateInkNotebookRequest = z.infer<typeof CreateInkNotebookRequest>;

export const ManagePaperNotebookPagesAction = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'),
    afterPageId: z.string().regex(INK_PAPER_PAGE_ID_RE).optional(),
    template: InkPaperTemplate.optional(),
    size: InkNotebookPageSize.optional(),
  }),
  z.object({
    op: z.literal('duplicate'),
    pageId: z.string().regex(INK_PAPER_PAGE_ID_RE),
  }),
  z.object({
    op: z.literal('delete'),
    pageId: z.string().regex(INK_PAPER_PAGE_ID_RE),
  }),
  z.object({
    op: z.literal('reorder'),
    pageIds: z.array(z.string().regex(INK_PAPER_PAGE_ID_RE)).min(1).max(MAX_INK_NOTEBOOK_PAGES),
  }),
  z.object({
    op: z.literal('set_template'),
    pageId: z.string().regex(INK_PAPER_PAGE_ID_RE),
    template: InkPaperTemplate,
    size: InkNotebookPageSize.optional(),
  }),
]);
export type ManagePaperNotebookPagesAction = z.infer<typeof ManagePaperNotebookPagesAction>;

export const ManagePaperNotebookPagesRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  action: ManagePaperNotebookPagesAction,
});
export type ManagePaperNotebookPagesRequest = z.infer<typeof ManagePaperNotebookPagesRequest>;

export const ManagePaperNotebookPagesResponse = z.object({
  ok: z.literal(true),
  notebookPath: z.string(),
  version: z.string(),
  background: InkNotebookPaperBackground,
  addedPageId: z.string().optional(),
});
export type ManagePaperNotebookPagesResponse = z.infer<typeof ManagePaperNotebookPagesResponse>;

export const ManagePdfNotebookPagesAction = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('hide'),
    page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  }),
  z.object({
    op: z.literal('restore'),
    page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  }),
  z.object({
    op: z.literal('restore_all'),
  }),
]);
export type ManagePdfNotebookPagesAction = z.infer<typeof ManagePdfNotebookPagesAction>;

export const ManagePdfNotebookPagesRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  action: ManagePdfNotebookPagesAction,
});
export type ManagePdfNotebookPagesRequest = z.infer<typeof ManagePdfNotebookPagesRequest>;

export const ManagePdfNotebookPagesResponse = z.object({
  ok: z.literal(true),
  notebookPath: z.string(),
  version: z.string(),
  background: InkNotebookPdfBackground,
});
export type ManagePdfNotebookPagesResponse = z.infer<typeof ManagePdfNotebookPagesResponse>;

export const ToggleNotebookFlagRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  pageKey: z.string().regex(INK_PAGE_KEY_RE),
  flagged: z.boolean(),
});
export type ToggleNotebookFlagRequest = z.infer<typeof ToggleNotebookFlagRequest>;

export const ToggleNotebookFlagResponse = z.object({
  ok: z.literal(true),
  notebookPath: z.string(),
  version: z.string(),
  flaggedPages: z.array(z.string()),
});
export type ToggleNotebookFlagResponse = z.infer<typeof ToggleNotebookFlagResponse>;

export const InkNotebookCreateResponse = z.object({
  notebook: NoteDocumentResponse,
  pdfPath: z.string().nullable(),
  inkDirPath: z.string(),
  background: InkNotebookBackground,
  detectionSummary: InkNotebookDateDetectionSummary.optional(),
});
export type InkNotebookCreateResponse = z.infer<typeof InkNotebookCreateResponse>;

export const InkNotebookWrittenPageSummary = z.object({
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  path: z.string(),
  version: z.string(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
});
export type InkNotebookWrittenPageSummary = z.infer<typeof InkNotebookWrittenPageSummary>;

export const InkNotebookPagesListResponse = z.object({
  notebookPath: z.string(),
  inkDirPath: z.string(),
  writtenPages: z.array(InkNotebookWrittenPageSummary),
});
export type InkNotebookPagesListResponse = z.infer<typeof InkNotebookPagesListResponse>;

export const InkNotebookPageReadState = z.enum(['ok', 'invalid']);
export type InkNotebookPageReadState = z.infer<typeof InkNotebookPageReadState>;

export const InkNotebookPageReadResponse = z.object({
  exists: z.boolean(),
  path: z.string(),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  version: z.string().nullable(),
  data: InkNotebookPageData.nullable(),
  state: InkNotebookPageReadState,
  error: z.string().optional(),
});
export type InkNotebookPageReadResponse = z.infer<typeof InkNotebookPageReadResponse>;

export const SaveInkNotebookPageRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  /** Current SHA-256 of `<pageFile>.json`, or `null` when writing to an untouched page for the first time. */
  baseVersion: z.string().trim().min(8).max(128).nullable(),
  data: InkNotebookPageData,
});
export type SaveInkNotebookPageRequest = z.infer<typeof SaveInkNotebookPageRequest>;

export const SaveInkNotebookPageResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  version: z.string().nullable(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  unchanged: z.boolean().optional(),
  skipped: z.boolean().optional(),
  versionId: z.string().optional(),
  data: InkNotebookPageData,
});
export type SaveInkNotebookPageResponse = z.infer<typeof SaveInkNotebookPageResponse>;

export const DetectNotebookDatesRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  /** Optional manual sequence fallback rule ("daily pages start at page 40, one per day"). */
  manualRule: InkNotebookDateManualRule.optional(),
  /** Optional explicit opt-in to ask the configured vision model on sample pages when labels/text fail. */
  useVisionFallback: z.boolean().optional(),
  /** Preserve existing manual edits (`source === 'manual'`) unless `overwriteManual: true`. */
  overwriteManual: z.boolean().optional(),
});
export type DetectNotebookDatesRequest = z.infer<typeof DetectNotebookDatesRequest>;

export const DetectNotebookDatesResponse = z.object({
  ok: z.literal(true),
  notebookPath: z.string(),
  version: z.string(),
  pageDates: z.record(z.string(), InkNotebookPageDate),
  summary: InkNotebookDateDetectionSummary,
  visionModelUsed: z.string().nullable().optional(),
});
export type DetectNotebookDatesResponse = z.infer<typeof DetectNotebookDatesResponse>;

export const UpdateNotebookDatesRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  datesConfirmed: z.boolean().optional(),
  /** Per-page manual date mapping overrides (`null` deletes an entry). */
  pageDateUpdates: z.record(z.string(), InkNotebookPageDate.nullable()).optional(),
  /** Per-page manual layout region overrides (`null` deletes overrides for that page). */
  regionOverrideUpdates: z.record(z.string(), z.array(InkNotebookLayoutRegion).nullable()).optional(),
});
export type UpdateNotebookDatesRequest = z.infer<typeof UpdateNotebookDatesRequest>;

export const NotebookLayoutResponse = z.object({
  notebookPath: z.string(),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
  widthPt: z.number().finite().positive(),
  heightPt: z.number().finite().positive(),
  pageDate: InkNotebookPageDate.nullable(),
  regions: z.array(InkNotebookLayoutRegion),
  fromCache: z.boolean(),
});
export type NotebookLayoutResponse = z.infer<typeof NotebookLayoutResponse>;

export const NotebookDailyCrossLinksResponse = z.object({
  /** When `date` is provided, returns notebooks containing that date + daily note path if any. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dailyNotePath: z.string().nullable(),
  dailyNoteExists: z.boolean(),
  plannerMatches: z.array(
    z.object({
      notebookPath: z.string(),
      notebookTitle: z.string(),
      page: z.number().int().positive(),
      pageKey: z.string().regex(INK_PAGE_KEY_RE).optional(),
      kind: InkNotebookPageKind,
      date: z.string(),
    }),
  ),
});
export type NotebookDailyCrossLinksResponse = z.infer<typeof NotebookDailyCrossLinksResponse>;
