import LZString from 'lz-string';
import { z } from 'zod';
import { escapeWindowsReservedFilename } from './filename-safety.js';
import { formatMomentDate, resolveLocalDateParts, type LocalDateOptions } from './notes-daily.js';

/**
 * PA-209 (Notes v2 7): Obsidian Excalidraw plugin (v2.29.4) format parser,
 * serializer, plugin-settings schema, and filename/template helpers.
 *
 * Borrowed plugin format — intentionally carries NO PocketAgent format stamp.
 * Verified against `zsviczian/obsidian-excalidraw-plugin` tag `2.29.4`:
 * - `src/shared/ExcalidrawData.ts`
 * - `src/shared/excalidrawMarkdownParsing.ts`
 * - `src/utils/sceneDataUtils.ts`
 * - `src/core/settingsDefaults.ts`
 * - `src/utils/fileUtils.ts`
 * - `src/constants/constants.ts`
 */

export const EXCALIDRAW_FRONTMATTER_KEY = 'excalidraw-plugin';
export const EXCALIDRAW_EXTENSIONS = ['.excalidraw.md', '.excalidraw'] as const;

/** Raw file size cap on load (5 MiB, matching server `MAX_EDITABLE_NOTE_BYTES`). */
export const MAX_EXCALIDRAW_RAW_BYTES = 5 * 1024 * 1024;
/** Decompressed JSON payload cap (10 MiB) to guard against LZString decompression bombs. */
export const MAX_EXCALIDRAW_DECOMPRESSED_BYTES = 10 * 1024 * 1024;
/** Maximum number of scene elements accepted on load. */
export const MAX_EXCALIDRAW_ELEMENTS = 25_000;
/** Line-wrap chunk length used by `obsidian-excalidraw-plugin` v2.29.4 `compress()`. */
export const EXCALIDRAW_COMPRESS_CHUNK_SIZE = 256;

export const EXCALIDRAW_WARNING_BANNER =
  "==⚠  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. ⚠== You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. For more info check in plugin settings under 'Saving'";

export const EXCALIDRAW_DEFAULT_SOURCE = 'https://excalidraw.com';
export const EXCALIDRAW_MARKDOWN_IMAGE_TOKEN = '<markdown-image>';

// ---- Read-only Obsidian Excalidraw plugin configuration ---------------------

/**
 * Strictly read-only subset of `.obsidian/plugins/obsidian-excalidraw-plugin/data.json`
 * (defaults verified against v2.29.4 `src/core/settingsDefaults.ts`).
 */
export const ObsidianExcalidrawConfig = z.object({
  present: z.boolean(),
  folder: z.string(),
  drawingFilenamePrefix: z.string(),
  drawingFilenameDateTime: z.string(),
  useExcalidrawExtension: z.boolean(),
  compress: z.boolean(),
  compatibilityMode: z.boolean(),
});
export type ObsidianExcalidrawConfig = z.infer<typeof ObsidianExcalidrawConfig>;

export const DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG: ObsidianExcalidrawConfig = {
  present: false,
  folder: 'Excalidraw',
  drawingFilenamePrefix: 'Drawing ',
  drawingFilenameDateTime: 'YYYY-MM-DD HH.mm.ss',
  useExcalidrawExtension: true,
  compress: true,
  compatibilityMode: false,
};

// ---- Scene & Document Types -------------------------------------------------

export type ExcalidrawEncoding = 'compressed-json' | 'json' | 'plain-excalidraw';

export type ExcalidrawElementRecord = Record<string, unknown> & {
  id: string;
  type: string;
  isDeleted?: boolean;
};

export interface ExcalidrawScene {
  type: string;
  version: number;
  source: string;
  elements: ExcalidrawElementRecord[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
  /** Extra top-level keys (e.g. `theme`, `gridStep`, `prevTextMode`) preserved across saves. */
  extraTopLevelKeys?: Record<string, unknown>;
}

export interface ExcalidrawTextElementEntry {
  id: string;
  rawText: string;
}

export type ExcalidrawEmbeddedFileEntry =
  | {
      kind: 'wikilink';
      fileId: string;
      /** Inner target inside `[[...]]` (may include `#^ref` or `#page=N`). */
      target: string;
      /** Raw optional colorMap JSON snippet (e.g. `{"#000":"#fff"}`) preserved verbatim. */
      colorMapRaw?: string;
    }
  | {
      kind: 'hyperlink';
      fileId: string;
      url: string;
    }
  | {
      kind: 'equation';
      fileId: string;
      latex: string;
    }
  | {
      kind: 'markdown-image';
      fileId: string;
      token: string;
    };

export type ExcalidrawParseErrorCode =
  | 'too_large'
  | 'decompressed_too_large'
  | 'too_many_elements'
  | 'missing_drawing'
  | 'corrupt_compression'
  | 'corrupt_json'
  | 'invalid_scene';

export interface ParsedExcalidrawSuccess {
  ok: true;
  format: 'markdown' | 'json';
  encoding: ExcalidrawEncoding;
  lineEnding: '\n' | '\r\n';
  /** Verbatim content before `# Excalidraw Data` (frontmatter, warning, user Markdown). */
  headerPrefix: string;
  /** Verbatim content after the Drawing block's closing `%%` (e.g. trailing newline). */
  trailingSuffix: string;
  /** True when `# Excalidraw Data` was preceded by `%%\n` (so no second `%%` precedes `## Drawing`). */
  textElementsCommentedOut: boolean;
  /** True when `^_dummy!_` was present in `## Text Elements`. */
  hasDummyTextElement: boolean;
  scene: ExcalidrawScene;
  textElements: ExcalidrawTextElementEntry[];
  elementLinks: Record<string, string>;
  embeddedFiles: ExcalidrawEmbeddedFileEntry[];
  rawContent: string;
}

export interface ParsedExcalidrawFailure {
  ok: false;
  errorCode: ExcalidrawParseErrorCode;
  error: string;
}

export type ParsedExcalidrawDocument = ParsedExcalidrawSuccess | ParsedExcalidrawFailure;

export interface ParseExcalidrawOptions {
  filePath?: string | null;
  maxRawBytes?: number;
  maxDecompressedBytes?: number;
  maxElements?: number;
}

// ---- Helpers ----------------------------------------------------------------

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

/** True for `.excalidraw.md` and `.excalidraw` paths (case-insensitive). */
export function isExcalidrawPath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return lower.endsWith('.excalidraw.md') || lower.endsWith('.excalidraw');
}

/** True for plain `.excalidraw` JSON files (not `.excalidraw.md`). */
export function isPlainExcalidrawJsonPath(filePath: string): boolean {
  return filePath.trim().toLowerCase().endsWith('.excalidraw');
}

/**
 * Lightweight check for `excalidraw-plugin:` frontmatter (supports `.md` files
 * created when `useExcalidrawExtension: false` as well as `.excalidraw.md`).
 */
export function hasExcalidrawFrontmatter(content: string): boolean {
  const normalized = content.replace(/^\uFEFF/, '');
  if (!normalized.startsWith('---\n') && !normalized.startsWith('---\r\n')) return false;
  const endMatch = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized.slice(3));
  if (!endMatch) return false;
  const yaml = normalized.slice(3, 3 + endMatch.index);
  return /^\s*excalidraw-plugin\s*:\s*\S+/im.test(yaml);
}

// ---- Compression / Decompression (v2.29.4 sceneDataUtils.ts) ----------------

/**
 * Compresses an Excalidraw scene JSON string using LZString Base64 wrapped into
 * 256-character chunks separated by blank lines (`\n\n`), matching
 * `obsidian-excalidraw-plugin` v2.29.4 `src/utils/sceneDataUtils.ts`.
 */
export function compressExcalidrawJson(jsonString: string): string {
  const compressed = LZString.compressToBase64(jsonString);
  let result = '';
  for (let i = 0; i < compressed.length; i += EXCALIDRAW_COMPRESS_CHUNK_SIZE) {
    result += `${compressed.slice(i, i + EXCALIDRAW_COMPRESS_CHUNK_SIZE)}\n\n`;
  }
  return result.trim();
}

export type ExcalidrawDecompressResult =
  | { ok: true; json: string }
  | { ok: false; errorCode: 'corrupt_compression' | 'decompressed_too_large'; error: string };

/**
 * Strips CR/LF characters and decompresses an LZString Base64 drawing block,
 * enforcing a decompressed byte cap to guard against decompression bombs.
 */
export function decompressExcalidrawJson(
  compressedBlock: string,
  maxDecompressedBytes = MAX_EXCALIDRAW_DECOMPRESSED_BYTES,
): ExcalidrawDecompressResult {
  let cleaned = '';
  for (let i = 0; i < compressedBlock.length; i++) {
    const ch = compressedBlock[i]!;
    if (ch !== '\n' && ch !== '\r') {
      cleaned += ch;
    }
  }
  cleaned = cleaned.trim();
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
    return {
      ok: false,
      errorCode: 'corrupt_compression',
      error: 'Compressed Excalidraw drawing block is empty or contains invalid base64 characters.',
    };
  }

  let decompressed: string | null;
  try {
    decompressed = LZString.decompressFromBase64(cleaned);
  } catch {
    return {
      ok: false,
      errorCode: 'corrupt_compression',
      error: 'Failed to decompress Excalidraw LZString payload.',
    };
  }

  if (typeof decompressed !== 'string' || decompressed.length === 0) {
    return {
      ok: false,
      errorCode: 'corrupt_compression',
      error: 'Compressed Excalidraw drawing block could not be decompressed.',
    };
  }

  if (utf8ByteLength(decompressed) > maxDecompressedBytes) {
    return {
      ok: false,
      errorCode: 'decompressed_too_large',
      error: `Decompressed Excalidraw drawing exceeds maximum allowed size (${Math.round(maxDecompressedBytes / (1024 * 1024))} MiB).`,
    };
  }

  return { ok: true, json: decompressed };
}

// ---- Scene Validation -------------------------------------------------------

const KNOWN_TOP_LEVEL_KEYS = new Set(['type', 'version', 'source', 'elements', 'appState', 'files']);

function parseAndValidateSceneJson(
  jsonText: string,
  maxElements: number,
):
  | { ok: true; scene: ExcalidrawScene }
  | { ok: false; errorCode: 'corrupt_json' | 'invalid_scene' | 'too_many_elements'; error: string } {
  const trimmed = jsonText.trim();
  // Mirror v2.29.4 workaround for trailing characters after final `}`
  const lastBrace = trimmed.lastIndexOf('}');
  const candidate = lastBrace >= 0 ? trimmed.slice(0, lastBrace + 1) : trimmed;

  let raw: unknown;
  try {
    raw = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'corrupt_json',
      error: `Excalidraw drawing JSON is malformed: ${err instanceof Error ? err.message : 'parse error'}.`,
    };
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      errorCode: 'invalid_scene',
      error: 'Excalidraw drawing JSON must be an object.',
    };
  }

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.elements)) {
    return {
      ok: false,
      errorCode: 'invalid_scene',
      error: 'Invalid Excalidraw scene: elements array is missing.',
    };
  }

  if (obj.elements.length > maxElements) {
    return {
      ok: false,
      errorCode: 'too_many_elements',
      error: `Excalidraw drawing has ${obj.elements.length} elements (limit ${maxElements}).`,
    };
  }

  const elements: ExcalidrawElementRecord[] = [];
  for (let i = 0; i < obj.elements.length; i++) {
    const el = obj.elements[i];
    if (!el || typeof el !== 'object' || Array.isArray(el)) {
      return {
        ok: false,
        errorCode: 'invalid_scene',
        error: `Invalid Excalidraw element at index ${i}.`,
      };
    }
    const rec = el as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.type !== 'string') {
      return {
        ok: false,
        errorCode: 'invalid_scene',
        error: `Excalidraw element at index ${i} is missing required id or type.`,
      };
    }
    elements.push(rec as ExcalidrawElementRecord);
  }

  const appState =
    obj.appState && typeof obj.appState === 'object' && !Array.isArray(obj.appState)
      ? ({ ...(obj.appState as Record<string, unknown>) })
      : {};

  const files =
    obj.files && typeof obj.files === 'object' && !Array.isArray(obj.files)
      ? ({ ...(obj.files as Record<string, unknown>) })
      : {};

  const extraTopLevelKeys: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(k)) {
      extraTopLevelKeys[k] = v;
    }
  }

  const scene: ExcalidrawScene = {
    type: typeof obj.type === 'string' ? obj.type : 'excalidraw',
    version: typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 2,
    source: typeof obj.source === 'string' ? obj.source : EXCALIDRAW_DEFAULT_SOURCE,
    elements,
    appState,
    files,
    ...(Object.keys(extraTopLevelKeys).length > 0 ? { extraTopLevelKeys } : {}),
  };

  return { ok: true, scene };
}

// ---- Markdown Structure Parsing (v2.29.4 ExcalidrawData.ts) -----------------

/**
 * Locates the `## Drawing` (or legacy `# Drawing`) fenced code block inside an
 * `.excalidraw.md` file. Handles both `compressed-json` and plain `json`, with
 * or without a trailing `%%` comment terminator and trailing newline.
 */
interface DrawingBlockMatch {
  encoding: 'compressed-json' | 'json';
  payload: string;
  /** Index of the `## Drawing` / `# Drawing` heading (or preceding `\n`). */
  drawingHeadingStart: number;
  /** End index right after the closing ` ``` ` (and closing `\n%%` if present). */
  blockEnd: number;
}

function findDrawingBlock(normalized: string): DrawingBlockMatch | null {
  // Match `## Drawing` or `# Drawing` at start of line, followed by a fenced
  // `compressed-json` or `json` block, and an optional closing `%%` line.
  const re = /(^|\n)(##? Drawing\n[^`]*```(compressed-json|json)\n([\s\S]*?)```(?:\n%%)?)/g;
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return null;

  const leadingLen = lastMatch[1]?.length ?? 0;
  const headingStart = lastMatch.index + leadingLen;
  const fullBlock = lastMatch[2]!;
  const lang = lastMatch[3] as 'compressed-json' | 'json';
  const payload = lastMatch[4] ?? '';

  return {
    encoding: lang,
    payload,
    drawingHeadingStart: headingStart,
    blockEnd: headingStart + fullBlock.length,
  };
}

/**
 * Finds the boundary between the user-editable Markdown header (frontmatter,
 * warning banner, back-of-card notes, `# Markdown Images`) and the managed
 * `# Excalidraw Data` section, following v2.29.4 `getExcalidrawMarkdownHeader`.
 */
function findExcalidrawDataBoundary(beforeDrawing: string): {
  headerPrefix: string;
  dataSection: string;
  textElementsCommentedOut: boolean;
} {
  // Prefer `%%\n# Excalidraw Data` or `# Excalidraw Data` at start of a line.
  const excalDataRe = /(^|\n)((?:%%\n+)?# Excalidraw Data(?:\n|$))/m;
  const mExcal = excalDataRe.exec(beforeDrawing);
  if (mExcal) {
    const start = mExcal.index + (mExcal[1]?.length ?? 0);
    const matched = mExcal[2]!;
    return {
      headerPrefix: beforeDrawing.slice(0, start),
      dataSection: beforeDrawing.slice(start),
      textElementsCommentedOut: matched.startsWith('%%\n'),
    };
  }

  // Fallback for legacy files without `# Excalidraw Data` heading.
  const textElRe = /(^|\n)((?:%%\n+)?##? Text Elements(?:\n|$))/m;
  const mText = textElRe.exec(beforeDrawing);
  if (mText) {
    const start = mText.index + (mText[1]?.length ?? 0);
    const matched = mText[2]!;
    return {
      headerPrefix: beforeDrawing.slice(0, start),
      dataSection: beforeDrawing.slice(start),
      textElementsCommentedOut: matched.startsWith('%%\n'),
    };
  }

  // No `# Excalidraw Data` / `## Text Elements` — strip a standalone `%%\n`
  // immediately preceding `## Drawing` so we don't duplicate `%%` on save.
  const trailingCommentRe = /(?:^|\n)%%\n+$/;
  const mComment = trailingCommentRe.exec(beforeDrawing);
  if (mComment) {
    const cut = mComment.index + (beforeDrawing[mComment.index] === '\n' ? 1 : 0);
    return {
      headerPrefix: beforeDrawing.slice(0, cut),
      dataSection: beforeDrawing.slice(cut),
      textElementsCommentedOut: false,
    };
  }

  return {
    headerPrefix: beforeDrawing,
    dataSection: '',
    textElementsCommentedOut: false,
  };
}

function parseMarkdownDataSections(dataSection: string): {
  textElements: ExcalidrawTextElementEntry[];
  hasDummyTextElement: boolean;
  elementLinks: Record<string, string>;
  embeddedFiles: ExcalidrawEmbeddedFileEntry[];
} {
  const textElements: ExcalidrawTextElementEntry[] = [];
  let hasDummyTextElement = false;
  const elementLinks: Record<string, string> = {};
  const embeddedFiles: ExcalidrawEmbeddedFileEntry[] = [];

  if (!dataSection.trim()) {
    return { textElements, hasDummyTextElement, elementLinks, embeddedFiles };
  }

  // Strip a trailing `%%\n` right before `## Drawing` so it does not pollute the last section.
  const cleaned = dataSection.replace(/\n%%\n*$/, '\n');

  // Split into sections under `# Excalidraw Data`:
  // `## Text Elements`, `## Element Links`, `## Embedded Files` (plus legacy single-# variants).
  const headingRe = /^(##? (?:Text Elements|Element Links|Embedded Files|Embedded files))[ \t]*$/gm;
  const sections: Array<{ name: string; body: string }> = [];
  const matches: Array<{ name: string; start: number; bodyStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(cleaned)) !== null) {
    matches.push({
      name: m[1]!.replace(/^##?\s+/, '').toLowerCase(),
      start: m.index,
      bodyStart: m.index + m[0].length + (cleaned[m.index + m[0].length] === '\n' ? 1 : 0),
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const end = i + 1 < matches.length ? matches[i + 1]!.start : cleaned.length;
    sections.push({ name: cur.name, body: cleaned.slice(cur.bodyStart, end) });
  }

  for (const sec of sections) {
    if (sec.name === 'text elements') {
      let body = sec.body;
      if (/^\n?\^_dummy!_\n/.test(body)) {
        hasDummyTextElement = true;
        body = body.replace(/^\n?\^_dummy!_\n+/, '');
      }
      // Match `<text> ^<id>\n` (supports both 8-char Obsidian IDs and 21-char standard Excalidraw IDs).
      const blockRe = /[ \t]\^([^\s\n]+)(?:\n+|$)/g;
      let pos = 0;
      let tm: RegExpExecArray | null;
      while ((tm = blockRe.exec(body)) !== null) {
        const id = tm[1]!;
        if (id === '_dummy!_') {
          hasDummyTextElement = true;
          pos = tm.index + tm[0].length;
          continue;
        }
        const rawText = body.slice(pos, tm.index);
        textElements.push({ id, rawText });
        pos = tm.index + tm[0].length;
      }
    } else if (sec.name === 'element links') {
      const linkRe = /^([^\s:]+):\s*(.+)$/gm;
      let lm: RegExpExecArray | null;
      while ((lm = linkRe.exec(sec.body)) !== null) {
        const id = lm[1]!.trim();
        const link = lm[2]!.trim();
        if (id && link) {
          elementLinks[id] = link;
        }
      }
    } else if (sec.name === 'embedded files') {
      // Parse equations first (can span multiple lines), then single-line entries.
      const consumedRanges: Array<[number, number]> = [];
      const eqRe = /^([\w-]+):\s*\$\$([\s\S]*?)\$\$[ \t]*(?:\n|$)/gm;
      let em: RegExpExecArray | null;
      while ((em = eqRe.exec(sec.body)) !== null) {
        embeddedFiles.push({
          kind: 'equation',
          fileId: em[1]!,
          latex: em[2]!.trim(),
        });
        consumedRanges.push([em.index, em.index + em[0].length]);
      }

      const isConsumed = (idx: number): boolean =>
        consumedRanges.some(([s, e]) => idx >= s && idx < e);

      const lineRe = /^([\w-]+):\s*(.+)$/gm;
      let fm: RegExpExecArray | null;
      while ((fm = lineRe.exec(sec.body)) !== null) {
        if (isConsumed(fm.index)) continue;
        const fileId = fm[1]!;
        const rest = fm[2]!.trim();

        const wikiMatch = /^!?\[\[([^\]]*)]]\s*(\{[^}]*\})?$/.exec(rest);
        if (wikiMatch) {
          embeddedFiles.push({
            kind: 'wikilink',
            fileId,
            target: wikiMatch[1]!,
            ...(wikiMatch[2] ? { colorMapRaw: wikiMatch[2] } : {}),
          });
          continue;
        }

        if (/^(?:https?|file|ftps?):\/\/\S+$/i.test(rest)) {
          embeddedFiles.push({
            kind: 'hyperlink',
            fileId,
            url: rest,
          });
          continue;
        }

        if (rest === EXCALIDRAW_MARKDOWN_IMAGE_TOKEN || /^<[^>]+>$/.test(rest)) {
          embeddedFiles.push({
            kind: 'markdown-image',
            fileId,
            token: rest,
          });
          continue;
        }
      }
    }
  }

  return { textElements, hasDummyTextElement, elementLinks, embeddedFiles };
}

// ---- Public Parse API -------------------------------------------------------

/**
 * Parses an `.excalidraw.md` (compressed or plain JSON) or plain `.excalidraw`
 * JSON file with strict size caps and corruption checks. Never throws.
 */
export function parseExcalidrawDocument(
  content: string,
  opts: ParseExcalidrawOptions = {},
): ParsedExcalidrawDocument {
  const maxRawBytes = opts.maxRawBytes ?? MAX_EXCALIDRAW_RAW_BYTES;
  const maxDecompressedBytes = opts.maxDecompressedBytes ?? MAX_EXCALIDRAW_DECOMPRESSED_BYTES;
  const maxElements = opts.maxElements ?? MAX_EXCALIDRAW_ELEMENTS;

  const rawBytes = utf8ByteLength(content);
  if (rawBytes > maxRawBytes) {
    return {
      ok: false,
      errorCode: 'too_large',
      error: `Excalidraw file is too large (${Math.round(rawBytes / 1024)} KiB; limit ${Math.round(maxRawBytes / 1024)} KiB).`,
    };
  }

  const lineEnding: '\n' | '\r\n' = content.includes('\r\n') ? '\r\n' : '\n';
  const normalized = lineEnding === '\r\n' ? content.replace(/\r\n/g, '\n') : content;

  const isPlainJsonFile =
    (opts.filePath ? isPlainExcalidrawJsonPath(opts.filePath) : false) ||
    (!hasExcalidrawFrontmatter(normalized) && normalized.trimStart().startsWith('{'));

  if (isPlainJsonFile) {
    const validated = parseAndValidateSceneJson(normalized, maxElements);
    if (!validated.ok) {
      return { ok: false, errorCode: validated.errorCode, error: validated.error };
    }
    const textElements: ExcalidrawTextElementEntry[] = [];
    for (const el of validated.scene.elements) {
      if (el.type === 'text' && !el.isDeleted) {
        const rawText =
          typeof el.rawText === 'string'
            ? el.rawText
            : typeof el.originalText === 'string'
              ? el.originalText
              : typeof el.text === 'string'
                ? el.text
                : '';
        textElements.push({ id: el.id, rawText });
      }
    }
    return {
      ok: true,
      format: 'json',
      encoding: 'plain-excalidraw',
      lineEnding,
      headerPrefix: '',
      trailingSuffix: '',
      textElementsCommentedOut: false,
      hasDummyTextElement: false,
      scene: validated.scene,
      textElements,
      elementLinks: {},
      embeddedFiles: [],
      rawContent: content,
    };
  }

  const drawingMatch = findDrawingBlock(normalized);
  if (!drawingMatch) {
    return {
      ok: false,
      errorCode: 'missing_drawing',
      error: 'Could not find a valid "## Drawing" JSON or compressed-json block in this Excalidraw file.',
    };
  }

  let jsonText: string;
  if (drawingMatch.encoding === 'compressed-json') {
    const decompressed = decompressExcalidrawJson(drawingMatch.payload, maxDecompressedBytes);
    if (!decompressed.ok) {
      return { ok: false, errorCode: decompressed.errorCode, error: decompressed.error };
    }
    jsonText = decompressed.json;
  } else {
    if (utf8ByteLength(drawingMatch.payload) > maxDecompressedBytes) {
      return {
        ok: false,
        errorCode: 'decompressed_too_large',
        error: `Excalidraw drawing JSON exceeds maximum allowed size (${Math.round(maxDecompressedBytes / (1024 * 1024))} MiB).`,
      };
    }
    jsonText = drawingMatch.payload;
  }

  const validated = parseAndValidateSceneJson(jsonText, maxElements);
  if (!validated.ok) {
    return { ok: false, errorCode: validated.errorCode, error: validated.error };
  }

  const beforeDrawing = normalized.slice(0, drawingMatch.drawingHeadingStart);
  const trailingSuffix = normalized.slice(drawingMatch.blockEnd);
  const { headerPrefix, dataSection, textElementsCommentedOut } =
    findExcalidrawDataBoundary(beforeDrawing);
  const parsedSections = parseMarkdownDataSections(dataSection);

  // Sync rawText from `## Text Elements` onto matching text elements (v2.29.4 behavior)
  // without mutating other fields.
  const textById = new Map<string, string>(
    parsedSections.textElements.map((entry) => [entry.id, entry.rawText]),
  );
  for (const el of validated.scene.elements) {
    if (el.type === 'text' && !el.isDeleted) {
      const mdRaw = textById.get(el.id);
      if (mdRaw !== undefined && typeof el.rawText !== 'string') {
        el.rawText = mdRaw;
      }
    }
    const mdLink = parsedSections.elementLinks[el.id];
    if (mdLink !== undefined && !el.link) {
      el.link = mdLink;
    }
  }

  return {
    ok: true,
    format: 'markdown',
    encoding: drawingMatch.encoding,
    lineEnding,
    headerPrefix,
    trailingSuffix,
    textElementsCommentedOut,
    hasDummyTextElement: parsedSections.hasDummyTextElement,
    scene: validated.scene,
    textElements: parsedSections.textElements,
    elementLinks: parsedSections.elementLinks,
    embeddedFiles: parsedSections.embeddedFiles,
    rawContent: content,
  };
}

// ---- Scene Merging (Preserving Unknown Element & AppState Keys) -------------

/**
 * Canonical `appState` keys persisted by Excalidraw's `serializeAsJSON` (plus
 * theme/grid metadata used by Obsidian Excalidraw). Transient UI-only runtime
 * fields (`collaborators`, `selectedElementIds`, `cursorButton`, `width`, etc.)
 * are excluded unless they already existed on the loaded file's `appState`.
 */
export const EXCALIDRAW_PERSISTED_APP_STATE_KEYS = [
  'gridSize',
  'gridStep',
  'gridModeEnabled',
  'viewBackgroundColor',
  'lockedMultiSelections',
  'theme',
] as const;

export interface MergeSceneOptions {
  /** True for `.excalidraw.md` (files live in vault / `## Embedded Files`, not inline). */
  isMarkdownFormat: boolean;
  /** File IDs listed in `## Embedded Files` (omitted from inline `scene.files` in `.excalidraw.md`). */
  embeddedFileIds?: ReadonlySet<string>;
}

/**
 * Merges live Excalidraw canvas state (`nextElements`, `nextAppState`, `nextFiles`)
 * back onto the originally loaded `ExcalidrawScene` while preserving:
 * - Unknown top-level scene keys (`extraTopLevelKeys`)
 * - Unknown element keys (e.g. Obsidian `rawText`, `hasTextLink`, `customData`, future fields)
 * - Unknown `appState` keys that were present in the loaded file
 */
export function mergeExcalidrawSceneForSave(
  originalScene: ExcalidrawScene,
  nextElements: readonly ExcalidrawElementRecord[],
  nextAppState: Readonly<Record<string, unknown>>,
  nextFiles: Readonly<Record<string, unknown>>,
  opts: MergeSceneOptions,
): ExcalidrawScene {
  const originalById = new Map<string, ExcalidrawElementRecord>();
  for (const el of originalScene.elements) {
    originalById.set(el.id, el);
  }

  const mergedElements: ExcalidrawElementRecord[] = [];
  for (const nextEl of nextElements) {
    if (nextEl.isDeleted) continue;
    const orig = originalById.get(nextEl.id);
    if (!orig) {
      mergedElements.push({ ...nextEl });
      continue;
    }

    // Start from original element to preserve any unknown keys dropped by `@excalidraw/excalidraw`.
    const merged: ExcalidrawElementRecord = { ...orig, ...nextEl };

    // For text elements, preserve Obsidian's `rawText` (which may hold wikilink syntax)
    // when the displayed text did not change, and refresh it when the user edited the text.
    if (nextEl.type === 'text') {
      const origText = typeof orig.originalText === 'string' ? orig.originalText : orig.text;
      const nextText = typeof nextEl.originalText === 'string' ? nextEl.originalText : nextEl.text;
      if (origText !== nextText) {
        if (typeof nextText === 'string') {
          merged.rawText = nextText;
        }
      } else if (typeof orig.rawText === 'string') {
        merged.rawText = orig.rawText;
      }
    }

    mergedElements.push(merged);
  }

  // Start from original appState so every unknown key is preserved intact.
  const mergedAppState: Record<string, unknown> = { ...originalScene.appState };
  for (const key of EXCALIDRAW_PERSISTED_APP_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(nextAppState, key) && nextAppState[key] !== undefined) {
      mergedAppState[key] = nextAppState[key];
    }
  }
  // If the original file explicitly persisted additional keys that Excalidraw also updates,
  // refresh those keys only when they are simple JSON primitives (never transient Maps/DOM refs).
  for (const key of Object.keys(originalScene.appState)) {
    if (
      (EXCALIDRAW_PERSISTED_APP_STATE_KEYS as readonly string[]).includes(key) ||
      !Object.prototype.hasOwnProperty.call(nextAppState, key)
    ) {
      continue;
    }
    // Keep original unknown/plugin keys untouched so Excalidraw defaults never clobber them.
  }

  let mergedFiles: Record<string, unknown>;
  if (opts.isMarkdownFormat) {
    // In `.excalidraw.md`, embedded vault images live in `## Embedded Files` and
    // `scene.files` stays empty (v2.29.4 `ExcalidrawData.ts:2066`). Keep any
    // pre-existing inline file entries that are NOT managed in `embeddedFileIds`.
    mergedFiles = {};
    for (const [fid, fval] of Object.entries(originalScene.files)) {
      if (!opts.embeddedFileIds?.has(fid)) {
        mergedFiles[fid] = fval;
      }
    }
  } else {
    // Plain `.excalidraw` JSON stores BinaryFiles inline. Keep only files referenced
    // by active image elements plus any pre-existing unknown file entries.
    const activeImageFileIds = new Set<string>();
    for (const el of mergedElements) {
      if (el.type === 'image' && typeof el.fileId === 'string' && el.fileId) {
        activeImageFileIds.add(el.fileId);
      }
    }
    mergedFiles = {};
    for (const [fid, fval] of Object.entries(nextFiles)) {
      if (activeImageFileIds.has(fid)) {
        mergedFiles[fid] = fval;
      }
    }
    for (const [fid, fval] of Object.entries(originalScene.files)) {
      if (!(fid in mergedFiles) && activeImageFileIds.has(fid)) {
        mergedFiles[fid] = fval;
      }
    }
  }

  return {
    type: originalScene.type,
    version: originalScene.version,
    source: originalScene.source,
    elements: mergedElements,
    appState: mergedAppState,
    files: mergedFiles,
    ...(originalScene.extraTopLevelKeys ? { extraTopLevelKeys: { ...originalScene.extraTopLevelKeys } } : {}),
  };
}

// ---- Serialization (v2.29.4 ExcalidrawData.ts generateMDBase / generateMD) --

export interface SerializeExcalidrawUpdates {
  scene: ExcalidrawScene;
  embeddedFiles?: readonly ExcalidrawEmbeddedFileEntry[];
  /** Override output encoding (defaults to `parsed.encoding` to keep each file's encoding). */
  encoding?: ExcalidrawEncoding;
}

function buildScenePayloadObject(scene: ExcalidrawScene): Record<string, unknown> {
  return {
    ...(scene.extraTopLevelKeys ?? {}),
    type: scene.type,
    version: scene.version,
    source: scene.source,
    elements: scene.elements,
    appState: scene.appState,
    files: scene.files,
  };
}

/**
 * Serializes an updated Excalidraw document back to `.excalidraw.md` (keeping
 * `compressed-json` or `json` encoding, frontmatter, user Markdown sections,
 * and trailing suffix) or plain `.excalidraw` JSON.
 */
export function serializeExcalidrawDocument(
  parsed: ParsedExcalidrawSuccess,
  updates: SerializeExcalidrawUpdates,
): string {
  const encoding = updates.encoding ?? parsed.encoding;
  const sceneObj = buildScenePayloadObject(updates.scene);

  let out: string;
  if (encoding === 'plain-excalidraw') {
    out = `${JSON.stringify(sceneObj, null, 2)}\n`;
  } else {
    const activeElements = updates.scene.elements.filter((el) => !el.isDeleted);
    const activeIds = new Set(activeElements.map((el) => el.id));

    let dataBlock = parsed.textElementsCommentedOut ? '%%\n' : '';
    dataBlock += '# Excalidraw Data\n\n## Text Elements\n';
    if (parsed.hasDummyTextElement) {
      dataBlock += '\n^_dummy!_\n\n';
    }

    const elementLinksToWrite: Array<[string, string]> = [];
    const seenLinkIds = new Set<string>();

    for (const el of activeElements) {
      if (el.type === 'text') {
        const textValue =
          typeof el.rawText === 'string'
            ? el.rawText
            : typeof el.originalText === 'string'
              ? el.originalText
              : typeof el.text === 'string'
                ? el.text
                : '';
        dataBlock += `${textValue} ^${el.id}\n\n`;
        if (typeof el.link === 'string' && el.link.trim()) {
          elementLinksToWrite.push([el.id, el.link.trim()]);
          seenLinkIds.add(el.id);
        }
      } else if (typeof el.link === 'string' && el.link.trim()) {
        elementLinksToWrite.push([el.id, el.link.trim()]);
        seenLinkIds.add(el.id);
      }
    }

    // Preserve any existing element links whose element still exists in the scene.
    for (const [id, link] of Object.entries(parsed.elementLinks)) {
      if (activeIds.has(id) && !seenLinkIds.has(id) && link.trim()) {
        elementLinksToWrite.push([id, link.trim()]);
        seenLinkIds.add(id);
      }
    }

    if (elementLinksToWrite.length > 0) {
      dataBlock += '## Element Links\n';
      for (const [id, link] of elementLinksToWrite) {
        dataBlock += `${id}: ${link}\n\n`;
      }
    }

    const embeddedFiles = updates.embeddedFiles ?? parsed.embeddedFiles;
    if (embeddedFiles.length > 0) {
      dataBlock += '## Embedded Files\n';
      for (const entry of embeddedFiles) {
        if (entry.kind === 'equation') {
          dataBlock += `${entry.fileId}: $$${entry.latex.trim()}$$\n\n`;
        } else if (entry.kind === 'wikilink') {
          const colorMap = entry.colorMapRaw ? ` ${entry.colorMapRaw}` : '';
          dataBlock += `${entry.fileId}: [[${entry.target}]]${colorMap}\n\n`;
        } else if (entry.kind === 'hyperlink') {
          dataBlock += `${entry.fileId}: ${entry.url}\n\n`;
        } else if (entry.kind === 'markdown-image') {
          dataBlock += `${entry.fileId}: ${entry.token}\n\n`;
        }
      }
    }

    const sceneJsonString = JSON.stringify(sceneObj, null, '\t');
    const drawingSection =
      encoding === 'compressed-json'
        ? `## Drawing\n\`\`\`compressed-json\n${compressExcalidrawJson(sceneJsonString)}\n\`\`\`\n%%`
        : `## Drawing\n\`\`\`json\n${sceneJsonString}\n\`\`\`\n%%`;

    dataBlock += (parsed.textElementsCommentedOut ? '' : '%%\n') + drawingSection;

    // Ensure headerPrefix ends with a newline before `# Excalidraw Data` when non-empty.
    const prefix =
      parsed.headerPrefix.length > 0 && !parsed.headerPrefix.endsWith('\n')
        ? `${parsed.headerPrefix}\n`
        : parsed.headerPrefix;

    out = prefix + dataBlock + parsed.trailingSuffix;
  }

  return parsed.lineEnding === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
}

// ---- Dirty / No-Op Change Detection -----------------------------------------

/**
 * Produces a deterministic canonical JSON snapshot of persisted scene state +
 * embedded files so the editor can distinguish real user mutations from initial
 * mount/hydration `onChange` callbacks (guaranteeing byte-identical no-edit close).
 */
export function computeExcalidrawSceneSignature(
  scene: ExcalidrawScene,
  embeddedFiles: readonly ExcalidrawEmbeddedFileEntry[],
): string {
  const activeElements = scene.elements
    .filter((el) => !el.isDeleted)
    .map((el) => {
      // Strip volatile fields that Excalidraw may touch during selection/hover without data changes.
      const copy: Record<string, unknown> = {};
      const keys = Object.keys(el).sort();
      for (const k of keys) {
        if (k === 'version' || k === 'versionNonce' || k === 'updated') continue;
        copy[k] = el[k];
      }
      return copy;
    });

  const persistedAppState: Record<string, unknown> = {};
  for (const k of EXCALIDRAW_PERSISTED_APP_STATE_KEYS) {
    if (k in scene.appState) {
      persistedAppState[k] = scene.appState[k];
    }
  }

  return JSON.stringify({
    elements: activeElements,
    appState: persistedAppState,
    embeddedFiles,
  });
}

// ---- New Drawing Creation (v2.29.4 fileUtils.ts + constants.ts) -------------

function sanitizeDrawingFilenameSegment(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned ? escapeWindowsReservedFilename(cleaned, '_') : '';
}

/**
 * Computes the default filename (without folder) for a new Excalidraw drawing
 * using the plugin's `drawingFilenamePrefix`, `drawingFilenameDateTime`,
 * `useExcalidrawExtension`, and `compatibilityMode` settings.
 */
export function buildNewExcalidrawFilename(
  config: ObsidianExcalidrawConfig = DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  opts?: {
    customStem?: string | null;
    now?: Date;
    dateOpts?: LocalDateOptions;
  },
): string {
  const ext = config.compatibilityMode
    ? '.excalidraw'
    : config.useExcalidrawExtension
      ? '.excalidraw.md'
      : '.md';

  const custom = opts?.customStem?.trim();
  if (custom) {
    const stripped = custom.replace(/(\.excalidraw\.md|\.excalidraw|\.md)$/i, '').trim();
    const safeStem = sanitizeDrawingFilenameSegment(stripped) || 'Drawing';
    return `${safeStem}${ext}`;
  }

  const parts = resolveLocalDateParts(opts?.now ?? new Date(), opts?.dateOpts);
  const formattedDate = config.drawingFilenameDateTime
    ? formatMomentDate(config.drawingFilenameDateTime, parts)
    : '';
  const rawStem = `${config.drawingFilenamePrefix}${formattedDate}`;
  const safeStem = sanitizeDrawingFilenameSegment(rawStem) || 'Drawing';
  return `${safeStem}${ext}`;
}

/**
 * Computes a collision-free vault-relative path for a brand-new Excalidraw
 * drawing, respecting the plugin's configured folder (or an explicit folder
 * override from a tree context menu) and naming pattern.
 */
export function buildNewExcalidrawPath(
  config: ObsidianExcalidrawConfig = DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  opts?: {
    /** Explicit target folder (e.g. from folder context menu). `undefined` uses `config.folder`. */
    folderOverride?: string | null;
    /** Optional user-edited name/stem (may include a folder prefix like `Sub/MySketch`). */
    customName?: string | null;
    now?: Date;
    dateOpts?: LocalDateOptions;
    /** Existing vault paths (for appending ` (2)`, ` (3)`, … on collision). */
    existingPaths?: ReadonlySet<string> | readonly string[];
  },
): string {
  const customTrimmed = opts?.customName?.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') ?? '';

  let folder: string;
  let stemInput: string | null = null;

  if (customTrimmed && customTrimmed.includes('/')) {
    const idx = customTrimmed.lastIndexOf('/');
    folder = customTrimmed.slice(0, idx).replace(/^\/+|\/+$/g, '');
    stemInput = customTrimmed.slice(idx + 1);
  } else {
    const baseFolder =
      opts?.folderOverride !== undefined && opts?.folderOverride !== null
        ? opts.folderOverride
        : config.folder;
    folder = baseFolder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    stemInput = customTrimmed || null;
  }

  const fileName = buildNewExcalidrawFilename(config, {
    customStem: stemInput,
    now: opts?.now,
    dateOpts: opts?.dateOpts,
  });

  const makePath = (name: string): string => (folder ? `${folder}/${name}` : name);
  const initialPath = makePath(fileName);

  if (!opts?.existingPaths) return initialPath;

  const lowerExisting = new Set<string>();
  for (const p of opts.existingPaths) {
    lowerExisting.add(p.toLowerCase());
  }
  if (!lowerExisting.has(initialPath.toLowerCase())) {
    return initialPath;
  }

  const extMatch = /(\.excalidraw\.md|\.excalidraw|\.md)$/i.exec(fileName);
  const ext = extMatch ? extMatch[1]! : '.excalidraw.md';
  const stem = extMatch ? fileName.slice(0, -ext.length) : fileName;

  for (let i = 2; i <= 999; i++) {
    const candidate = makePath(`${stem} (${i})${ext}`);
    if (!lowerExisting.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return makePath(`${stem}-${Date.now()}${ext}`);
}

/**
 * Generates the initial file content for a newly created Excalidraw drawing,
 * following the plugin's `compress` (default `true`) and `compatibilityMode`
 * (default `false`) settings, with NO PocketAgent format stamp.
 */
export function createNewExcalidrawContent(
  config: ObsidianExcalidrawConfig = DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
): string {
  const blankScene: ExcalidrawScene = {
    type: 'excalidraw',
    version: 2,
    source: EXCALIDRAW_DEFAULT_SOURCE,
    elements: [],
    appState: {
      gridSize: null,
      viewBackgroundColor: '#ffffff',
    },
    files: {},
  };

  if (config.compatibilityMode) {
    return `${JSON.stringify(buildScenePayloadObject(blankScene), null, 2)}\n`;
  }

  const headerPrefix = [
    '---',
    '',
    `${EXCALIDRAW_FRONTMATTER_KEY}: parsed`,
    'tags: [excalidraw]',
    '',
    '---',
    EXCALIDRAW_WARNING_BANNER,
    '',
    '',
  ].join('\n');

  const syntheticParsed: ParsedExcalidrawSuccess = {
    ok: true,
    format: 'markdown',
    encoding: config.compress ? 'compressed-json' : 'json',
    lineEnding: '\n',
    headerPrefix,
    trailingSuffix: '\n',
    textElementsCommentedOut: false,
    hasDummyTextElement: false,
    scene: blankScene,
    textElements: [],
    elementLinks: {},
    embeddedFiles: [],
    rawContent: '',
  };

  return serializeExcalidrawDocument(syntheticParsed, {
    scene: blankScene,
    embeddedFiles: [],
    encoding: config.compress ? 'compressed-json' : 'json',
  });
}
