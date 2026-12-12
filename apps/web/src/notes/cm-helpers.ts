import {
  EditorState,
  Transaction,
  type Annotation,
  type Compartment,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import type { VaultIndexNoteItem } from '@pocketagent/protocol';
import { matchBlockMath } from '../agent/math.js';
import { extractOutlineHeadings } from './outline.js';
import { baseNameOf, stripMarkdownExtension } from './wikilink-resolver.js';

/**
 * PA-194 (Notes 7): Pure helpers shared by CodeMirror 6 live-preview
 * decorations, autocomplete, shortcuts, and byte-preservation logic.
 */

export interface FrontmatterSpan {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  /** Offset of line 2 (first YAML property line) for click-to-edit cursor placement. */
  editPos: number;
}

export interface FencedCodeBlockSpan {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  lang: string;
  code: string;
  /** Offset of the first code content line (or closing fence if empty). */
  bodyFrom: number;
}

export interface GfmTableSpan {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  rawText: string;
  /** Document offset of each line in the table (0-indexed relative to startLine). */
  lineStarts: number[];
}

export interface MathBlockSpan {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  tex: string;
  /** Offset of the first content line (or inside opening delimiter for single-line) for click-to-edit. */
  bodyFrom: number;
}

export interface DocHeadingItem {
  level: number;
  text: string;
  slug: string;
  lineNumber: number;
  from: number;
}

/**
 * Detects the native line ending of a markdown document so CodeMirror 6's
 * `EditorState.lineSeparator` preserves CRLF vs LF byte-for-byte across edits.
 */
export function detectLineSeparator(content: string): '\r\n' | '\n' {
  const crlfIdx = content.indexOf('\r\n');
  if (crlfIdx === -1) return '\n';
  // Check whether there are any bare LF endings outside CRLF pairs.
  let crlfCount = 0;
  let bareLfCount = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) {
      if (i > 0 && content.charCodeAt(i - 1) === 13) crlfCount++;
      else bareLfCount++;
    }
  }
  return crlfCount > 0 && bareLfCount === 0 ? '\r\n' : '\n';
}

/**
 * Serializes a CodeMirror 6 `EditorState` document using its configured
 * `state.lineBreak` (`\r\n` or `\n`). Unlike `state.doc.toString()` — which
 * always emits `\n` — this preserves CRLF files byte-for-byte.
 */
export function serializeEditorDoc(state: EditorState): string {
  return state.doc.sliceString(0, state.doc.length, state.lineBreak);
}

/**
 * Returns the CodeMirror 6 document length for `content` once parsed with
 * `EditorState.lineSeparator.of(detectLineSeparator(content))`.
 *
 * When the separator is `\r\n`, every CRLF counts as 1 line-break character in
 * `state.doc.length`; when the separator is `\n`, CodeMirror splits only on
 * `\n`, so `state.doc.length === content.length`.
 */
export function cmDocLength(content: string): number {
  return detectLineSeparator(content) === '\r\n'
    ? content.replace(/\r\n/g, '\n').length
    : content.length;
}

/**
 * Builds the ordered transaction sequence required to load external disk
 * content into an existing CodeMirror 6 `EditorState` without corrupting line
 * endings when a note flips between LF and CRLF on disk.
 *
 * CodeMirror splits `changes.insert` using the *starting* state's
 * `lineSeparator` facet before applying `effects` in the same transaction —
 * combining `changes` and `lineSeparator` reconfiguration into one transaction
 * leaves stray `\r` characters inside lines (emitting `\r\r\n` on the next
 * save) or collapses LF lines into a single line. Reconfiguring the separator
 * in its own prior transaction ensures the subsequent insert splits cleanly.
 *
 * Callers MUST dispatch each returned spec sequentially (one `dispatch(spec)`
 * call per item), never merged into a single `state.update(...specs)`.
 */
export function buildExternalContentSpecs(
  state: EditorState,
  lineSepCompartment: Compartment,
  nextContent: string,
  selection: { anchor: number; head?: number },
  remoteAnnotation: Annotation<boolean> | readonly Annotation<unknown>[],
): TransactionSpec[] {
  const nextSep = detectLineSeparator(nextContent);
  const currentSep = state.lineBreak;
  const nextLen = cmDocLength(nextContent);
  const anchor = Math.max(0, Math.min(selection.anchor, nextLen));
  const head =
    selection.head === undefined ? anchor : Math.max(0, Math.min(selection.head, nextLen));
  const extraAnnotations: Annotation<unknown>[] = Array.isArray(remoteAnnotation)
    ? [...remoteAnnotation]
    : [remoteAnnotation as Annotation<unknown>];

  const specs: TransactionSpec[] = [];
  if (nextSep !== currentSep) {
    specs.push({
      effects: lineSepCompartment.reconfigure(EditorState.lineSeparator.of(nextSep)),
      annotations: [...extraAnnotations, Transaction.addToHistory.of(false)],
    });
  }
  specs.push({
    changes: { from: 0, to: state.doc.length, insert: nextContent },
    selection: { anchor, head },
    annotations: [...extraAnnotations, Transaction.addToHistory.of(false)],
  });
  return specs;
}

/**
 * Returns 1-based line ranges covered by every selection range in `state`.
 */
export function getActiveLineRanges(state: EditorState): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const r of state.selection.ranges) {
    const startLine = state.doc.lineAt(r.from).number;
    const endLine = state.doc.lineAt(r.to).number;
    ranges.push([startLine, endLine]);
  }
  return ranges;
}

export function isLineInActiveRanges(
  lineNumber: number,
  activeRanges: readonly [number, number][],
): boolean {
  for (const [start, end] of activeRanges) {
    if (lineNumber >= start && lineNumber <= end) return true;
  }
  return false;
}

export function isBlockInActiveRanges(
  startLine: number,
  endLine: number,
  activeRanges: readonly [number, number][],
): boolean {
  for (const [selStart, selEnd] of activeRanges) {
    if (selStart <= endLine && selEnd >= startLine) return true;
  }
  return false;
}

/**
 * Locates leading YAML frontmatter (`---` on line 1 closed by `---` or `...`).
 * Tolerates a leading UTF-8 BOM without ever stripping it from document bytes.
 */
export function findFrontmatterSpan(doc: Text): FrontmatterSpan | null {
  if (doc.lines < 2) return null;
  const first = doc.line(1);
  if (!/^\uFEFF?---[ \t]*$/.test(first.text)) return null;

  for (let ln = 2; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line.text)) {
      const editPos = ln > 2 ? doc.line(2).from : line.from;
      return {
        from: first.from,
        to: line.to,
        startLine: 1,
        endLine: ln,
        editPos,
      };
    }
  }
  return null;
}

/**
 * Scans fenced code blocks (` ``` ` and ` ~~~ `) deterministically directly
 * from `doc`, starting after any YAML frontmatter.
 */
export function findFencedCodeBlocks(
  doc: Text,
  startLineNumber = 1,
): FencedCodeBlockSpan[] {
  const blocks: FencedCodeBlockSpan[] = [];
  let inFence: {
    char: '`' | '~';
    len: number;
    startLine: number;
    from: number;
    lang: string;
    bodyFrom: number;
    codeLines: string[];
  } | null = null;

  for (let ln = startLineNumber; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (!inFence) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/.exec(line.text);
      if (open) {
        const fence = open[1]!;
        const char = fence[0] as '`' | '~';
        // CommonMark: backtick info strings cannot contain backticks.
        if (char === '`' && line.text.slice(open[0].length).includes('`')) continue;
        const nextLineFrom = ln < doc.lines ? doc.line(ln + 1).from : line.to;
        inFence = {
          char,
          len: fence.length,
          startLine: ln,
          from: line.from,
          lang: (open[2] ?? '').trim(),
          bodyFrom: nextLineFrom,
          codeLines: [],
        };
      }
      continue;
    }

    const closeRe =
      inFence.char === '`'
        ? new RegExp(`^[ \\t]{0,3}\`{${inFence.len},}[ \\t]*$`)
        : new RegExp(`^[ \\t]{0,3}~{${inFence.len},}[ \\t]*$`);
    if (closeRe.test(line.text)) {
      blocks.push({
        from: inFence.from,
        to: line.to,
        startLine: inFence.startLine,
        endLine: ln,
        lang: inFence.lang,
        code: inFence.codeLines.join('\n'),
        bodyFrom: inFence.bodyFrom,
      });
      inFence = null;
    } else {
      inFence.codeLines.push(line.text);
    }
  }

  return blocks;
}

const MATH_DOLLAR_OPEN_ONLY_RE = /^[ \t]{0,3}\$\$[ \t]*$/;
const MATH_BRACKET_OPEN_ONLY_RE = /^[ \t]{0,3}\\\[[ \t]*$/;
const MATH_BRACKET_CLOSE_ONLY_RE = /^[ \t]{0,3}\\\][ \t]*$/;

/**
 * Scans display math blocks (`$$...$$` and `\[...\]`, single-line or
 * multi-line) outside `excludedLineRanges` (frontmatter and fenced code blocks).
 */
export function findMathBlocks(
  doc: Text,
  excludedLineRanges: readonly [number, number][],
): MathBlockSpan[] {
  const isExcluded = (ln: number): boolean => {
    for (const [a, b] of excludedLineRanges) {
      if (ln >= a && ln <= b) return true;
    }
    return false;
  };

  const blocks: MathBlockSpan[] = [];
  let ln = 1;
  while (ln <= doc.lines) {
    if (isExcluded(ln)) {
      ln++;
      continue;
    }
    const line = doc.line(ln);
    const isMultiDollar = MATH_DOLLAR_OPEN_ONLY_RE.test(line.text);
    const isMultiBracket = !isMultiDollar && MATH_BRACKET_OPEN_ONLY_RE.test(line.text);
    if (isMultiDollar || isMultiBracket) {
      const closeRe = isMultiDollar ? MATH_DOLLAR_OPEN_ONLY_RE : MATH_BRACKET_CLOSE_ONLY_RE;
      const bodyLines: string[] = [];
      let foundEnd = -1;
      for (let endLn = ln + 1; endLn <= doc.lines; endLn++) {
        if (isExcluded(endLn)) break;
        const endLine = doc.line(endLn);
        if (closeRe.test(endLine.text)) {
          foundEnd = endLn;
          break;
        }
        bodyLines.push(endLine.text);
      }
      if (foundEnd !== -1) {
        const tex = bodyLines.join('\n');
        if (tex.trim().length > 0) {
          blocks.push({
            from: line.from,
            to: doc.line(foundEnd).to,
            startLine: ln,
            endLine: foundEnd,
            tex,
            bodyFrom: ln + 1 < foundEnd ? doc.line(ln + 1).from : line.to,
          });
          ln = foundEnd + 1;
          continue;
        }
      }
      ln++;
      continue;
    }

    const single = matchBlockMath(line.text);
    if (single) {
      const delimOffset = line.text.search(/\$\$|\\\[/);
      blocks.push({
        from: line.from,
        to: line.to,
        startLine: ln,
        endLine: ln,
        tex: single.tex,
        bodyFrom: delimOffset >= 0 ? line.from + delimOffset + 2 : line.from,
      });
    }
    ln++;
  }
  return blocks;
}

const TABLE_DELIMITER_RE = /^[ \t]{0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;
const SINGLE_COL_TABLE_DELIM_RE = /^[ \t]{0,3}\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;

function isTableDelimiterLine(text: string): boolean {
  return TABLE_DELIMITER_RE.test(text) || SINGLE_COL_TABLE_DELIM_RE.test(text);
}

export function hasTablePipe(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  // Require at least one unescaped pipe character.
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '|' && (i === 0 || trimmed[i - 1] !== '\\')) {
      return true;
    }
  }
  return false;
}

/**
 * Scans GFM pipe tables strictly within `[startLine, endLine]` (inclusive),
 * assuming no lines in that range are excluded by frontmatter or code blocks.
 */
export function findGfmTablesInRange(
  doc: Text,
  startLine: number,
  endLine: number,
): GfmTableSpan[] {
  const tables: GfmTableSpan[] = [];
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(doc.lines, endLine);
  let ln = clampedStart;
  while (ln < clampedEnd) {
    const headerLine = doc.line(ln);
    const delimLine = doc.line(ln + 1);
    if (hasTablePipe(headerLine.text) && isTableDelimiterLine(delimLine.text)) {
      const tableStart = ln;
      const lineStarts = [headerLine.from, delimLine.from];
      const rawLines = [headerLine.text, delimLine.text];
      let tableEnd = ln + 1;

      while (tableEnd < clampedEnd) {
        const nextLn = tableEnd + 1;
        const nextLine = doc.line(nextLn);
        if (!hasTablePipe(nextLine.text)) break;
        tableEnd = nextLn;
        lineStarts.push(nextLine.from);
        rawLines.push(nextLine.text);
      }

      tables.push({
        from: headerLine.from,
        to: doc.line(tableEnd).to,
        startLine: tableStart,
        endLine: tableEnd,
        rawText: rawLines.join('\n'),
        lineStarts,
      });
      ln = tableEnd + 1;
      continue;
    }
    ln++;
  }
  return tables;
}

/**
 * Scans GFM pipe tables outside frontmatter and fenced code blocks.
 */
export function findGfmTables(
  doc: Text,
  excludedLineRanges: readonly [number, number][],
): GfmTableSpan[] {
  const isExcluded = (ln: number): boolean => {
    for (const [a, b] of excludedLineRanges) {
      if (ln >= a && ln <= b) return true;
    }
    return false;
  };

  const tables: GfmTableSpan[] = [];
  let ln = 1;
  while (ln < doc.lines) {
    if (isExcluded(ln) || isExcluded(ln + 1)) {
      ln++;
      continue;
    }
    const headerLine = doc.line(ln);
    const delimLine = doc.line(ln + 1);
    if (hasTablePipe(headerLine.text) && isTableDelimiterLine(delimLine.text)) {
      const startLine = ln;
      const lineStarts = [headerLine.from, delimLine.from];
      const rawLines = [headerLine.text, delimLine.text];
      let endLine = ln + 1;

      while (endLine < doc.lines) {
        const nextLn = endLine + 1;
        if (isExcluded(nextLn)) break;
        const nextLine = doc.line(nextLn);
        if (!hasTablePipe(nextLine.text)) break;
        endLine = nextLn;
        lineStarts.push(nextLine.from);
        rawLines.push(nextLine.text);
      }

      tables.push({
        from: headerLine.from,
        to: doc.line(endLine).to,
        startLine,
        endLine,
        rawText: rawLines.join('\n'),
        lineStarts,
      });
      ln = endLine + 1;
      continue;
    }
    ln++;
  }
  return tables;
}

/**
 * Returns true if `lineNumber` lies inside YAML frontmatter or a fenced code block.
 */
export function isLineInsideCodeOrFrontmatter(doc: Text, lineNumber: number): boolean {
  const fm = findFrontmatterSpan(doc);
  if (fm && lineNumber >= fm.startLine && lineNumber <= fm.endLine) return true;
  const blocks = findFencedCodeBlocks(doc, fm ? fm.endLine + 1 : 1);
  for (const b of blocks) {
    if (lineNumber >= b.startLine && lineNumber <= b.endLine) return true;
  }
  return false;
}

/**
 * Extracts ATX (`#`..`######`) and Setext (`===` / `---`) headings outside
 * frontmatter and fenced code blocks.
 */
export function extractDocHeadings(doc: Text): DocHeadingItem[] {
  const parsed = extractOutlineHeadings(doc.toString());
  return parsed
    .filter((h) => h.lineNumber >= 1 && h.lineNumber <= doc.lines)
    .map((h) => ({
      level: h.level,
      text: h.rawText,
      slug: h.slug,
      lineNumber: h.lineNumber,
      from: doc.line(h.lineNumber).from,
    }));
}

/**
 * Computes Obsidian's shortest unique wikilink target for a note path:
 * basename without `.md` if unique across the vault, else full path without `.md`.
 */
export function shortestWikilinkTarget(
  notePath: string,
  allNotes: readonly VaultIndexNoteItem[],
): string {
  const noExt = stripMarkdownExtension(notePath);
  const base = stripMarkdownExtension(baseNameOf(notePath));
  const baseLower = base.toLowerCase();
  let matches = 0;
  for (const item of allNotes) {
    if (!item.isMarkdown) continue;
    if (stripMarkdownExtension(baseNameOf(item.path)).toLowerCase() === baseLower) {
      matches++;
      if (matches > 1) return noExt;
    }
  }
  return base;
}

/**
 * Checks whether `pos` lies inside an inline code span (`` `...` ``) on its line.
 */
export function isPosInsideInlineCode(lineText: string, offsetInLine: number): boolean {
  let i = 0;
  while (i < lineText.length) {
    if (lineText[i] === '`') {
      let tickLen = 1;
      while (i + tickLen < lineText.length && lineText[i + tickLen] === '`') tickLen++;
      const needle = '`'.repeat(tickLen);
      const closeIdx = lineText.indexOf(needle, i + tickLen);
      if (closeIdx === -1) {
        // Unclosed backtick run; treat as plain text.
        i += tickLen;
        continue;
      }
      const spanEnd = closeIdx + tickLen;
      if (offsetInLine >= i && offsetInLine < spanEnd) return true;
      i = spanEnd;
    } else {
      i++;
    }
  }
  return false;
}
