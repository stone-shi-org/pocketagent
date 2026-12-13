import { z } from 'zod';
import { escapeWindowsReservedFilename } from './filename-safety.js';
import { SUPPORTED_FORMAT_VERSIONS } from './format-version.js';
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

/** Formats 1-based page number as `page-0001.json` (4+ zero-padded digits). */
export function inkNotebookPageFilename(page: number): string {
  const p = Math.max(1, Math.trunc(page));
  const width = p >= 10_000 ? String(p).length : 4;
  return `page-${String(p).padStart(width, '0')}.json`;
}

/** Returns `<dir>/<name>.ink/page-NNNN.json` for a notebook and 1-based page number. */
export function inkNotebookPageRelPath(notebookRelPath: string, page: number): string {
  return `${inkNotebookDirRelPath(notebookRelPath)}/${inkNotebookPageFilename(page)}`;
}

/**
 * Parses a vault-relative ink notebook page path (`<dir>/<name>.ink/page-NNNN.json`)
 * and returns its owning notebook manifest path, ink dir, and 1-based page number.
 * Returns `null` for any non-matching, hidden, or protected path (including `.annotations/`).
 */
export function parseInkNotebookPageRelPath(
  relPath: string,
): { notebookRelPath: string; inkDirRelPath: string; page: number } | null {
  const clean = normalizePosixRelPath(relPath);
  if (hasUnsafeOrHiddenSegment(clean)) return null;
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx <= 0) return null;
  const parent = clean.slice(0, slashIdx);
  const file = clean.slice(slashIdx + 1);
  if (!parent.toLowerCase().endsWith(INK_NOTEBOOK_DIR_SUFFIX)) return null;
  const parentBase = parent.split('/').pop() ?? '';
  if (parentBase.length <= INK_NOTEBOOK_DIR_SUFFIX.length) return null;

  const pageMatch = PAGE_JSON_FILE_RE.exec(file);
  if (!pageMatch?.[1]) return null;
  const page = Number(pageMatch[1]);
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_INK_NOTEBOOK_PAGES) return null;

  // Reject non-canonical zero-padding (e.g. `page-00001.json` for page 1) so
  // one page maps to exactly one path in git sync and storage.
  if (file !== inkNotebookPageFilename(page)) return null;

  const notebookRelPath = `${parent}.md`;
  return { notebookRelPath, inkDirRelPath: parent, page };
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
});
export type InkNotebookPdfBackground = z.infer<typeof InkNotebookPdfBackground>;

export interface InkNotebookMetadata {
  formatVersion: string;
  minReaderVersion: string;
  background: InkNotebookPdfBackground;
}

/** Returns `[widthPt, heightPt]` for 1-based `page` from a notebook's PDF background metadata. */
export function pageSizeForNotebookPage(
  bg: InkNotebookPdfBackground,
  page: number,
): [number, number] {
  const override = bg.pageSizes?.[String(page)];
  if (override) return [override[0], override[1]];
  return [bg.defaultSize[0], bg.defaultSize[1]];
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

/** Creates initial plain-Markdown `.ink.md` content for a newly imported PDF notebook. */
export function createInkNotebookMarkdown(opts: {
  title: string;
  background: InkNotebookPdfBackground;
}): string {
  const { title, background } = opts;
  const lines: string[] = [
    '---',
    `${INK_NOTEBOOK_FRONTMATTER_KEY}: ${JSON.stringify(INK_NOTEBOOK_SUPPORTED_VERSION)}`,
    `${INK_NOTEBOOK_FRONTMATTER_KEY}-min: "1.0"`,
    'background:',
    '  kind: pdf',
    `  file: ${JSON.stringify(background.file)}`,
    `  pageCount: ${background.pageCount}`,
    `  defaultSize: [${roundTo(background.defaultSize[0], 2)}, ${roundTo(background.defaultSize[1], 2)}]`,
  ];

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

  lines.push(
    '---',
    '',
    `# ${title}`,
    '',
    `PDF-backed ink notebook (\`${background.file}\`, ${background.pageCount} ${background.pageCount === 1 ? 'page' : 'pages'}).`,
    '',
  );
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

export type ParseInkNotebookManifestResult =
  | { ok: true; metadata: InkNotebookMetadata; backgroundPath: string | null }
  | { ok: false; error: string };

/**
 * Parses `.ink.md` YAML frontmatter into strongly validated `InkNotebookMetadata`.
 * Never throws; tolerates additional user/future frontmatter keys (tags, icon,
 * pageDates in PA-297) without stripping or failing.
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

  let section: 'root' | 'background' | 'pageSizes' = 'root';
  let bgIndent = 0;
  let psIndent = 0;

  for (const rawLine of yamlLines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    if (indent === 0) {
      section = 'root';
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      if (key === INK_NOTEBOOK_FRONTMATTER_KEY && val) {
        formatVersion = parseYamlStringScalar(val);
      } else if (key === `${INK_NOTEBOOK_FRONTMATTER_KEY}-min` && val) {
        minReaderVersion = parseYamlStringScalar(val);
      } else if (key === 'background') {
        section = 'background';
        bgIndent = 0;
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
      }
    }
  }

  const bgCandidate = {
    kind: bgKind,
    file: bgFile,
    pageCount: bgPageCount,
    defaultSize: bgDefaultSize,
    ...(hasPageSizeOverrides ? { pageSizes: bgPageSizes } : {}),
  };

  const validated = InkNotebookPdfBackground.safeParse(bgCandidate);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `Invalid notebook background metadata (${loc}${issue?.message ?? 'validation failed'}).`,
    };
  }

  const backgroundPath = notebookRelPath
    ? resolveInkNotebookBackgroundPath(notebookRelPath, validated.data.file)
    : null;
  if (notebookRelPath && !backgroundPath) {
    return {
      ok: false,
      error: `Invalid notebook background file path: ${validated.data.file}`,
    };
  }

  return {
    ok: true,
    metadata: {
      formatVersion,
      minReaderVersion,
      background: validated.data,
    },
    backgroundPath,
  };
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

export const InkNotebookStrokeTombstone = z
  .object({
    id: z.string().regex(INK_STROKE_ID_RE, 'Tombstone stroke id must be 1..80 safe characters'),
    deletedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookStrokeTombstone = z.infer<typeof InkNotebookStrokeTombstone>;

export const InkNotebookPageData = z
  .object({
    version: z.literal(INK_PAGE_SCHEMA_VERSION),
    page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
    widthPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    heightPt: z.number().finite().gt(0).max(MAX_INK_PAGE_DIM_PT),
    strokes: z.array(InkNotebookStroke).max(MAX_INK_PAGE_STROKES),
    tombstones: z.array(InkNotebookStrokeTombstone).max(MAX_INK_PAGE_TOMBSTONES).optional(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type InkNotebookPageData = z.infer<typeof InkNotebookPageData>;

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

type StrokeOrTombstone =
  | { kind: 'stroke'; stroke: InkNotebookStroke; ts: string }
  | { kind: 'tombstone'; tombstone: InkNotebookStrokeTombstone; ts: string };

function pickNewerStrokeState(a: StrokeOrTombstone, b: StrokeOrTombstone): StrokeOrTombstone {
  const cmp = compareIsoTimestamps(a.ts, b.ts);
  if (cmp !== 0) return cmp > 0 ? a : b;

  // Deterministic, commutative tie-break at identical millisecond timestamp:
  // - Tombstone vs live stroke -> tombstone wins (erase takes precedence cleanly).
  // - Live stroke vs live stroke -> lexicographically larger canonical JSON wins.
  if (a.kind === 'tombstone' && b.kind === 'tombstone') return a;
  if (a.kind === 'tombstone') return a;
  if (b.kind === 'tombstone') return b;

  const serA = serializeInkNotebookStroke(a.stroke);
  const serB = serializeInkNotebookStroke(b.stroke);
  return serA >= serB ? a : b;
}

/**
 * Produces a deterministic canonical page object:
 * - Resolves duplicate stroke/tombstone IDs by newer timestamp
 * - Sorts strokes by `(createdAt, id)` ascending (preserves visual layering + deterministic)
 * - Sorts tombstones by `id` ascending and omits `tombstones` when empty
 */
export function canonicalizeInkNotebookPage(page: InkNotebookPageData): InkNotebookPageData {
  const stateById = new Map<string, StrokeOrTombstone>();

  for (const s of page.strokes) {
    const canon = canonicalizeInkNotebookStroke(s);
    const entry: StrokeOrTombstone = { kind: 'stroke', stroke: canon, ts: canon.updatedAt };
    const prev = stateById.get(canon.id);
    stateById.set(canon.id, prev ? pickNewerStrokeState(prev, entry) : entry);
  }

  for (const t of page.tombstones ?? []) {
    const canon = canonicalizeInkNotebookTombstone(t);
    const entry: StrokeOrTombstone = { kind: 'tombstone', tombstone: canon, ts: canon.deletedAt };
    const prev = stateById.get(canon.id);
    stateById.set(canon.id, prev ? pickNewerStrokeState(prev, entry) : entry);
  }

  const strokes: InkNotebookStroke[] = [];
  const tombstones: InkNotebookStrokeTombstone[] = [];
  for (const entry of stateById.values()) {
    if (entry.kind === 'stroke') strokes.push(entry.stroke);
    else tombstones.push(entry.tombstone);
  }

  strokes.sort((a, b) => {
    const tCmp = compareIsoTimestamps(a.createdAt, b.createdAt);
    return tCmp !== 0 ? tCmp : compareAscii(a.id, b.id);
  });
  tombstones.sort((a, b) => compareAscii(a.id, b.id));

  return {
    version: INK_PAGE_SCHEMA_VERSION,
    page: page.page,
    widthPt: roundTo(page.widthPt, 2),
    heightPt: roundTo(page.heightPt, 2),
    strokes,
    ...(tombstones.length > 0 ? { tombstones } : {}),
    updatedAt: page.updatedAt,
  };
}

/**
 * Canonical serialization for `<notebook>.ink/page-NNNN.json`:
 * one compact JSON line per stroke and per tombstone with trailing newline.
 * Keeps coordinate tuples compact while keeping `git diff` strictly line-local
 * per stroke and guaranteeing byte-identical round trips.
 */
export function serializeInkNotebookPage(page: InkNotebookPageData): string {
  const canon = canonicalizeInkNotebookPage(page);
  const lines: string[] = [
    '{',
    `  "version": ${canon.version},`,
    `  "page": ${canon.page},`,
    `  "widthPt": ${canon.widthPt},`,
    `  "heightPt": ${canon.heightPt},`,
  ];

  if (canon.strokes.length === 0) {
    lines.push('  "strokes": [],');
  } else {
    lines.push('  "strokes": [');
    for (let i = 0; i < canon.strokes.length; i++) {
      const comma = i + 1 < canon.strokes.length ? ',' : '';
      lines.push(`    ${JSON.stringify(canon.strokes[i])}${comma}`);
    }
    lines.push('  ],');
  }

  if (canon.tombstones && canon.tombstones.length > 0) {
    lines.push('  "tombstones": [');
    for (let i = 0; i < canon.tombstones.length; i++) {
      const comma = i + 1 < canon.tombstones.length ? ',' : '';
      lines.push(`    ${JSON.stringify(canon.tombstones[i])}${comma}`);
    }
    lines.push('  ],');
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
 * PA-296: Deterministic 3-way merge of an ink notebook page (`page-NNNN.json`),
 * extending PA-281's sidecar auto-merge rules:
 *
 * - Delete/modify whole-file conflicts fail safe to PA-190's conflict pause.
 * - Invalid JSON, invalid schema, newer `version > 2`, or mismatched `page`
 *   numbers fail safe to conflict pause.
 * - Unions all stroke IDs and tombstones across `ours` and `theirs`.
 * - Same stroke `id` on both sides: newer timestamp (`updatedAt` vs `deletedAt`)
 *   wins; exact timestamp tie breaks deterministically (tombstone beats live,
 *   or lexicographically larger canonical stroke JSON).
 * - Preserves tombstone compaction when `base` had an identical tombstone that
 *   one side already compacted out.
 * - Enforces `MAX_INK_PAGE_STROKES`, `MAX_INK_PAGE_TOMBSTONES`, and `MAX_INK_PAGE_BYTES`.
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

  if (oursParsed.page.page !== theirsParsed.page.page) {
    return {
      ok: false,
      reason: `mismatched_page_number (${oursParsed.page.page} vs ${theirsParsed.page.page})`,
    };
  }

  const baseTombstoneById = new Map<string, InkNotebookStrokeTombstone>();
  if (baseRaw !== null) {
    const baseParsed = parseInkNotebookPageJson(baseRaw);
    if (!baseParsed.ok) return { ok: false, reason: `base: ${baseParsed.error}` };
    if (baseParsed.page.page !== oursParsed.page.page) {
      return { ok: false, reason: 'mismatched_base_page_number' };
    }
    for (const t of baseParsed.page.tombstones ?? []) {
      baseTombstoneById.set(t.id, t);
    }
  }

  const collectStates = (page: InkNotebookPageData): Map<string, StrokeOrTombstone> => {
    const map = new Map<string, StrokeOrTombstone>();
    for (const s of page.strokes) {
      map.set(s.id, { kind: 'stroke', stroke: s, ts: s.updatedAt });
    }
    for (const t of page.tombstones ?? []) {
      const entry: StrokeOrTombstone = { kind: 'tombstone', tombstone: t, ts: t.deletedAt };
      const prev = map.get(t.id);
      map.set(t.id, prev ? pickNewerStrokeState(prev, entry) : entry);
    }
    return map;
  };

  const oursMap = collectStates(oursParsed.page);
  const theirsMap = collectStates(theirsParsed.page);
  const allIds = new Set<string>([...oursMap.keys(), ...theirsMap.keys()]);

  const mergedStrokes: InkNotebookStroke[] = [];
  let mergedTombstones: InkNotebookStrokeTombstone[] = [];

  for (const id of allIds) {
    const o = oursMap.get(id);
    const t = theirsMap.get(id);
    if (o && t) {
      const winner = pickNewerStrokeState(o, t);
      if (winner.kind === 'stroke') mergedStrokes.push(winner.stroke);
      else mergedTombstones.push(winner.tombstone);
    } else if (o) {
      if (o.kind === 'tombstone') {
        const b = baseTombstoneById.get(id);
        if (b && b.deletedAt === o.tombstone.deletedAt) continue;
        mergedTombstones.push(o.tombstone);
      } else {
        mergedStrokes.push(o.stroke);
      }
    } else if (t) {
      if (t.kind === 'tombstone') {
        const b = baseTombstoneById.get(id);
        if (b && b.deletedAt === t.tombstone.deletedAt) continue;
        mergedTombstones.push(t.tombstone);
      } else {
        mergedStrokes.push(t.stroke);
      }
    }
  }

  if (nowMs !== undefined) {
    mergedTombstones = compactExpiredInkPageTombstones(mergedTombstones, nowMs);
  }

  if (mergedStrokes.length > MAX_INK_PAGE_STROKES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_STROKES} strokes (${mergedStrokes.length}).`,
    };
  }
  if (mergedTombstones.length > MAX_INK_PAGE_TOMBSTONES) {
    return {
      ok: false,
      reason: `Merged page exceeds ${MAX_INK_PAGE_TOMBSTONES} tombstones (${mergedTombstones.length}).`,
    };
  }

  const newerPage =
    compareIsoTimestamps(oursParsed.page.updatedAt, theirsParsed.page.updatedAt) >= 0
      ? oursParsed.page
      : theirsParsed.page;

  const candidate: InkNotebookPageData = canonicalizeInkNotebookPage({
    version: INK_PAGE_SCHEMA_VERSION,
    page: oursParsed.page.page,
    widthPt: newerPage.widthPt,
    heightPt: newerPage.heightPt,
    strokes: mergedStrokes,
    ...(mergedTombstones.length > 0 ? { tombstones: mergedTombstones } : {}),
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
// API DTOs

export const CreateInkNotebookFromPdfRequest = z.object({
  name: z.string().trim().min(1).max(160),
  /** Optional vault-relative destination folder for `<name>.ink.md` and `<name>.ink/`. */
  dir: z.string().trim().max(1024).optional(),
  /** Vault-relative path to an existing PDF already inside the vault. */
  existingPdfPath: z.string().trim().min(1).max(1024),
});
export type CreateInkNotebookFromPdfRequest = z.infer<typeof CreateInkNotebookFromPdfRequest>;

export const InkNotebookCreateResponse = z.object({
  notebook: NoteDocumentResponse,
  pdfPath: z.string(),
  inkDirPath: z.string(),
  background: InkNotebookPdfBackground,
});
export type InkNotebookCreateResponse = z.infer<typeof InkNotebookCreateResponse>;

export const InkNotebookWrittenPageSummary = z.object({
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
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
  version: z.string().nullable(),
  data: InkNotebookPageData.nullable(),
  state: InkNotebookPageReadState,
  error: z.string().optional(),
});
export type InkNotebookPageReadResponse = z.infer<typeof InkNotebookPageReadResponse>;

export const SaveInkNotebookPageRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  /** Current SHA-256 of `page-NNNN.json`, or `null` when writing to an untouched page for the first time. */
  baseVersion: z.string().trim().min(8).max(128).nullable(),
  data: InkNotebookPageData,
});
export type SaveInkNotebookPageRequest = z.infer<typeof SaveInkNotebookPageRequest>;

export const SaveInkNotebookPageResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  page: z.number().int().min(1).max(MAX_INK_NOTEBOOK_PAGES),
  version: z.string().nullable(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  unchanged: z.boolean().optional(),
  skipped: z.boolean().optional(),
  versionId: z.string().optional(),
  data: InkNotebookPageData,
});
export type SaveInkNotebookPageResponse = z.infer<typeof SaveInkNotebookPageResponse>;
