import { z } from 'zod';

/**
 * PA-281 (Epic PA-280, Notes Annotations 1/5): Personal non-destructive
 * annotation layer over Notes vault Markdown files.
 *
 * Storage layout (committed by vault git sync, never under `.obsidian/`):
 * - `<vault>/.annotations/<note relPath>.json` — sidecar record list
 * - `<vault>/.annotations/<note relPath>.ink/<annotationId>.json` — ink strokes (5/5)
 *
 * Ported from IQB IN-105 (`annotations-types.ts` + `annotations.ts`), adapted
 * for ULID ids, sidecar JSON serialization, tombstone compaction, and
 * deterministic 3-way sidecar auto-merge.
 */

export const NOTE_ANNOTATIONS_DIR = '.annotations';
export const NOTE_ANNOTATIONS_SCHEMA_VERSION = 1 as const;

export const MAX_ANNOTATIONS_PER_NOTE = 500;
export const MAX_ANNOTATION_SIDECAR_BYTES = 2 * 1024 * 1024; // 2 MiB
export const ANNOTATION_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const ANNOTATION_KINDS = ['highlight', 'remark', 'callout', 'ink'] as const;
export type NoteAnnotationKind = (typeof ANNOTATION_KINDS)[number];
export const NoteAnnotationKind = z.enum(ANNOTATION_KINDS);

export const PHASE1_ANNOTATION_KINDS = ['highlight', 'remark', 'callout'] as const;
export type Phase1NoteAnnotationKind = (typeof PHASE1_ANNOTATION_KINDS)[number];

export const ANNOTATION_ANCHOR_TYPES = ['text', 'image', 'block'] as const;
export type NoteAnnotationAnchorType = (typeof ANNOTATION_ANCHOR_TYPES)[number];
export const NoteAnnotationAnchorType = z.enum(ANNOTATION_ANCHOR_TYPES);

export const ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
export type NoteAnnotationColor = (typeof ANNOTATION_COLORS)[number];
export const NoteAnnotationColor = z.enum(ANNOTATION_COLORS);

export const ANNOTATION_CALLOUT_STYLES = ['definition', 'note', 'tip', 'warning', 'question'] as const;
export type NoteAnnotationCalloutStyle = (typeof ANNOTATION_CALLOUT_STYLES)[number];
export const NoteAnnotationCalloutStyle = z.enum(ANNOTATION_CALLOUT_STYLES);

export const ANNOTATION_DISPLAY_MODES = ['popover', 'inline'] as const;
export type NoteAnnotationDisplayMode = (typeof ANNOTATION_DISPLAY_MODES)[number];
export const NoteAnnotationDisplayMode = z.enum(ANNOTATION_DISPLAY_MODES);

export const ANNOTATION_SOURCES = ['user', 'ask_ai', 'agent'] as const;
export type NoteAnnotationSource = (typeof ANNOTATION_SOURCES)[number];
export const NoteAnnotationSource = z.enum(ANNOTATION_SOURCES);

export const MAX_ANNOTATION_QUOTE_EXACT_CHARS = 4_000;
export const MAX_ANNOTATION_QUOTE_CONTEXT_CHARS = 120;
export const MAX_ANNOTATION_TITLE_CHARS = 160;
export const MAX_ANNOTATION_BODY_CHARS = 20_000;
export const MIN_ANNOTATION_MATCH_ALL_CHARS = 2;
export const MAX_ANNOTATION_MATCH_ALL_CHARS = 80;
export const DEFAULT_ANNOTATIONS_LIST_LIMIT = 50;
export const MAX_ANNOTATIONS_LIST_LIMIT = 200;
export const MAX_ANNOTATION_HEADING_ANCHOR_CHARS = 200;
export const MAX_ANNOTATION_CHAT_ID_CHARS = 120;
export const MAX_ANNOTATION_AI_MODEL_CHARS = 120;
export const MAX_ANNOTATION_TARGET_REF_CHARS = 500;
export const MAX_ANNOTATION_QUOTE_EXCERPT_CHARS = 200;

export const MAX_INK_DATA_BYTES = 100 * 1024;
export const MAX_INK_STROKES = 500;
export const MAX_INK_POINTS_PER_STROKE = 20_000;
export const MAX_INK_REF_DIM = 20_000;

export const INK_MODES = ['diagram_overlay', 'sketch_card', 'prose_overlay'] as const;
export type NoteAnnotationInkMode = (typeof INK_MODES)[number];
export const NoteAnnotationInkMode = z.enum(INK_MODES);

export const INK_TOOLS = ['pen', 'highlighter'] as const;
export type NoteAnnotationInkTool = (typeof INK_TOOLS)[number];
export const NoteAnnotationInkTool = z.enum(INK_TOOLS);

const MAX_INT32 = 2_147_483_647;

// ---------------------------------------------------------------------------
// Monotonic Crockford Base32 ULID generator & validator (zero dependencies)

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function isValidUlid(value: string): boolean {
  return typeof value === 'string' && ULID_RE.test(value);
}

let lastUlidTime = -1;
const lastUlidRandom = new Uint8Array(16); // 16 x 5-bit base32 digits = 80 bits

function fillRandomBase32Digits(out: Uint8Array): void {
  const bytes = new Uint8Array(out.length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  for (let i = 0; i < out.length; i++) {
    out[i] = bytes[i]! & 31;
  }
}

function incrementBase32Digits(digits: Uint8Array): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    if (digits[i]! < 31) {
      digits[i] = digits[i]! + 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

/**
 * Generates a 26-character Crockford Base32 ULID (48-bit millisecond timestamp +
 * 80-bit monotonic randomness). Sortable and collision-free across devices.
 */
export function generateUlid(nowMs = Date.now()): string {
  let time = Math.max(0, Math.floor(nowMs));
  if (time <= lastUlidTime) {
    if (!incrementBase32Digits(lastUlidRandom)) {
      time = lastUlidTime + 1;
      lastUlidTime = time;
      fillRandomBase32Digits(lastUlidRandom);
    } else {
      time = lastUlidTime;
    }
  } else {
    lastUlidTime = time;
    fillRandomBase32Digits(lastUlidRandom);
  }

  const timeChars = new Array<string>(10);
  let t = time;
  for (let i = 9; i >= 0; i--) {
    const mod = t % 32;
    timeChars[i] = CROCKFORD_ALPHABET[mod]!;
    t = Math.floor(t / 32);
  }

  const randChars = new Array<string>(16);
  for (let i = 0; i < 16; i++) {
    randChars[i] = CROCKFORD_ALPHABET[lastUlidRandom[i]!]!;
  }

  return `${timeChars.join('')}${randChars.join('')}`;
}

export const NoteAnnotationId = z.string().regex(ULID_RE, 'Annotation id must be a valid ULID');
export type NoteAnnotationId = z.infer<typeof NoteAnnotationId>;

// ---------------------------------------------------------------------------
// Sidecar & ink path helpers (pure POSIX relative path operations)

function normalizePosixRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** Returns `<vault>`-relative path `.annotations/<noteRelPath>.json`. */
export function annotationSidecarRelPath(noteRelPath: string): string {
  const clean = normalizePosixRelPath(noteRelPath);
  return `${NOTE_ANNOTATIONS_DIR}/${clean}.json`;
}

/** Returns `<vault>`-relative directory `.annotations/<noteRelPath>.ink`. */
export function annotationInkDirRelPath(noteRelPath: string): string {
  const clean = normalizePosixRelPath(noteRelPath);
  return `${NOTE_ANNOTATIONS_DIR}/${clean}.ink`;
}

/** Returns `<vault>`-relative path `.annotations/<noteRelPath>.ink/<annotationId>.json`. */
export function annotationInkStrokeRelPath(noteRelPath: string, annotationId: string): string {
  return `${annotationInkDirRelPath(noteRelPath)}/${annotationId}.json`;
}

/** True when `relPath` is `.annotations` or anything beneath `.annotations/`. */
export function isAnnotationsDirPath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (!clean) return false;
  const first = clean.split('/')[0]?.toLowerCase();
  return first === NOTE_ANNOTATIONS_DIR;
}

const OTHER_PROTECTED_SEGMENT_RE = /^(\.git|\.obsidian|\.worktrees|\.pocketagent.*)$/i;

function hasUnsafeOrOtherProtectedSegment(clean: string): boolean {
  const parts = clean.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return true;
    if (OTHER_PROTECTED_SEGMENT_RE.test(part)) return true;
  }
  return false;
}

/**
 * True when `relPath` is an ink stroke file `.annotations/<note>.ink/<id>.json`
 * with safe path segments and no other protected segments.
 */
export function isAnnotationInkJsonPath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (!clean.startsWith(`${NOTE_ANNOTATIONS_DIR}/`)) return false;
  if (hasUnsafeOrOtherProtectedSegment(clean)) return false;
  const tail = clean.slice(NOTE_ANNOTATIONS_DIR.length + 1);
  const slashIdx = tail.lastIndexOf('/');
  if (slashIdx <= 0) return false;
  const parent = tail.slice(0, slashIdx);
  const file = tail.slice(slashIdx + 1);
  if (!parent.endsWith('.ink') || parent.length <= 4) return false;
  if (!file.endsWith('.json') || file.length <= 5) return false;
  return true;
}

/**
 * True when `relPath` is a note annotation sidecar `.annotations/<note>.json`
 * (and NOT an `.ink/<id>.json` file) with safe segments.
 */
export function isAnnotationSidecarJsonPath(relPath: string): boolean {
  const clean = normalizePosixRelPath(relPath);
  if (!clean.startsWith(`${NOTE_ANNOTATIONS_DIR}/`)) return false;
  if (hasUnsafeOrOtherProtectedSegment(clean)) return false;
  if (isAnnotationInkJsonPath(clean)) return false;
  const tail = clean.slice(NOTE_ANNOTATIONS_DIR.length + 1);
  if (!tail.endsWith('.json') || tail.length <= 5) return false;
  return true;
}

/**
 * True when `relPath` is either a `.annotations/<note>.json` sidecar or a
 * `.annotations/<note>.ink/<id>.json` ink stroke file.
 */
export function isAnnotationSidecarOrInkPath(relPath: string): boolean {
  return isAnnotationSidecarJsonPath(relPath) || isAnnotationInkJsonPath(relPath);
}

/**
 * Extracts `<noteRelPath>` from `.annotations/<noteRelPath>.json` or
 * `.annotations/<noteRelPath>.ink/<id>.json`, or `null` if not a sidecar/ink path.
 */
export function noteRelPathFromSidecarPath(relPath: string): string | null {
  const clean = normalizePosixRelPath(relPath);
  if (!clean.startsWith(`${NOTE_ANNOTATIONS_DIR}/`)) return null;
  if (hasUnsafeOrOtherProtectedSegment(clean)) return null;
  const tail = clean.slice(NOTE_ANNOTATIONS_DIR.length + 1);
  if (isAnnotationInkJsonPath(clean)) {
    const slashIdx = tail.lastIndexOf('/');
    const parent = tail.slice(0, slashIdx);
    const notePath = parent.slice(0, -'.ink'.length);
    return notePath.length > 0 ? notePath : null;
  }
  if (isAnnotationSidecarJsonPath(clean)) {
    const notePath = tail.slice(0, -'.json'.length);
    return notePath.length > 0 ? notePath : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Ink schemas & validation (PA-285: stored in `.annotations/<note>.ink/<id>.json`)

const INK_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const INK_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

export const NoteAnnotationInkPoint = z.tuple([
  z.number().finite().min(-1).max(2),
  z.number().finite().min(-1).max(2),
  z.number().finite().min(0).max(2),
]);
export type NoteAnnotationInkPoint = z.infer<typeof NoteAnnotationInkPoint>;

export const NoteAnnotationInkStroke = z
  .object({
    id: z.string().regex(INK_ID_RE, 'stroke id must be 1..80 safe characters'),
    tool: NoteAnnotationInkTool,
    color: z.string().regex(INK_COLOR_RE, 'stroke color must be a hex color'),
    width: z.number().finite().gt(0).max(128),
    opacity: z.number().finite().gt(0).max(1),
    points: z.array(NoteAnnotationInkPoint).min(1).max(MAX_INK_POINTS_PER_STROKE),
  })
  .strict();
export type NoteAnnotationInkStroke = z.infer<typeof NoteAnnotationInkStroke>;

export const NoteAnnotationInkData = z
  .object({
    version: z.literal(1),
    mode: NoteAnnotationInkMode,
    refWidth: z.number().finite().gt(0).max(MAX_INK_REF_DIM),
    refHeight: z.number().finite().gt(0).max(MAX_INK_REF_DIM),
    strokes: z.array(NoteAnnotationInkStroke).max(MAX_INK_STROKES),
    updatedAt: z.string().datetime().optional(),
  })
  .strict();
export type NoteAnnotationInkData = z.infer<typeof NoteAnnotationInkData>;

/** Deterministic canonical object for `.annotations/<note>.ink/<id>.json`. */
export function canonicalizeNoteAnnotationInkData(data: NoteAnnotationInkData): NoteAnnotationInkData {
  return {
    version: 1,
    mode: data.mode,
    refWidth: data.refWidth,
    refHeight: data.refHeight,
    strokes: data.strokes.map((s) => ({
      id: s.id,
      tool: s.tool,
      color: s.color,
      width: s.width,
      opacity: s.opacity,
      points: s.points.map(([x, y, p]) => [x, y, p] as NoteAnnotationInkPoint),
    })),
    ...(data.updatedAt ? { updatedAt: data.updatedAt } : {}),
  };
}

/**
 * Serializes `.annotations/<note>.ink/<id>.json` as compact canonical JSON +
 * trailing newline so serialized byte size matches `MAX_INK_DATA_BYTES` (100 KB)
 * without 2x indentation inflation on coordinate tuples.
 */
export function serializeAnnotationInkData(data: NoteAnnotationInkData): string {
  return `${JSON.stringify(canonicalizeNoteAnnotationInkData(data))}\n`;
}

export function validateNoteAnnotationInkData(
  raw: unknown,
):
  | { ok: true; value: NoteAnnotationInkData }
  | { ok: false; code: 'bad_request' | 'too_large'; message: string } {
  const parsed = NoteAnnotationInkData.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      code: 'bad_request',
      message: `Invalid inkData (${loc}${issue?.message ?? 'validation failed'})`,
    };
  }
  const canonical = canonicalizeNoteAnnotationInkData(parsed.data);
  const serializedBytes = new TextEncoder().encode(serializeAnnotationInkData(canonical)).byteLength;
  if (serializedBytes > MAX_INK_DATA_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      message: `inkData exceeds maximum size (${MAX_INK_DATA_BYTES} bytes)`,
    };
  }
  return { ok: true, value: canonical };
}

export function validateInkModeForAnchorType(
  mode: NoteAnnotationInkMode,
  anchorType: NoteAnnotationAnchorType,
  targetRef: string | null,
  quoteExact: string,
): { ok: true } | { ok: false; code: 'bad_request'; message: string } {
  if (mode === 'diagram_overlay') {
    if (anchorType !== 'image') {
      return {
        ok: false,
        code: 'bad_request',
        message: "inkData.mode 'diagram_overlay' requires anchorType 'image'",
      };
    }
    if (!targetRef) {
      return {
        ok: false,
        code: 'bad_request',
        message: 'targetRef is required for diagram_overlay ink annotations',
      };
    }
    return { ok: true };
  }
  if (mode === 'prose_overlay') {
    if (anchorType !== 'block') {
      return {
        ok: false,
        code: 'bad_request',
        message: "inkData.mode 'prose_overlay' requires anchorType 'block'",
      };
    }
    if (!targetRef) {
      return {
        ok: false,
        code: 'bad_request',
        message: 'targetRef is required for prose_overlay ink annotations',
      };
    }
    return { ok: true };
  }
  // sketch_card
  if (anchorType === 'image') {
    return {
      ok: false,
      code: 'bad_request',
      message: "inkData.mode 'sketch_card' requires anchorType 'text' or 'block'",
    };
  }
  if (anchorType === 'text' && quoteExact.trim().length === 0) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'quote.exact is required for text-anchored sketch_card ink annotations',
    };
  }
  if (anchorType === 'block' && !targetRef) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'targetRef is required for block-anchored sketch_card ink annotations',
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Core Annotation & Sidecar schemas

export const NoteAnnotationQuote = z.object({
  exact: z.string().max(MAX_ANNOTATION_QUOTE_EXACT_CHARS),
  prefix: z.string().max(MAX_ANNOTATION_QUOTE_CONTEXT_CHARS),
  suffix: z.string().max(MAX_ANNOTATION_QUOTE_CONTEXT_CHARS),
});
export type NoteAnnotationQuote = z.infer<typeof NoteAnnotationQuote>;

/**
 * PA-284 (Notes Annotations 4/5): Anchored Read-mode selection provenance
 * captured when sending a prompt with note-selection context (Ask AI → Annotate).
 * Persisted as optional planner-only metadata on `UserPromptEvent` (never sent
 * to the LLM) and held in live tab state for coding-agent sessions.
 */
export const NoteSelectionAnchor = z
  .object({
    vaultId: z.string().min(1).max(120),
    notePath: z.string().min(1).max(1024),
    noteTitle: z.string().max(300).default(''),
    exact: z.string().min(1).max(MAX_ANNOTATION_QUOTE_EXACT_CHARS),
    prefix: z.string().max(MAX_ANNOTATION_QUOTE_CONTEXT_CHARS).default(''),
    suffix: z.string().max(MAX_ANNOTATION_QUOTE_CONTEXT_CHARS).default(''),
    startOffset: z.number().int().min(0).max(MAX_INT32),
    endOffset: z.number().int().min(0).max(MAX_INT32),
    headingAnchor: z.string().max(MAX_ANNOTATION_HEADING_ANCHOR_CHARS).nullable().default(null),
    headingLabel: z.string().max(MAX_ANNOTATION_HEADING_ANCHOR_CHARS).nullable().default(null),
  })
  .refine((a) => a.endOffset >= a.startOffset, {
    message: 'endOffset must be greater than or equal to startOffset',
    path: ['endOffset'],
  });
export type NoteSelectionAnchor = z.infer<typeof NoteSelectionAnchor>;

export const NoteAnnotation = z
  .object({
    id: NoteAnnotationId,
    kind: NoteAnnotationKind,
    anchorType: NoteAnnotationAnchorType,
    color: NoteAnnotationColor,
    calloutStyle: NoteAnnotationCalloutStyle.nullable(),
    displayMode: NoteAnnotationDisplayMode,
    matchAll: z.boolean(),
    title: z.string().max(MAX_ANNOTATION_TITLE_CHARS).nullable(),
    body: z.string().max(MAX_ANNOTATION_BODY_CHARS),
    quote: NoteAnnotationQuote,
    startOffset: z.number().int().min(0).max(MAX_INT32),
    endOffset: z.number().int().min(0).max(MAX_INT32),
    headingAnchor: z.string().max(MAX_ANNOTATION_HEADING_ANCHOR_CHARS).nullable(),
    targetRef: z.string().max(MAX_ANNOTATION_TARGET_REF_CHARS).nullable(),
    source: NoteAnnotationSource,
    chatId: z.string().max(MAX_ANNOTATION_CHAT_ID_CHARS).nullable().optional(),
    aiModel: z.string().max(MAX_ANNOTATION_AI_MODEL_CHARS).nullable().optional(),
    createdAt: z.string().min(1).max(64),
    updatedAt: z.string().min(1).max(64),
    deleted: z.boolean().optional(),
    /**
     * PA-285: Hydrated from `.annotations/<note>.ink/<id>.json` on API read/write;
     * stripped by `canonicalizeNoteAnnotation` so `.annotations/<note>.json` keeps
     * metadata only and sidecar diffs stay small.
     */
    inkData: NoteAnnotationInkData.nullable().optional(),
  })
  .superRefine((ann, ctx) => {
    if (ann.endOffset < ann.startOffset) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endOffset'],
        message: 'endOffset must be greater than or equal to startOffset',
      });
    }
    if (ann.deleted === true) return;
    if (ann.anchorType === 'text' && ann.quote.exact.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['quote', 'exact'],
        message: 'quote.exact must be 1..4000 non-whitespace characters for text anchors',
      });
    }
    if ((ann.kind === 'remark' || ann.kind === 'callout') && ann.body.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['body'],
        message: `body is required for ${ann.kind} annotations`,
      });
    }
  });
export type NoteAnnotation = z.infer<typeof NoteAnnotation>;

export const NoteAnnotationSidecar = z.object({
  version: z.literal(NOTE_ANNOTATIONS_SCHEMA_VERSION),
  note: z.string().min(1).max(1024),
  annotations: z.array(NoteAnnotation),
});
export type NoteAnnotationSidecar = z.infer<typeof NoteAnnotationSidecar>;

// ---------------------------------------------------------------------------
// API Request & Response schemas

export const CreateNoteAnnotationRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  /** SHA-256 of current sidecar on disk, or `null` when creating the first annotation on a note. */
  baseVersion: z.string().trim().min(8).max(128).nullable(),
  kind: NoteAnnotationKind.optional(),
  anchorType: NoteAnnotationAnchorType.optional(),
  color: NoteAnnotationColor.optional(),
  calloutStyle: NoteAnnotationCalloutStyle.nullable().optional(),
  displayMode: NoteAnnotationDisplayMode.optional(),
  matchAll: z.boolean().optional(),
  title: z.string().nullable().optional(),
  body: z.string().optional(),
  quote: z
    .object({
      exact: z.string().optional(),
      prefix: z.string().optional(),
      suffix: z.string().optional(),
    })
    .optional(),
  startOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  endOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  headingAnchor: z.string().nullable().optional(),
  targetRef: z.string().nullable().optional(),
  source: NoteAnnotationSource.optional(),
  chatId: z.string().nullable().optional(),
  aiModel: z.string().nullable().optional(),
  inkData: NoteAnnotationInkData.nullable().optional(),
});
export type CreateNoteAnnotationRequest = z.infer<typeof CreateNoteAnnotationRequest>;

export const UpdateNoteAnnotationRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  /** Required SHA-256 of current sidecar on disk; stale writes return 409 version_conflict. */
  baseVersion: z.string().trim().min(8).max(128),
  kind: NoteAnnotationKind.optional(),
  color: NoteAnnotationColor.optional(),
  calloutStyle: NoteAnnotationCalloutStyle.nullable().optional(),
  displayMode: NoteAnnotationDisplayMode.optional(),
  matchAll: z.boolean().optional(),
  title: z.string().nullable().optional(),
  body: z.string().optional(),
  /** Optional anchor fields for re-attaching an unanchored annotation to a new selection. */
  quote: z
    .object({
      exact: z.string().optional(),
      prefix: z.string().optional(),
      suffix: z.string().optional(),
    })
    .optional(),
  startOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  endOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  headingAnchor: z.string().nullable().optional(),
  inkData: NoteAnnotationInkData.optional(),
});
export type UpdateNoteAnnotationRequest = z.infer<typeof UpdateNoteAnnotationRequest>;

/**
 * PA-283 (Notes Annotations 3/5): Single anchor update entry inside a batched
 * `PATCH /api/notes/vaults/:id/annotations` write-back after editor edits.
 */
export const BatchNoteAnnotationAnchorPatchItem = z.object({
  id: NoteAnnotationId,
  quote: z
    .object({
      exact: z.string().optional(),
      prefix: z.string().optional(),
      suffix: z.string().optional(),
    })
    .optional(),
  startOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  endOffset: z.number().int().min(0).max(MAX_INT32).optional(),
  headingAnchor: z.string().nullable().optional(),
});
export type BatchNoteAnnotationAnchorPatchItem = z.infer<typeof BatchNoteAnnotationAnchorPatchItem>;

export const BatchUpdateNoteAnnotationsRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  /** Required SHA-256 of current sidecar on disk; stale writes return 409 version_conflict. */
  baseVersion: z.string().trim().min(8).max(128),
  updates: z.array(BatchNoteAnnotationAnchorPatchItem).min(1).max(MAX_ANNOTATIONS_PER_NOTE),
});
export type BatchUpdateNoteAnnotationsRequest = z.infer<typeof BatchUpdateNoteAnnotationsRequest>;

export const DeleteNoteAnnotationRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  baseVersion: z.string().trim().min(8).max(128),
});
export type DeleteNoteAnnotationRequest = z.infer<typeof DeleteNoteAnnotationRequest>;

export const NoteAnnotationSidecarState = z.enum(['ok', 'invalid']);
export type NoteAnnotationSidecarState = z.infer<typeof NoteAnnotationSidecarState>;

export const NoteAnnotationsListResponse = z.object({
  path: z.string(),
  annotations: z.array(NoteAnnotation),
  /** Current SHA-256 of the sidecar file on disk, or `null` if no sidecar exists yet. */
  version: z.string().nullable(),
  state: NoteAnnotationSidecarState,
  error: z.string().optional(),
});
export type NoteAnnotationsListResponse = z.infer<typeof NoteAnnotationsListResponse>;

export const NoteAnnotationIndexItem = z.object({
  vaultId: z.string(),
  notePath: z.string(),
  id: NoteAnnotationId,
  kind: NoteAnnotationKind,
  color: NoteAnnotationColor,
  calloutStyle: NoteAnnotationCalloutStyle.nullable(),
  title: z.string().nullable(),
  quoteExcerpt: z.string(),
  updatedAt: z.string(),
});
export type NoteAnnotationIndexItem = z.infer<typeof NoteAnnotationIndexItem>;

export const NoteAnnotationsAllResponse = z.object({
  annotations: z.array(NoteAnnotationIndexItem),
});
export type NoteAnnotationsAllResponse = z.infer<typeof NoteAnnotationsAllResponse>;

export const NoteAnnotationMutationResponse = z.object({
  annotation: NoteAnnotation,
  version: z.string(),
});
export type NoteAnnotationMutationResponse = z.infer<typeof NoteAnnotationMutationResponse>;

export const NoteAnnotationsBatchMutationResponse = z.object({
  annotations: z.array(NoteAnnotation),
  updatedIds: z.array(NoteAnnotationId),
  version: z.string(),
});
export type NoteAnnotationsBatchMutationResponse = z.infer<
  typeof NoteAnnotationsBatchMutationResponse
>;

export const NoteAnnotationDeleteResponse = z.object({
  ok: z.literal(true),
  id: NoteAnnotationId,
  version: z.string(),
});
export type NoteAnnotationDeleteResponse = z.infer<typeof NoteAnnotationDeleteResponse>;

// ---------------------------------------------------------------------------
// IQB-identical validation & coercion helpers

export function isAnnotationKind(value: unknown): value is NoteAnnotationKind {
  return typeof value === 'string' && (ANNOTATION_KINDS as readonly string[]).includes(value);
}

export function isPhase1AnnotationKind(value: unknown): value is Phase1NoteAnnotationKind {
  return typeof value === 'string' && (PHASE1_ANNOTATION_KINDS as readonly string[]).includes(value);
}

export function isAnnotationColor(value: unknown): value is NoteAnnotationColor {
  return typeof value === 'string' && (ANNOTATION_COLORS as readonly string[]).includes(value);
}

export function isAnnotationCalloutStyle(value: unknown): value is NoteAnnotationCalloutStyle {
  return typeof value === 'string' && (ANNOTATION_CALLOUT_STYLES as readonly string[]).includes(value);
}

export function isAnnotationDisplayMode(value: unknown): value is NoteAnnotationDisplayMode {
  return typeof value === 'string' && (ANNOTATION_DISPLAY_MODES as readonly string[]).includes(value);
}

export function isAnnotationAnchorType(value: unknown): value is NoteAnnotationAnchorType {
  return typeof value === 'string' && (ANNOTATION_ANCHOR_TYPES as readonly string[]).includes(value);
}

export function isAnnotationSource(value: unknown): value is NoteAnnotationSource {
  return typeof value === 'string' && (ANNOTATION_SOURCES as readonly string[]).includes(value);
}

export type AnnotationNormalizationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'bad_request' | 'unsupported_kind' | 'too_large'; message: string };

function normalizeOptionalTrimmed(
  value: unknown,
  fieldName: string,
  maxChars: number,
): AnnotationNormalizationResult<string | null> {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string') {
    return { ok: false, code: 'bad_request', message: `${fieldName} must be a string or null` };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > maxChars) {
    return { ok: false, code: 'bad_request', message: `${fieldName} must be ${maxChars} characters or fewer` };
  }
  return { ok: true, value: trimmed };
}

function validateAnnotationBody(
  value: unknown,
  kind: NoteAnnotationKind,
): AnnotationNormalizationResult<string> {
  if (value === null || value === undefined) {
    if (kind === 'remark' || kind === 'callout') {
      return { ok: false, code: 'bad_request', message: `body is required for ${kind} annotations` };
    }
    return { ok: true, value: '' };
  }
  if (typeof value !== 'string') {
    return { ok: false, code: 'bad_request', message: 'body must be a string' };
  }
  if (value.length > MAX_ANNOTATION_BODY_CHARS) {
    return {
      ok: false,
      code: 'bad_request',
      message: `body must be ${MAX_ANNOTATION_BODY_CHARS} characters or fewer`,
    };
  }
  if ((kind === 'remark' || kind === 'callout') && value.trim().length === 0) {
    return { ok: false, code: 'bad_request', message: `body is required for ${kind} annotations` };
  }
  return { ok: true, value };
}

/**
 * Applies IQB IN-105's exact kind-dependent coercions:
 * - `calloutStyle`: defaults to `'definition'` for `callout`; forced `null` for non-callouts.
 * - `displayMode`: `'popover' | 'inline'` for `callout` (and `ink`); forced `'popover'` for `highlight` and `remark`.
 * - `matchAll`: only enabled for single-line `callout` text quotes of length 2..80 chars.
 */
export function resolveAnnotationKindDependentFields(opts: {
  kind: NoteAnnotationKind;
  anchorType: NoteAnnotationAnchorType;
  quoteExact: string;
  rawCalloutStyle: unknown;
  rawDisplayMode: unknown;
  rawMatchAll: unknown;
}): AnnotationNormalizationResult<{
  calloutStyle: NoteAnnotationCalloutStyle | null;
  displayMode: NoteAnnotationDisplayMode;
  matchAll: boolean;
}> {
  const { kind, anchorType, quoteExact, rawCalloutStyle, rawDisplayMode, rawMatchAll } = opts;

  let calloutStyle: NoteAnnotationCalloutStyle | null = null;
  if (kind === 'callout') {
    if (rawCalloutStyle === undefined || rawCalloutStyle === null) {
      calloutStyle = 'definition';
    } else if (isAnnotationCalloutStyle(rawCalloutStyle)) {
      calloutStyle = rawCalloutStyle;
    } else {
      return {
        ok: false,
        code: 'bad_request',
        message: `calloutStyle must be one of ${ANNOTATION_CALLOUT_STYLES.join(', ')}`,
      };
    }
  }

  let displayMode: NoteAnnotationDisplayMode = 'popover';
  if (kind === 'callout' || kind === 'ink') {
    if (rawDisplayMode === undefined || rawDisplayMode === null) {
      displayMode = 'popover';
    } else if (isAnnotationDisplayMode(rawDisplayMode)) {
      displayMode = rawDisplayMode;
    } else {
      return {
        ok: false,
        code: 'bad_request',
        message: "displayMode must be 'popover' or 'inline'",
      };
    }
  } else if (rawDisplayMode !== undefined && rawDisplayMode !== null && !isAnnotationDisplayMode(rawDisplayMode)) {
    return {
      ok: false,
      code: 'bad_request',
      message: "displayMode must be 'popover' or 'inline'",
    };
  }

  let requestedMatchAll = false;
  if (rawMatchAll !== undefined && rawMatchAll !== null) {
    if (typeof rawMatchAll !== 'boolean') {
      return { ok: false, code: 'bad_request', message: 'matchAll must be a boolean' };
    }
    requestedMatchAll = rawMatchAll;
  }

  const eligibleForMatchAll =
    kind === 'callout' &&
    anchorType === 'text' &&
    quoteExact.length >= MIN_ANNOTATION_MATCH_ALL_CHARS &&
    quoteExact.length <= MAX_ANNOTATION_MATCH_ALL_CHARS &&
    !/[\r\n]/.test(quoteExact);

  return {
    ok: true,
    value: {
      calloutStyle,
      displayMode,
      matchAll: requestedMatchAll && eligibleForMatchAll,
    },
  };
}

export interface NormalizedCreateAnnotationFields {
  kind: NoteAnnotationKind;
  anchorType: NoteAnnotationAnchorType;
  color: NoteAnnotationColor;
  calloutStyle: NoteAnnotationCalloutStyle | null;
  displayMode: NoteAnnotationDisplayMode;
  matchAll: boolean;
  title: string | null;
  body: string;
  quote: NoteAnnotationQuote;
  startOffset: number;
  endOffset: number;
  headingAnchor: string | null;
  targetRef: string | null;
  source: NoteAnnotationSource;
  chatId: string | null;
  aiModel: string | null;
  inkData: NoteAnnotationInkData | null;
}

export function normalizeCreateNoteAnnotationInput(
  input: Omit<CreateNoteAnnotationRequest, 'path' | 'baseVersion'>,
  opts?: { allowInk?: boolean },
): AnnotationNormalizationResult<NormalizedCreateAnnotationFields> {
  const rawKind = input.kind ?? 'highlight';
  if (!isAnnotationKind(rawKind)) {
    return {
      ok: false,
      code: 'bad_request',
      message: `kind must be one of ${ANNOTATION_KINDS.join(', ')}`,
    };
  }
  if (rawKind === 'ink' && opts?.allowInk !== true) {
    return {
      ok: false,
      code: 'unsupported_kind',
      message: 'Ink annotations are not yet supported by the API.',
    };
  }
  const kind: NoteAnnotationKind = rawKind;

  const rawAnchorType = input.anchorType ?? 'text';
  if (!isAnnotationAnchorType(rawAnchorType)) {
    return {
      ok: false,
      code: 'bad_request',
      message: `anchorType must be one of ${ANNOTATION_ANCHOR_TYPES.join(', ')}`,
    };
  }
  if (kind !== 'ink' && rawAnchorType !== 'text') {
    return { ok: false, code: 'bad_request', message: "anchorType must be 'text'" };
  }
  const anchorType: NoteAnnotationAnchorType = rawAnchorType;

  const rawColor = input.color ?? 'yellow';
  if (!isAnnotationColor(rawColor)) {
    return {
      ok: false,
      code: 'bad_request',
      message: `color must be one of ${ANNOTATION_COLORS.join(', ')}`,
    };
  }

  const targetRefRes = normalizeOptionalTrimmed(input.targetRef, 'targetRef', MAX_ANNOTATION_TARGET_REF_CHARS);
  if (!targetRefRes.ok) return targetRefRes;
  if (kind === 'ink' && (anchorType === 'image' || anchorType === 'block') && !targetRefRes.value) {
    return {
      ok: false,
      code: 'bad_request',
      message: `targetRef is required for ${anchorType} ink annotations`,
    };
  }

  let quoteExact = '';
  const rawExact = input.quote?.exact;
  if (anchorType === 'text') {
    if (typeof rawExact !== 'string') {
      return { ok: false, code: 'bad_request', message: 'quote.exact is required' };
    }
    quoteExact = rawExact;
    if (
      quoteExact.length < 1 ||
      quoteExact.length > MAX_ANNOTATION_QUOTE_EXACT_CHARS ||
      quoteExact.trim().length === 0
    ) {
      return {
        ok: false,
        code: 'bad_request',
        message: `quote.exact must be 1..${MAX_ANNOTATION_QUOTE_EXACT_CHARS} non-whitespace characters`,
      };
    }
  } else if (rawExact !== undefined && rawExact !== null) {
    if (typeof rawExact !== 'string') {
      return { ok: false, code: 'bad_request', message: 'quote.exact must be a string' };
    }
    if (rawExact.length > MAX_ANNOTATION_QUOTE_EXACT_CHARS) {
      return {
        ok: false,
        code: 'bad_request',
        message: `quote.exact must be ${MAX_ANNOTATION_QUOTE_EXACT_CHARS} characters or fewer`,
      };
    }
    quoteExact = rawExact;
  }

  let quotePrefix = '';
  if (input.quote?.prefix !== undefined && input.quote.prefix !== null) {
    if (typeof input.quote.prefix !== 'string') {
      return { ok: false, code: 'bad_request', message: 'quote.prefix must be a string' };
    }
    if (input.quote.prefix.length > MAX_ANNOTATION_QUOTE_CONTEXT_CHARS) {
      return {
        ok: false,
        code: 'bad_request',
        message: `quote.prefix must be ${MAX_ANNOTATION_QUOTE_CONTEXT_CHARS} characters or fewer`,
      };
    }
    quotePrefix = input.quote.prefix;
  }

  let quoteSuffix = '';
  if (input.quote?.suffix !== undefined && input.quote.suffix !== null) {
    if (typeof input.quote.suffix !== 'string') {
      return { ok: false, code: 'bad_request', message: 'quote.suffix must be a string' };
    }
    if (input.quote.suffix.length > MAX_ANNOTATION_QUOTE_CONTEXT_CHARS) {
      return {
        ok: false,
        code: 'bad_request',
        message: `quote.suffix must be ${MAX_ANNOTATION_QUOTE_CONTEXT_CHARS} characters or fewer`,
      };
    }
    quoteSuffix = input.quote.suffix;
  }

  const startOffset =
    input.startOffset === undefined || input.startOffset === null ? 0 : input.startOffset;
  if (!Number.isInteger(startOffset) || startOffset < 0 || startOffset > MAX_INT32) {
    return { ok: false, code: 'bad_request', message: 'startOffset must be a non-negative integer' };
  }
  const endOffset =
    input.endOffset === undefined || input.endOffset === null
      ? startOffset + quoteExact.length
      : input.endOffset;
  if (!Number.isInteger(endOffset) || endOffset < 0 || endOffset > MAX_INT32) {
    return { ok: false, code: 'bad_request', message: 'endOffset must be a non-negative integer' };
  }
  if (endOffset < startOffset) {
    return { ok: false, code: 'bad_request', message: 'endOffset must be greater than or equal to startOffset' };
  }

  const headingAnchorRes = normalizeOptionalTrimmed(
    input.headingAnchor,
    'headingAnchor',
    MAX_ANNOTATION_HEADING_ANCHOR_CHARS,
  );
  if (!headingAnchorRes.ok) return headingAnchorRes;

  const titleRes = normalizeOptionalTrimmed(input.title, 'title', MAX_ANNOTATION_TITLE_CHARS);
  if (!titleRes.ok) return titleRes;

  const bodyRes = validateAnnotationBody(input.body, kind);
  if (!bodyRes.ok) return bodyRes;

  const kindFieldsRes = resolveAnnotationKindDependentFields({
    kind,
    anchorType,
    quoteExact,
    rawCalloutStyle: input.calloutStyle,
    rawDisplayMode: input.displayMode,
    rawMatchAll: input.matchAll,
  });
  if (!kindFieldsRes.ok) return kindFieldsRes;

  const rawSource = input.source ?? 'user';
  if (!isAnnotationSource(rawSource)) {
    return {
      ok: false,
      code: 'bad_request',
      message: `source must be one of ${ANNOTATION_SOURCES.join(', ')}`,
    };
  }

  const chatIdRes = normalizeOptionalTrimmed(input.chatId, 'chatId', MAX_ANNOTATION_CHAT_ID_CHARS);
  if (!chatIdRes.ok) return chatIdRes;

  const aiModelRes = normalizeOptionalTrimmed(input.aiModel, 'aiModel', MAX_ANNOTATION_AI_MODEL_CHARS);
  if (!aiModelRes.ok) return aiModelRes;

  let validatedInkData: NoteAnnotationInkData | null = null;
  let effectiveDisplayMode = kindFieldsRes.value.displayMode;
  if (kind === 'ink') {
    if (input.inkData === undefined || input.inkData === null) {
      return { ok: false, code: 'bad_request', message: 'inkData is required for ink annotations' };
    }
    const inkRes = validateNoteAnnotationInkData(input.inkData);
    if (!inkRes.ok) return inkRes;
    const compat = validateInkModeForAnchorType(inkRes.value.mode, anchorType, targetRefRes.value, quoteExact);
    if (!compat.ok) return compat;
    validatedInkData = inkRes.value;
    effectiveDisplayMode = inkRes.value.mode === 'sketch_card' ? 'inline' : 'popover';
  } else if (input.inkData !== undefined && input.inkData !== null) {
    return { ok: false, code: 'bad_request', message: 'inkData is only allowed for ink annotations' };
  }

  return {
    ok: true,
    value: {
      kind,
      anchorType,
      color: rawColor,
      calloutStyle: kindFieldsRes.value.calloutStyle,
      displayMode: effectiveDisplayMode,
      matchAll: kindFieldsRes.value.matchAll,
      title: titleRes.value,
      body: bodyRes.value,
      quote: {
        exact: quoteExact,
        prefix: quotePrefix,
        suffix: quoteSuffix,
      },
      startOffset,
      endOffset,
      headingAnchor: headingAnchorRes.value,
      targetRef: targetRefRes.value,
      source: rawSource,
      chatId: chatIdRes.value,
      aiModel: aiModelRes.value,
      inkData: validatedInkData,
    },
  };
}

export function normalizeUpdateNoteAnnotationInput(
  existing: NoteAnnotation,
  patch: Omit<UpdateNoteAnnotationRequest, 'path' | 'baseVersion'>,
  opts?: { allowInk?: boolean; existingInkMode?: NoteAnnotationInkMode | null },
): AnnotationNormalizationResult<NoteAnnotation> {
  const has = (k: keyof typeof patch) => Object.prototype.hasOwnProperty.call(patch, k);

  let nextKind: NoteAnnotationKind = existing.kind;
  if (has('kind') && patch.kind !== undefined) {
    if (!isAnnotationKind(patch.kind)) {
      return {
        ok: false,
        code: 'bad_request',
        message: `kind must be one of ${ANNOTATION_KINDS.join(', ')}`,
      };
    }
    if (patch.kind === 'ink' && opts?.allowInk !== true) {
      return {
        ok: false,
        code: 'unsupported_kind',
        message: 'Ink annotations are not yet supported by the API.',
      };
    }
    if ((existing.kind === 'ink' || patch.kind === 'ink') && patch.kind !== existing.kind) {
      return {
        ok: false,
        code: 'bad_request',
        message: 'Cannot convert between ink and text annotations',
      };
    }
    nextKind = patch.kind;
  }

  let nextColor: NoteAnnotationColor = existing.color;
  if (has('color') && patch.color !== undefined) {
    if (!isAnnotationColor(patch.color)) {
      return {
        ok: false,
        code: 'bad_request',
        message: `color must be one of ${ANNOTATION_COLORS.join(', ')}`,
      };
    }
    nextColor = patch.color;
  }

  let nextTitle: string | null = existing.title;
  if (has('title')) {
    const titleRes = normalizeOptionalTrimmed(patch.title, 'title', MAX_ANNOTATION_TITLE_CHARS);
    if (!titleRes.ok) return titleRes;
    nextTitle = titleRes.value;
  }

  const rawBody = has('body') ? patch.body : existing.body;
  const bodyRes = validateAnnotationBody(rawBody, nextKind);
  if (!bodyRes.ok) return bodyRes;

  let nextQuoteExact = existing.quote.exact;
  let nextQuotePrefix = existing.quote.prefix;
  let nextQuoteSuffix = existing.quote.suffix;
  if (has('quote') && patch.quote !== undefined) {
    if (patch.quote.exact !== undefined) {
      if (typeof patch.quote.exact !== 'string') {
        return { ok: false, code: 'bad_request', message: 'quote.exact must be a string' };
      }
      if (
        existing.anchorType === 'text' &&
        (patch.quote.exact.length < 1 ||
          patch.quote.exact.length > MAX_ANNOTATION_QUOTE_EXACT_CHARS ||
          patch.quote.exact.trim().length === 0)
      ) {
        return {
          ok: false,
          code: 'bad_request',
          message: `quote.exact must be 1..${MAX_ANNOTATION_QUOTE_EXACT_CHARS} non-whitespace characters`,
        };
      }
      if (patch.quote.exact.length > MAX_ANNOTATION_QUOTE_EXACT_CHARS) {
        return {
          ok: false,
          code: 'bad_request',
          message: `quote.exact must be ${MAX_ANNOTATION_QUOTE_EXACT_CHARS} characters or fewer`,
        };
      }
      nextQuoteExact = patch.quote.exact;
    }
    if (patch.quote.prefix !== undefined) {
      if (typeof patch.quote.prefix !== 'string') {
        return { ok: false, code: 'bad_request', message: 'quote.prefix must be a string' };
      }
      if (patch.quote.prefix.length > MAX_ANNOTATION_QUOTE_CONTEXT_CHARS) {
        return {
          ok: false,
          code: 'bad_request',
          message: `quote.prefix must be ${MAX_ANNOTATION_QUOTE_CONTEXT_CHARS} characters or fewer`,
        };
      }
      nextQuotePrefix = patch.quote.prefix;
    }
    if (patch.quote.suffix !== undefined) {
      if (typeof patch.quote.suffix !== 'string') {
        return { ok: false, code: 'bad_request', message: 'quote.suffix must be a string' };
      }
      if (patch.quote.suffix.length > MAX_ANNOTATION_QUOTE_CONTEXT_CHARS) {
        return {
          ok: false,
          code: 'bad_request',
          message: `quote.suffix must be ${MAX_ANNOTATION_QUOTE_CONTEXT_CHARS} characters or fewer`,
        };
      }
      nextQuoteSuffix = patch.quote.suffix;
    }
  }

  const nextStartOffset =
    has('startOffset') && patch.startOffset !== undefined ? patch.startOffset : existing.startOffset;
  if (!Number.isInteger(nextStartOffset) || nextStartOffset < 0 || nextStartOffset > MAX_INT32) {
    return { ok: false, code: 'bad_request', message: 'startOffset must be a non-negative integer' };
  }
  const nextEndOffset =
    has('endOffset') && patch.endOffset !== undefined ? patch.endOffset : existing.endOffset;
  if (!Number.isInteger(nextEndOffset) || nextEndOffset < 0 || nextEndOffset > MAX_INT32) {
    return { ok: false, code: 'bad_request', message: 'endOffset must be a non-negative integer' };
  }
  if (nextEndOffset < nextStartOffset) {
    return {
      ok: false,
      code: 'bad_request',
      message: 'endOffset must be greater than or equal to startOffset',
    };
  }

  let nextHeadingAnchor: string | null = existing.headingAnchor;
  if (has('headingAnchor')) {
    const headingRes = normalizeOptionalTrimmed(
      patch.headingAnchor,
      'headingAnchor',
      MAX_ANNOTATION_HEADING_ANCHOR_CHARS,
    );
    if (!headingRes.ok) return headingRes;
    nextHeadingAnchor = headingRes.value;
  }

  const kindFieldsRes = resolveAnnotationKindDependentFields({
    kind: nextKind,
    anchorType: existing.anchorType,
    quoteExact: nextQuoteExact,
    rawCalloutStyle: has('calloutStyle') ? patch.calloutStyle : existing.calloutStyle,
    rawDisplayMode: has('displayMode') ? patch.displayMode : existing.displayMode,
    rawMatchAll: has('matchAll') ? patch.matchAll : existing.matchAll,
  });
  if (!kindFieldsRes.ok) return kindFieldsRes;

  let nextInkData: NoteAnnotationInkData | undefined;
  let nextDisplayMode = kindFieldsRes.value.displayMode;
  if (has('inkData') && patch.inkData !== undefined) {
    if (nextKind !== 'ink') {
      return { ok: false, code: 'bad_request', message: 'inkData is only allowed for ink annotations' };
    }
    if (opts?.allowInk !== true) {
      return {
        ok: false,
        code: 'unsupported_kind',
        message: 'Ink annotations are not yet supported by the API.',
      };
    }
    const inkRes = validateNoteAnnotationInkData(patch.inkData);
    if (!inkRes.ok) return inkRes;
    const prevMode = opts?.existingInkMode ?? existing.inkData?.mode ?? null;
    if (prevMode && inkRes.value.mode !== prevMode) {
      return {
        ok: false,
        code: 'bad_request',
        message: `Cannot change inkData.mode from '${prevMode}' to '${inkRes.value.mode}'`,
      };
    }
    const compat = validateInkModeForAnchorType(
      inkRes.value.mode,
      existing.anchorType,
      existing.targetRef,
      nextQuoteExact,
    );
    if (!compat.ok) return compat;
    nextInkData = inkRes.value;
    nextDisplayMode = inkRes.value.mode === 'sketch_card' ? 'inline' : 'popover';
  }

  return {
    ok: true,
    value: {
      ...existing,
      kind: nextKind,
      color: nextColor,
      calloutStyle: kindFieldsRes.value.calloutStyle,
      displayMode: nextDisplayMode,
      matchAll: kindFieldsRes.value.matchAll,
      title: nextTitle,
      body: bodyRes.value,
      quote: {
        exact: nextQuoteExact,
        prefix: nextQuotePrefix,
        suffix: nextQuoteSuffix,
      },
      startOffset: nextStartOffset,
      endOffset: nextEndOffset,
      headingAnchor: nextHeadingAnchor,
      ...(nextInkData !== undefined ? { inkData: nextInkData } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Canonical serialization, tombstone compaction, and 3-way sidecar merge

/**
 * Produces a deterministic object with fixed key order so git diffs and merges
 * stay line-local and round-tripping produces byte-identical output.
 */
export function canonicalizeNoteAnnotation(ann: NoteAnnotation): NoteAnnotation {
  const out: NoteAnnotation = {
    id: ann.id,
    kind: ann.kind,
    anchorType: ann.anchorType,
    color: ann.color,
    calloutStyle: ann.calloutStyle,
    displayMode: ann.displayMode,
    matchAll: ann.matchAll,
    title: ann.title,
    body: ann.body,
    quote: {
      exact: ann.quote.exact,
      prefix: ann.quote.prefix,
      suffix: ann.quote.suffix,
    },
    startOffset: ann.startOffset,
    endOffset: ann.endOffset,
    headingAnchor: ann.headingAnchor,
    targetRef: ann.targetRef,
    source: ann.source,
    ...(ann.chatId ? { chatId: ann.chatId } : {}),
    ...(ann.aiModel ? { aiModel: ann.aiModel } : {}),
    createdAt: ann.createdAt,
    updatedAt: ann.updatedAt,
    ...(ann.deleted === true ? { deleted: true } : {}),
  };
  return out;
}

/** Deterministic single-record serialization used for merge tie-breaking. */
export function serializeNoteAnnotation(ann: NoteAnnotation): string {
  return JSON.stringify(canonicalizeNoteAnnotation(ann));
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Serializes a sidecar to 2-space pretty-printed JSON with a trailing newline,
 * annotations sorted by `id` ascending, and stable key order.
 */
export function serializeAnnotationSidecar(sidecar: NoteAnnotationSidecar): string {
  const sorted = [...sidecar.annotations]
    .sort((a, b) => compareAscii(a.id, b.id))
    .map(canonicalizeNoteAnnotation);
  const canonical: NoteAnnotationSidecar = {
    version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
    note: sidecar.note,
    annotations: sorted,
  };
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

/**
 * Removes tombstones (`deleted === true`) whose `updatedAt` is strictly older
 * than `retentionMs` (default 30 days) relative to `nowMs`.
 */
export function compactExpiredAnnotationTombstones(
  annotations: readonly NoteAnnotation[],
  nowMs = Date.now(),
  retentionMs = ANNOTATION_TOMBSTONE_RETENTION_MS,
): NoteAnnotation[] {
  return annotations.filter((ann) => {
    if (ann.deleted !== true) return true;
    const ts = Date.parse(ann.updatedAt);
    if (!Number.isFinite(ts)) return true;
    return nowMs - ts <= retentionMs;
  });
}

/** Builds a bounded single-line quote excerpt for the derived SQLite index. */
export function buildAnnotationQuoteExcerpt(quoteExact: string): string {
  const collapsed = quoteExact.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_ANNOTATION_QUOTE_EXCERPT_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_ANNOTATION_QUOTE_EXCERPT_CHARS - 1)}…`;
}

export function parseAnnotationSidecarJson(
  rawText: string,
): { ok: true; sidecar: NoteAnnotationSidecar } | { ok: false; error: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid annotation sidecar JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    return { ok: false, error: 'Annotation sidecar root must be a JSON object.' };
  }
  const rawVer = (parsedJson as { version?: unknown }).version;
  if (typeof rawVer === 'number' && rawVer > NOTE_ANNOTATIONS_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Annotation sidecar schema version ${rawVer} is newer than supported version ${NOTE_ANNOTATIONS_SCHEMA_VERSION}.`,
    };
  }
  const validated = NoteAnnotationSidecar.safeParse(parsedJson);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const loc = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      error: `Invalid annotation sidecar schema (${loc}${issue?.message ?? 'validation failed'}).`,
    };
  }
  return { ok: true, sidecar: validated.data };
}

function pickNewerAnnotationRecord(a: NoteAnnotation, b: NoteAnnotation): NoteAnnotation {
  const serA = serializeNoteAnnotation(a);
  const serB = serializeNoteAnnotation(b);
  if (serA === serB) return canonicalizeNoteAnnotation(a);

  const timeA = Date.parse(a.updatedAt);
  const timeB = Date.parse(b.updatedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return canonicalizeNoteAnnotation(timeA > timeB ? a : b);
  }
  if (a.updatedAt !== b.updatedAt) {
    return canonicalizeNoteAnnotation(a.updatedAt > b.updatedAt ? a : b);
  }
  // Exact tie: lexicographically larger serialized record wins deterministically.
  return canonicalizeNoteAnnotation(serA >= serB ? a : b);
}

export type SidecarMergeResult =
  | { ok: true; serialized: string; sidecar: NoteAnnotationSidecar }
  | { ok: false; reason: string };

/**
 * PA-281 §5: Deterministic 3-way merge of a note annotation sidecar.
 *
 * Rules:
 * - Parses ours/theirs/base; any invalid JSON or newer schema version fails
 *   immediately so `NotesSyncService` falls back to PA-190's conflict pause.
 * - Delete/modify whole-file conflicts fail safe to conflict pause.
 * - Unions records by ULID `id`; same `id` on both sides -> newer `updatedAt`
 *   wins (exact tie: lexicographically larger canonical serialized record);
 *   tombstone (`deleted: true`) vs edit -> newer `updatedAt` wins.
 * - Enforces live annotation cap (500) and sidecar byte cap (2 MiB).
 */
export function mergeAnnotationSidecars(opts: {
  oursRaw: string | null;
  theirsRaw: string | null;
  baseRaw: string | null;
  noteRelPath: string;
  nowMs?: number;
}): SidecarMergeResult {
  const { oursRaw, theirsRaw, baseRaw, noteRelPath, nowMs } = opts;

  if (oursRaw === null || theirsRaw === null) {
    return { ok: false, reason: 'delete_modify_conflict' };
  }

  const oursParsed = parseAnnotationSidecarJson(oursRaw);
  if (!oursParsed.ok) return { ok: false, reason: `ours: ${oursParsed.error}` };

  const theirsParsed = parseAnnotationSidecarJson(theirsRaw);
  if (!theirsParsed.ok) return { ok: false, reason: `theirs: ${theirsParsed.error}` };

  const baseById = new Map<string, NoteAnnotation>();
  if (baseRaw !== null) {
    const baseParsed = parseAnnotationSidecarJson(baseRaw);
    if (!baseParsed.ok) return { ok: false, reason: `base: ${baseParsed.error}` };
    for (const ann of baseParsed.sidecar.annotations) {
      baseById.set(ann.id, ann);
    }
  }

  const oursById = new Map<string, NoteAnnotation>();
  for (const ann of oursParsed.sidecar.annotations) {
    const prev = oursById.get(ann.id);
    oursById.set(ann.id, prev ? pickNewerAnnotationRecord(prev, ann) : canonicalizeNoteAnnotation(ann));
  }

  const theirsById = new Map<string, NoteAnnotation>();
  for (const ann of theirsParsed.sidecar.annotations) {
    const prev = theirsById.get(ann.id);
    theirsById.set(ann.id, prev ? pickNewerAnnotationRecord(prev, ann) : canonicalizeNoteAnnotation(ann));
  }

  const allIds = new Set<string>([...oursById.keys(), ...theirsById.keys()]);
  const mergedList: NoteAnnotation[] = [];

  for (const id of allIds) {
    const o = oursById.get(id);
    const t = theirsById.get(id);
    if (o && t) {
      mergedList.push(pickNewerAnnotationRecord(o, t));
    } else if (o) {
      // If `base` had an identical tombstone that `theirs` already compacted out, let compaction stand.
      const b = baseById.get(id);
      if (b && b.deleted === true && serializeNoteAnnotation(b) === serializeNoteAnnotation(o)) {
        continue;
      }
      mergedList.push(o);
    } else if (t) {
      const b = baseById.get(id);
      if (b && b.deleted === true && serializeNoteAnnotation(b) === serializeNoteAnnotation(t)) {
        continue;
      }
      mergedList.push(t);
    }
  }

  const compacted = nowMs !== undefined ? compactExpiredAnnotationTombstones(mergedList, nowMs) : mergedList;
  const liveCount = compacted.filter((a) => a.deleted !== true).length;
  if (liveCount > MAX_ANNOTATIONS_PER_NOTE) {
    return {
      ok: false,
      reason: `Merged sidecar exceeds ${MAX_ANNOTATIONS_PER_NOTE} live annotations (${liveCount}).`,
    };
  }

  const sortedCompacted = [...compacted]
    .sort((a, b) => compareAscii(a.id, b.id))
    .map(canonicalizeNoteAnnotation);
  const sidecar: NoteAnnotationSidecar = {
    version: NOTE_ANNOTATIONS_SCHEMA_VERSION,
    note: noteRelPath,
    annotations: sortedCompacted,
  };
  const serialized = serializeAnnotationSidecar(sidecar);
  if (new TextEncoder().encode(serialized).byteLength > MAX_ANNOTATION_SIDECAR_BYTES) {
    return {
      ok: false,
      reason: `Merged sidecar exceeds ${MAX_ANNOTATION_SIDECAR_BYTES} bytes.`,
    };
  }

  return { ok: true, serialized, sidecar };
}

/**
 * Deterministic merge for `.annotations/<note>.ink/<id>.json` ink stroke files:
 * validates both sides against `NoteAnnotationInkData`, picking newer `updatedAt`
 * (tie: lexicographically larger canonical JSON). Invalid JSON falls back to
 * PA-190's conflict pause.
 */
export function mergeAnnotationInkFiles(opts: {
  oursRaw: string | null;
  theirsRaw: string | null;
}): { ok: true; serialized: string } | { ok: false; reason: string } {
  const { oursRaw, theirsRaw } = opts;
  if (oursRaw === null || theirsRaw === null) {
    return { ok: false, reason: 'delete_modify_conflict' };
  }
  let oursJson: unknown;
  let theirsJson: unknown;
  try {
    oursJson = JSON.parse(oursRaw);
  } catch {
    return { ok: false, reason: 'invalid_ours_ink_json' };
  }
  try {
    theirsJson = JSON.parse(theirsRaw);
  } catch {
    return { ok: false, reason: 'invalid_theirs_ink_json' };
  }
  const oursParsed = NoteAnnotationInkData.safeParse(oursJson);
  if (!oursParsed.success) return { ok: false, reason: 'invalid_ours_ink_schema' };
  const theirsParsed = NoteAnnotationInkData.safeParse(theirsJson);
  if (!theirsParsed.success) return { ok: false, reason: 'invalid_theirs_ink_schema' };

  const oursSer = serializeAnnotationInkData(oursParsed.data);
  const theirsSer = serializeAnnotationInkData(theirsParsed.data);
  const timeA = oursParsed.data.updatedAt ? Date.parse(oursParsed.data.updatedAt) : Number.NaN;
  const timeB = theirsParsed.data.updatedAt ? Date.parse(theirsParsed.data.updatedAt) : Number.NaN;

  let winner: string;
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    winner = timeA > timeB ? oursSer : theirsSer;
  } else {
    winner = oursSer >= theirsSer ? oursSer : theirsSer;
  }
  if (new TextEncoder().encode(winner).byteLength > MAX_INK_DATA_BYTES) {
    return { ok: false, reason: 'ink_too_large' };
  }
  return { ok: true, serialized: winner };
}
