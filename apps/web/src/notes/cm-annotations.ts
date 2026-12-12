import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Marked, type Token, type Tokens } from 'marked';
import {
  Annotation,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  type DecorationSet,
} from '@codemirror/view';
import {
  CONTEXT_WINDOW_CHARS,
  MAX_ANNOTATION_QUOTE_EXACT_CHARS,
  extractPlainTextFromMarkdownInline,
  findHeadingAtOffset,
  findMatchAllOccurrences,
  partitionAnnotationSpans,
  reanchorAnnotation,
  type AnchorHeading,
  type BatchNoteAnnotationAnchorPatchItem,
  type NoteAnnotation,
  type PlainTextIndex,
  type ReanchorResult,
  type ReanchorStatus,
  type ResolvedAnnotationEntry,
  type ResolvedSpanInput,
  type TextRunMeta,
} from '@pocketagent/protocol';
import type { NoteRenderContext } from './note-markdown.js';
import { annotateMarkedBlockSourceLines } from './note-markdown.js';
import { InlineCalloutCard } from '../components/annotations/InlineCalloutCard.js';
import {
  ANNOTATION_COLOR_META,
  formatAnnotationKindLabel,
  formatExcerpt,
  type AnchoredRect,
} from '../components/annotations/helpers.js';
import {
  matchBlockFingerprint,
  normalizeBlockTextForHash,
  type BlockDescriptor,
} from './ink-engine.js';
import type { ExtractedAnchorMeta, ExtractedTextAnchor } from './annotations-dom.js';
import { findFrontmatterSpan } from './cm-helpers.js';
import {
  livePreviewBlockField,
  livePreviewWidgetOverlayFacet,
  type LivePreviewWidgetOverlay,
} from './cm-live-preview.js';
import { headingSlug, parseWikilinkInner } from './wikilink-resolver.js';
import {
  snapshotStoredAnnotationAnchor,
  storedAnchorSnapshotsEqual,
  type StoredAnnotationAnchorSnapshot,
} from './annotation-writeback.js';
export {
  ANNOTATION_WRITEBACK_IDLE_MS,
  AnnotationWriteBackScheduler,
  snapshotStoredAnnotationAnchor,
  storedAnchorSnapshotsEqual,
  type AnchorWriteBackBatch,
  type StoredAnnotationAnchorSnapshot,
} from './annotation-writeback.js';

/**
 * PA-283 (Epic PA-280, Notes Annotations 3/5):
 * CodeMirror 6 Live Preview & Source mode annotation decorations, two-space
 * anchoring (source Markdown ↔ rendered plain text using `annotateMarkedBlockSourceLines`
 * block→source-line section hints), live `changes.mapPos` offset mapping,
 * inline callout `block: true` widgets reusing `InlineCalloutCard`, and
 * changed-only batched anchor write-back.
 *
 * Byte-identity invariant (PA-194):
 * - Decorations never alter `state.doc`; no-op open/close produces identical
 *   bytes and zero sidecar writes.
 */

export const editorAnnotationsExternalReloadAnnotation = Annotation.define<boolean>();

// ---------------------------------------------------------------------------
// Source-mapped PlainTextIndex (uses `annotateMarkedBlockSourceLines`)

export interface SourceBlockSectionHint {
  type: string;
  startLine: number;
  endLine: number;
  headingAnchor: string | null;
  plainStart: number;
  plainEnd: number;
}

export interface SourceMappedPlainTextIndex extends PlainTextIndex {
  /** Exclusive start offset in CM6 `doc` for each character in `fullText`. */
  charSrcStart: number[];
  /** Exclusive end offset in CM6 `doc` for each character in `fullText`. */
  charSrcEnd: number[];
  /**
   * Enclosing atomic Live-Preview replacement range (`[[wikilink]]` or
   * `[label](url)`) when character `i` belongs to a widget-replaced inline
   * token, so `Decoration.mark` wraps the rendered widget on inactive lines.
   */
  charAtomicFrom: Array<number | null>;
  charAtomicTo: Array<number | null>;
  /** Block-to-source-line section hints derived from `annotateMarkedBlockSourceLines`. */
  blocks: SourceBlockSectionHint[];
}

interface SourceLineTokenMeta {
  __sourceLine?: number;
}

const blockLexerInstance = new Marked({ gfm: true, breaks: true });

const ATX_HEADING_PREFIX_RE = /^([ \t]{0,3}(#{1,6})[ \t]+)(.*?)(?:[ \t]+#+[ \t]*)?$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const CALLOUT_HEADER_RE = /^\[!([^\]]+)\][+-]?\s*(.*)$/;
const HTML_TAG_RE = /^<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^>\n]*)?\/?>/;
const HTML_ENTITY_RE =
  /^&(?:nbsp|amp|lt|gt|quot|apos|#39|#x[0-9a-fA-F]+|#\d+);/i;
const ESCAPABLE_PUNCT_RE = /^[\\`*_{}[\]()#+\-.!~|]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function countLineFeeds(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function decodeHtmlEntity(entity: string): string {
  const lower = entity.toLowerCase();
  if (lower === '&nbsp;') return ' ';
  if (lower === '&amp;') return '&';
  if (lower === '&lt;') return '<';
  if (lower === '&gt;') return '>';
  if (lower === '&quot;') return '"';
  if (lower === '&#39;' || lower === '&apos;') return "'";
  if (lower.startsWith('&#x')) {
    const code = Number.parseInt(lower.slice(3, -1), 16);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  }
  if (lower.startsWith('&#')) {
    const code = Number.parseInt(lower.slice(2, -1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  }
  return entity;
}

function findMatchingInlineCodeEnd(text: string, openPos: number, tickLen: number, end: number): number {
  let i = openPos + tickLen;
  while (i < end) {
    if (text[i] === '`') {
      let run = 1;
      while (i + run < end && text[i + run] === '`') run++;
      if (run === tickLen) return i;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

function findMatchingMarkdownLink(
  text: string,
  start: number,
  end: number,
): { closeBracket: number; closeParen: number } | null {
  if (text[start] !== '[') return null;
  let bracketDepth = 0;
  let closeBracket = -1;
  let i = start;
  while (i < end) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < end && text[i + ticks] === '`') ticks++;
      const closeCode = findMatchingInlineCodeEnd(text, i, ticks, end);
      if (closeCode !== -1) {
        i = closeCode + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
    } else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) {
        closeBracket = i;
        break;
      }
    }
    i++;
  }
  if (closeBracket === -1 || closeBracket + 1 >= end || text[closeBracket + 1] !== '(') {
    return null;
  }
  let parenDepth = 0;
  let j = closeBracket + 1;
  while (j < end) {
    const ch = text[j]!;
    if (ch === '\\' && j + 1 < end) {
      j += 2;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        return { closeBracket, closeParen: j };
      }
    }
    j++;
  }
  return null;
}

function findClosingPairedDelimiter(
  text: string,
  delim: string,
  from: number,
  end: number,
  requireWordBoundary: boolean,
): number {
  const dLen = delim.length;
  const dChar = delim[0]!;
  let i = from;
  while (i <= end - dLen) {
    const ch = text[i]!;
    if (ch === '\\' && i + 1 < end) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < end && text[i + ticks] === '`') ticks++;
      const closeCode = findMatchingInlineCodeEnd(text, i, ticks, end);
      if (closeCode !== -1) {
        i = closeCode + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (text.startsWith(delim, i)) {
      const prevCh = i > from ? text[i - 1]! : '';
      const nextCh = i + dLen < end ? text[i + dLen]! : '';
      const notPrecededByWs = prevCh.length > 0 && !/\s/.test(prevCh);
      const exactRun =
        (dLen === 1 ? prevCh !== dChar && nextCh !== dChar : true) &&
        (!requireWordBoundary || !nextCh || !WORD_CHAR_RE.test(nextCh));
      if (notPrecededByWs && exactRun) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

type EmitCharFn = (
  ch: string,
  srcStart: number,
  srcEnd: number,
  atomicFrom: number | null,
  atomicTo: number | null,
  inHeading: boolean,
  inPre: boolean,
) => void;

function projectInlineRange(
  text: string,
  start: number,
  end: number,
  baseDocOffset: number,
  atomicFrom: number | null,
  atomicTo: number | null,
  inHeading: boolean,
  emit: EmitCharFn,
): void {
  let i = start;
  while (i < end) {
    const ch = text[i]!;

    // 1. Inline code span
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < end && text[i + ticks] === '`') ticks++;
      const closeIdx = findMatchingInlineCodeEnd(text, i, ticks, end);
      if (closeIdx !== -1) {
        for (let k = i + ticks; k < closeIdx; k++) {
          emit(
            text[k]!,
            baseDocOffset + k,
            baseDocOffset + k + 1,
            atomicFrom,
            atomicTo,
            inHeading,
            false,
          );
        }
        i = closeIdx + ticks;
        continue;
      }
    }

    // 2. HTML comment
    if (ch === '<' && text.startsWith('<!--', i)) {
      const closeIdx = text.indexOf('-->', i + 4);
      if (closeIdx !== -1 && closeIdx + 3 <= end) {
        i = closeIdx + 3;
        continue;
      }
    }

    // 3. Obsidian embed `![[...]]` (skipped in Read mode plain text)
    if (ch === '!' && text.startsWith('![[', i)) {
      const m = /^!\[\[([^[\]\n]+)\]\]/.exec(text.slice(i, end));
      if (m) {
        i += m[0].length;
        continue;
      }
    }

    // 4. Markdown image `![alt](url)` (skipped in Read mode plain text)
    if (ch === '!' && i + 1 < end && text[i + 1] === '[') {
      const link = findMatchingMarkdownLink(text, i + 1, end);
      if (link) {
        i = link.closeParen + 1;
        continue;
      }
    }

    // 5. Obsidian wikilink `[[...]]`
    if (ch === '[' && text.startsWith('[[', i)) {
      const m = /^\[\[([^[\]\n]+)\]\]/.exec(text.slice(i, end));
      if (m && m[1]) {
        const rawInner = m[1];
        const parsed = parseWikilinkInner(rawInner);
        const displayText =
          parsed.alias ??
          (parsed.targetPath
            ? parsed.heading
              ? `${parsed.targetPath} > ${parsed.heading}`
              : parsed.targetPath
            : parsed.heading
              ? `#${parsed.heading}`
              : parsed.rawTarget);

        const tokFrom = baseDocOffset + i;
        const tokTo = tokFrom + m[0].length;
        const effAtomicFrom = atomicFrom ?? tokFrom;
        const effAtomicTo = atomicTo ?? tokTo;

        // Locate direct inner slice when displayText appears verbatim in rawInner
        const pipeIdx = rawInner.indexOf('|');
        let innerMatchStart = -1;
        if (parsed.alias && pipeIdx >= 0) {
          const afterPipe = rawInner.slice(pipeIdx + 1);
          const leadingWs = afterPipe.length - afterPipe.trimStart().length;
          innerMatchStart = pipeIdx + 1 + leadingWs;
        } else if (!parsed.heading) {
          const leadingWs = rawInner.length - rawInner.trimStart().length;
          if (rawInner.slice(leadingWs, leadingWs + displayText.length) === displayText) {
            innerMatchStart = leadingWs;
          }
        }

        const innerDocBase = tokFrom + 2;
        const innerDocEnd = Math.max(innerDocBase, tokTo - 2);
        for (let k = 0; k < displayText.length; k++) {
          let charFrom: number;
          let charTo: number;
          if (innerMatchStart >= 0) {
            charFrom = innerDocBase + innerMatchStart + k;
            charTo = Math.min(innerDocEnd, charFrom + 1);
          } else {
            const ratioStart = Math.floor((k / Math.max(1, displayText.length)) * (innerDocEnd - innerDocBase));
            const ratioEnd = Math.max(
              ratioStart + 1,
              Math.ceil(((k + 1) / Math.max(1, displayText.length)) * (innerDocEnd - innerDocBase)),
            );
            charFrom = innerDocBase + ratioStart;
            charTo = Math.min(innerDocEnd, innerDocBase + ratioEnd);
          }
          emit(
            displayText[k]!,
            charFrom,
            Math.max(charFrom, charTo),
            effAtomicFrom,
            effAtomicTo,
            inHeading,
            false,
          );
        }

        i += m[0].length;
        continue;
      }
    }

    // 6. Markdown link `[label](url)`
    if (ch === '[') {
      const link = findMatchingMarkdownLink(text, i, end);
      if (link && link.closeBracket > i + 1) {
        const tokFrom = baseDocOffset + i;
        const tokTo = baseDocOffset + link.closeParen + 1;
        projectInlineRange(
          text,
          i + 1,
          link.closeBracket,
          baseDocOffset,
          atomicFrom ?? tokFrom,
          atomicTo ?? tokTo,
          inHeading,
          emit,
        );
        i = link.closeParen + 1;
        continue;
      }
    }

    // 7. Paired inline formatting delimiters (`***`, `___`, `**`, `__`, `~~`, `==`, `*`, `_`)
    if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
      const candidates =
        ch === '*'
          ? ['***', '**', '*']
          : ch === '_'
            ? ['___', '__', '_']
            : ch === '~'
              ? ['~~']
              : ['=='];
      let matchedDelim = false;
      for (const delim of candidates) {
        if (!text.startsWith(delim, i)) continue;
        const dLen = delim.length;
        if (i + dLen >= end) continue;
        const afterOpen = text[i + dLen]!;
        if (/\s/.test(afterOpen)) continue;
        if (dLen === 1 && afterOpen === ch) continue;
        const prevCh = i > start ? text[i - 1]! : '';
        const isUnderscore = ch === '_';
        if (isUnderscore && prevCh && WORD_CHAR_RE.test(prevCh)) continue;
        const closeIdx = findClosingPairedDelimiter(text, delim, i + dLen, end, isUnderscore);
        if (closeIdx !== -1 && closeIdx > i + dLen) {
          projectInlineRange(
            text,
            i + dLen,
            closeIdx,
            baseDocOffset,
            atomicFrom,
            atomicTo,
            inHeading,
            emit,
          );
          i = closeIdx + dLen;
          matchedDelim = true;
          break;
        }
      }
      if (matchedDelim) continue;
    }

    // 8. Inline HTML tag
    if (ch === '<') {
      const tagMatch = HTML_TAG_RE.exec(text.slice(i, end));
      if (tagMatch) {
        i += tagMatch[0].length;
        continue;
      }
    }

    // 9. Backslash escape
    if (ch === '\\' && i + 1 < end && ESCAPABLE_PUNCT_RE.test(text[i + 1]!)) {
      emit(
        text[i + 1]!,
        baseDocOffset + i,
        baseDocOffset + i + 2,
        atomicFrom,
        atomicTo,
        inHeading,
        false,
      );
      i += 2;
      continue;
    }

    // 10. Simple HTML entities
    if (ch === '&') {
      const entMatch = HTML_ENTITY_RE.exec(text.slice(i, end));
      if (entMatch) {
        const decoded = decodeHtmlEntity(entMatch[0]);
        const entFrom = baseDocOffset + i;
        const entTo = entFrom + entMatch[0].length;
        for (const dCh of decoded) {
          emit(dCh, entFrom, entTo, atomicFrom, atomicTo, inHeading, false);
        }
        i += entMatch[0].length;
        continue;
      }
    }

    // 11. Literal character
    emit(ch, baseDocOffset + i, baseDocOffset + i + 1, atomicFrom, atomicTo, inHeading, false);
    i++;
  }
}

function stripBlockquotePrefixes(
  lineText: string,
  depth: number,
): { offset: number; text: string } {
  let offset = 0;
  let remaining = lineText;
  for (let d = 0; d < depth; d++) {
    const m = /^[ \t]*>[ \t]?/.exec(remaining);
    if (!m) break;
    offset += m[0].length;
    remaining = remaining.slice(m[0].length);
  }
  return { offset, text: remaining };
}

function splitUnescapedTableCells(
  lineText: string,
  lineContentFrom: number,
): Array<{ text: string; from: number }> {
  const trimmed = lineText.trim();
  const leadWs = lineText.length - lineText.trimStart().length;
  let start = leadWs;
  let end = leadWs + trimmed.length;
  if (trimmed.startsWith('|')) start += 1;
  if (trimmed.endsWith('|') && end > start) end -= 1;

  const cells: Array<{ text: string; from: number }> = [];
  let segStart = start;
  for (let i = start; i <= end; i++) {
    const isPipe = i < end && lineText[i] === '|' && (i === start || lineText[i - 1] !== '\\');
    if (isPipe || i === end) {
      const rawCell = lineText.slice(segStart, i);
      const cellTrimmed = rawCell.trim();
      if (cellTrimmed.length > 0) {
        const cellLead = rawCell.length - rawCell.trimStart().length;
        cells.push({
          text: cellTrimmed,
          from: lineContentFrom + segStart + cellLead,
        });
      }
      segStart = i + 1;
    }
  }
  return cells;
}

/**
 * Builds a `SourceMappedPlainTextIndex` from a CodeMirror 6 `Text` document.
 *
 * Uses `marked.lexer` + `annotateMarkedBlockSourceLines` (`note-markdown.ts`)
 * to obtain the exact block→source-line and heading structure shared with Read
 * mode, then projects every visible block's inline Markdown into rendered plain
 * text while recording each character's CM6 source offset and atomic token span.
 */
export function buildSourceMappedPlainTextIndex(doc: Text): SourceMappedPlainTextIndex {
  const fm = findFrontmatterSpan(doc);
  const bodyStartLine = fm ? fm.endLine + 1 : 1;
  if (bodyStartLine > doc.lines) {
    return {
      fullText: '',
      headings: [],
      runs: [],
      charSrcStart: [],
      charSrcEnd: [],
      charAtomicFrom: [],
      charAtomicTo: [],
      blocks: [],
    };
  }

  const bodyLines: string[] = [];
  for (let ln = bodyStartLine; ln <= doc.lines; ln++) {
    bodyLines.push(doc.line(ln).text.replace(/[\r\n]/g, ' '));
  }
  const bodyText = bodyLines.join('\n');
  const tokens = blockLexerInstance.lexer(bodyText);
  annotateMarkedBlockSourceLines(tokens, bodyStartLine);

  const chars: string[] = [];
  const charSrcStart: number[] = [];
  const charSrcEnd: number[] = [];
  const charAtomicFrom: Array<number | null> = [];
  const charAtomicTo: Array<number | null> = [];
  const headings: AnchorHeading[] = [];
  const runs: TextRunMeta[] = [];
  const blocks: SourceBlockSectionHint[] = [];
  const visitedLines = new Set<number>();

  let currentHeadingAnchor: string | null = null;

  const emitChar: EmitCharFn = (
    ch,
    srcStart,
    srcEnd,
    atomicFrom,
    atomicTo,
    inHeading,
    inPre,
  ) => {
    const pos = chars.length;
    chars.push(ch);
    charSrcStart.push(srcStart);
    charSrcEnd.push(srcEnd);
    charAtomicFrom.push(atomicFrom);
    charAtomicTo.push(atomicTo);

    const lastRun = runs[runs.length - 1];
    if (
      lastRun &&
      lastRun.end === pos &&
      lastRun.inHeading === inHeading &&
      lastRun.inPre === inPre
    ) {
      lastRun.end = pos + 1;
    } else {
      runs.push({ start: pos, end: pos + 1, inHeading, inPre });
    }
  };

  const emitLineBreak = (lineTo: number, inPre = false): void => {
    emitChar('\n', lineTo, Math.min(doc.length, lineTo + 1), null, null, false, inPre);
  };

  const tokenLineSpan = (tok: Token): { startLine: number; endLine: number } | null => {
    const ln = (tok as Token & SourceLineTokenMeta).__sourceLine;
    if (typeof ln !== 'number' || ln < 1 || ln > doc.lines) return null;
    const raw = typeof tok.raw === 'string' ? tok.raw : '';
    const trimmedRaw = raw.replace(/\n+$/, '');
    const endLine = Math.min(doc.lines, ln + countLineFeeds(trimmedRaw));
    return { startLine: ln, endLine };
  };

  const walkTokens = (
    tokList: readonly Token[],
    blockquoteDepth: number,
    listItemFirstLine: number | null,
  ): void => {
    for (const tok of tokList) {
      if (tok.type === 'space' || tok.type === 'def' || tok.type === 'hr') continue;
      const span = tokenLineSpan(tok);
      if (!span) continue;

      if (tok.type === 'heading') {
        const hTok = tok as Tokens.Heading;
        const { startLine, endLine } = span;
        const line = doc.line(startLine);
        if (visitedLines.has(startLine)) continue;
        visitedLines.add(startLine);

        const stripped = stripBlockquotePrefixes(line.text, blockquoteDepth);
        let contentOffset = stripped.offset;
        let contentEndInLine = line.text.length;

        const atx = ATX_HEADING_PREFIX_RE.exec(stripped.text);
        if (atx) {
          contentOffset = stripped.offset + atx[1]!.length;
          contentEndInLine = contentOffset + atx[3]!.length;
        } else {
          // Setext heading: mark the underline line visited so it is never emitted as prose.
          for (let ln = startLine + 1; ln <= endLine; ln++) visitedLines.add(ln);
          contentEndInLine = line.text.trimEnd().length;
        }

        const plainStart = chars.length;
        projectInlineRange(
          line.text,
          contentOffset,
          contentEndInLine,
          line.from,
          null,
          null,
          true,
          emitChar,
        );
        const plainEnd = chars.length;
        if (plainEnd > plainStart) {
          const headingText = chars.slice(plainStart, plainEnd).join('').trim();
          const slug = headingSlug(headingText);
          currentHeadingAnchor = slug;
          headings.push({
            id: slug,
            text: headingText,
            level: hTok.depth,
            start: plainStart,
            end: plainEnd,
            sectionEnd: plainEnd,
          });
          emitLineBreak(line.to);
          blocks.push({
            type: 'heading',
            startLine,
            endLine,
            headingAnchor: slug,
            plainStart,
            plainEnd,
          });
        }
        continue;
      }

      if (tok.type === 'code') {
        const codeTok = tok as Tokens.Code;
        const { startLine, endLine } = span;
        const lang = (codeTok.lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
        for (let ln = startLine; ln <= endLine; ln++) visitedLines.add(ln);
        if (lang === 'mermaid') continue;

        const plainStart = chars.length;
        const firstLine = doc.line(startLine);
        const firstStripped = stripBlockquotePrefixes(firstLine.text, blockquoteDepth);
        const isFenced = codeTok.codeBlockStyle !== 'indented' && FENCE_OPEN_RE.test(firstStripped.text);

        if (isFenced) {
          const openMatch = FENCE_OPEN_RE.exec(firstStripped.text)!;
          const fenceChar = openMatch[1]![0]!;
          const fenceLen = openMatch[1]!.length;
          const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
          const lastLineStripped = stripBlockquotePrefixes(doc.line(endLine).text, blockquoteDepth);
          const hasClosingFence = endLine > startLine && closeRe.test(lastLineStripped.text);
          const codeEndLine = hasClosingFence ? endLine - 1 : endLine;

          for (let ln = startLine + 1; ln <= codeEndLine; ln++) {
            const lnObj = doc.line(ln);
            const s = stripBlockquotePrefixes(lnObj.text, blockquoteDepth);
            for (let k = s.offset; k < lnObj.text.length; k++) {
              emitChar(lnObj.text[k]!, lnObj.from + k, lnObj.from + k + 1, null, null, false, true);
            }
            emitLineBreak(lnObj.to, true);
          }
        } else {
          // Indented code block: strip up to 4 leading spaces or 1 tab.
          for (let ln = startLine; ln <= endLine; ln++) {
            const lnObj = doc.line(ln);
            const s = stripBlockquotePrefixes(lnObj.text, blockquoteDepth);
            const indentMatch = /^(?:\t| {1,4})/.exec(s.text);
            const startOff = s.offset + (indentMatch ? indentMatch[0].length : 0);
            for (let k = startOff; k < lnObj.text.length; k++) {
              emitChar(lnObj.text[k]!, lnObj.from + k, lnObj.from + k + 1, null, null, false, true);
            }
            emitLineBreak(lnObj.to, true);
          }
        }
        const plainEnd = chars.length;
        if (plainEnd > plainStart) {
          blocks.push({
            type: 'code',
            startLine,
            endLine,
            headingAnchor: currentHeadingAnchor,
            plainStart,
            plainEnd,
          });
        }
        continue;
      }

      if (tok.type === 'table') {
        const tableTok = tok as Tokens.Table;
        const { startLine, endLine } = span;
        const plainStart = chars.length;

        const rowLines: number[] = [startLine];
        for (let r = 0; r < tableTok.rows.length; r++) {
          const rowLn = startLine + 2 + r;
          if (rowLn <= doc.lines) rowLines.push(rowLn);
        }
        for (let ln = startLine; ln <= endLine; ln++) visitedLines.add(ln);

        for (const rowLn of rowLines) {
          const lnObj = doc.line(rowLn);
          const s = stripBlockquotePrefixes(lnObj.text, blockquoteDepth);
          const cells = splitUnescapedTableCells(s.text, lnObj.from + s.offset);
          if (cells.length === 0) continue;
          for (let c = 0; c < cells.length; c++) {
            const cell = cells[c]!;
            if (c > 0) {
              emitChar(' ', cell.from, cell.from, null, null, false, false);
            }
            projectInlineRange(cell.text, 0, cell.text.length, cell.from, null, null, false, emitChar);
          }
          emitLineBreak(lnObj.to);
        }

        const plainEnd = chars.length;
        if (plainEnd > plainStart) {
          blocks.push({
            type: 'table',
            startLine,
            endLine,
            headingAnchor: currentHeadingAnchor,
            plainStart,
            plainEnd,
          });
        }
        continue;
      }

      if (tok.type === 'blockquote') {
        const bqTok = tok as Tokens.Blockquote;
        if (Array.isArray(bqTok.tokens) && bqTok.tokens.length > 0) {
          walkTokens(bqTok.tokens, blockquoteDepth + 1, null);
        }
        continue;
      }

      if (tok.type === 'list') {
        const listTok = tok as Tokens.List;
        for (const item of listTok.items) {
          const itemLn = (item as Tokens.ListItem & SourceLineTokenMeta).__sourceLine ?? null;
          if (Array.isArray(item.tokens) && item.tokens.length > 0) {
            walkTokens(item.tokens, blockquoteDepth, itemLn);
          }
        }
        continue;
      }

      if (tok.type === 'paragraph' || tok.type === 'text' || tok.type === 'html') {
        const { startLine, endLine } = span;
        if (tok.type === 'html') {
          const trimmedHtml = (typeof tok.raw === 'string' ? tok.raw : '').trim();
          if (trimmedHtml.startsWith('<!--') && trimmedHtml.endsWith('-->')) {
            for (let ln = startLine; ln <= endLine; ln++) visitedLines.add(ln);
            continue;
          }
        }
        const plainStart = chars.length;
        for (let ln = startLine; ln <= endLine; ln++) {
          if (visitedLines.has(ln)) continue;
          visitedLines.add(ln);

          const lnObj = doc.line(ln);
          const s = stripBlockquotePrefixes(lnObj.text, blockquoteDepth);
          let lineContentOff = s.offset;
          let lineContent = s.text;

          if (listItemFirstLine === ln) {
            const listPrefix = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/.exec(lineContent);
            if (listPrefix) {
              lineContentOff += listPrefix[0].length;
              lineContent = lineContent.slice(listPrefix[0].length);
            }
          }

          if (!lineContent.trim()) continue;

          // Obsidian callout header inside blockquote (`> [!note] Custom Title`)
          if (blockquoteDepth > 0 && ln === startLine) {
            const calloutMatch = CALLOUT_HEADER_RE.exec(lineContent.trim());
            if (calloutMatch) {
              const calloutType = calloutMatch[1]!.trim();
              const customTitle = calloutMatch[2]!.trim();
              if (customTitle) {
                const titlePos = lineContent.indexOf(customTitle);
                projectInlineRange(
                  lineContent,
                  titlePos >= 0 ? titlePos : 0,
                  titlePos >= 0 ? titlePos + customTitle.length : lineContent.length,
                  lnObj.from + lineContentOff,
                  null,
                  null,
                  false,
                  emitChar,
                );
                emitLineBreak(lnObj.to);
              } else if (calloutType) {
                const label = calloutType[0]!.toUpperCase() + calloutType.slice(1).toLowerCase();
                const typeIdx = lineContent.indexOf(calloutType);
                const base = lnObj.from + lineContentOff + Math.max(0, typeIdx);
                for (let k = 0; k < label.length; k++) {
                  emitChar(label[k]!, base + k, Math.min(lnObj.to, base + k + 1), null, null, false, false);
                }
                emitLineBreak(lnObj.to);
              }
              continue;
            }
          }

          const beforeLineLen = chars.length;
          projectInlineRange(
            lineContent,
            0,
            lineContent.length,
            lnObj.from + lineContentOff,
            null,
            null,
            false,
            emitChar,
          );
          if (chars.length > beforeLineLen) {
            emitLineBreak(lnObj.to);
          }
        }
        const plainEnd = chars.length;
        if (plainEnd > plainStart) {
          blocks.push({
            type: tok.type,
            startLine,
            endLine,
            headingAnchor: currentHeadingAnchor,
            plainStart,
            plainEnd,
          });
        }
      }
    }
  };

  walkTokens(tokens, 0, null);

  const fullText = chars.join('');
  for (let i = 0; i < headings.length; i++) {
    let sectionEnd = fullText.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= headings[i]!.level) {
        sectionEnd = headings[j]!.start;
        break;
      }
    }
    headings[i]!.sectionEnd = sectionEnd;
  }

  return {
    fullText,
    headings,
    runs,
    charSrcStart,
    charSrcEnd,
    charAtomicFrom,
    charAtomicTo,
    blocks,
  };
}

/**
 * Maps a `[plainStart, plainEnd)` range in `index.fullText` to a CodeMirror 6
 * source range `[from, to]`. Snaps boundaries across atomic Live-Preview inline
 * widgets (`[[wikilink]]`, `[label](url)`) so `Decoration.mark` wraps the
 * rendered widget on inactive lines.
 */
export function mapPlainRangeToSourceRange(
  index: SourceMappedPlainTextIndex,
  plainStart: number,
  plainEnd: number,
): { from: number; to: number } | null {
  const len = index.fullText.length;
  if (len === 0) return null;
  const s = Math.max(0, Math.min(plainStart, len));
  const e = Math.max(s, Math.min(plainEnd, len));
  if (e <= s) return null;

  let from = index.charSrcStart[s];
  let to = index.charSrcEnd[e - 1];
  if (from === undefined || to === undefined) return null;

  const startAtomic = index.charAtomicFrom[s];
  if (startAtomic !== null && startAtomic !== undefined) {
    from = Math.min(from, startAtomic);
  }
  const endAtomic = index.charAtomicTo[e - 1];
  if (endAtomic !== null && endAtomic !== undefined) {
    to = Math.max(to, endAtomic);
  }

  return to > from ? { from, to } : null;
}

/**
 * Maps a CodeMirror 6 source selection `[srcFrom, srcTo]` into rendered plain
 * text space using `SourceMappedPlainTextIndex`, returning an anchor with
 * rendered `quoteExact`, `quotePrefix`, `quoteSuffix`, `startOffset`,
 * `endOffset`, and `headingAnchor`.
 */
export function extractSourceSelectionAnchorFromIndex(
  index: SourceMappedPlainTextIndex,
  srcFrom: number,
  srcTo: number,
  meta: ExtractedAnchorMeta = {},
): ExtractedTextAnchor | null {
  if (srcTo <= srcFrom || index.fullText.length === 0) return null;

  let firstPlain = -1;
  let lastPlain = -1;
  for (let i = 0; i < index.fullText.length; i++) {
    const cs = index.charSrcStart[i]!;
    const ce = index.charSrcEnd[i]!;
    // Skip zero-width synthetic separators unless already inside the range.
    if (ce <= cs) continue;
    if (ce > srcFrom && cs < srcTo) {
      if (firstPlain === -1) firstPlain = i;
      lastPlain = i;
    } else if (cs >= srcTo && firstPlain !== -1) {
      break;
    }
  }

  if (firstPlain === -1 || lastPlain < firstPlain) return null;

  // Trim trailing synthetic block newline if the user dragged to line end.
  let plainStart = firstPlain;
  let plainEnd = lastPlain + 1;
  while (plainEnd > plainStart && index.fullText[plainEnd - 1] === '\n') {
    const nlStart = index.charSrcStart[plainEnd - 1]!;
    const nlEnd = index.charSrcEnd[plainEnd - 1]!;
    if (nlStart >= srcTo || nlEnd > srcTo) {
      plainEnd--;
    } else {
      break;
    }
  }

  const rawQuote = index.fullText.slice(plainStart, plainEnd);
  if (!rawQuote.trim()) return null;

  // Trim leading/trailing newlines if selection boundary landed between blocks.
  const trimLead = rawQuote.length - rawQuote.replace(/^\n+/, '').length;
  const trimTrail = rawQuote.length - rawQuote.replace(/\n+$/, '').length;
  plainStart += trimLead;
  plainEnd -= trimTrail;
  if (plainEnd <= plainStart) return null;

  const quoteExact = index.fullText.slice(plainStart, plainEnd);
  if (!quoteExact.trim()) return null;

  const quotePrefix = index.fullText.slice(
    Math.max(0, plainStart - CONTEXT_WINDOW_CHARS),
    plainStart,
  );
  const quoteSuffix = index.fullText.slice(
    plainEnd,
    Math.min(index.fullText.length, plainEnd + CONTEXT_WINDOW_CHARS),
  );
  const heading = findHeadingAtOffset(index.headings, plainStart);

  return {
    ...meta,
    quoteExact,
    quotePrefix,
    quoteSuffix,
    startOffset: plainStart,
    endOffset: plainEnd,
    headingAnchor: heading && heading.id ? heading.id : null,
    headingLabel: heading && heading.text ? heading.text : null,
  };
}

/**
 * Convenience wrapper building `SourceMappedPlainTextIndex` for `doc` and
 * extracting a rendered-space anchor for source selection `[srcFrom, srcTo]`.
 * When `renderedIndex` (e.g. from Read mode's DOM) is also supplied, aligns
 * `startOffset/endOffset/prefix/suffix/headingAnchor` to exact Read-mode
 * rendered offsets while keeping the section hint from `doc`.
 */
export function extractSourceSelectionAnchor(
  doc: Text,
  srcFrom: number,
  srcTo: number,
  meta: ExtractedAnchorMeta = {},
  renderedIndex?: PlainTextIndex | null,
): ExtractedTextAnchor | null {
  const index = buildSourceMappedPlainTextIndex(doc);
  const base = extractSourceSelectionAnchorFromIndex(index, srcFrom, srcTo, meta);
  if (!base) return null;
  if (!renderedIndex || !renderedIndex.fullText) return base;
  return alignExtractedAnchorToRenderedIndex(base, renderedIndex);
}

/**
 * Aligns a source-derived `ExtractedTextAnchor` to an exact Read-mode DOM
 * `PlainTextIndex` using the shared 3-tier cascade (guarded by `headingAnchor`).
 */
export function alignExtractedAnchorToRenderedIndex(
  anchor: ExtractedTextAnchor,
  renderedIndex: PlainTextIndex,
): ExtractedTextAnchor {
  let res = reanchorAnnotation(renderedIndex, {
    quoteExact: anchor.quoteExact,
    quotePrefix: anchor.quotePrefix,
    quoteSuffix: anchor.quoteSuffix,
    startOffset: anchor.startOffset,
    endOffset: anchor.endOffset,
    headingAnchor: anchor.headingAnchor,
  });

  if (res.status === 'exact_offset' && anchor.headingAnchor) {
    const hitHeading = findHeadingAtOffset(renderedIndex.headings, res.start);
    if (hitHeading?.id !== anchor.headingAnchor) {
      const targetHeading = renderedIndex.headings.find((h) => h.id === anchor.headingAnchor);
      const hintOffset = targetHeading ? targetHeading.start : renderedIndex.fullText.length;
      const retry = reanchorAnnotation(renderedIndex, {
        quoteExact: anchor.quoteExact,
        quotePrefix: anchor.quotePrefix,
        quoteSuffix: anchor.quoteSuffix,
        startOffset: hintOffset,
        endOffset: hintOffset,
        headingAnchor: anchor.headingAnchor,
      });
      if (retry.status !== 'orphaned') {
        res = retry;
      }
    }
  }

  if (res.status === 'orphaned' || res.end <= res.start) {
    return anchor;
  }

  const { fullText, headings } = renderedIndex;
  const quotePrefix = fullText.slice(Math.max(0, res.start - CONTEXT_WINDOW_CHARS), res.start);
  const quoteSuffix = fullText.slice(res.end, Math.min(fullText.length, res.end + CONTEXT_WINDOW_CHARS));
  const heading = findHeadingAtOffset(headings, res.start);

  return {
    ...anchor,
    quoteExact: res.matchedText || anchor.quoteExact,
    quotePrefix,
    quoteSuffix,
    startOffset: res.start,
    endOffset: res.end,
    headingAnchor: heading && heading.id ? heading.id : anchor.headingAnchor,
    headingLabel: heading && heading.text ? heading.text : anchor.headingLabel,
  };
}

/**
 * Re-anchors one annotation against a `SourceMappedPlainTextIndex` using the
 * shared 3-tier cascade from `@pocketagent/protocol` (PA-281), guarding Tier 1
 * against cross-section drift via `headingAnchor` (derived from
 * `annotateMarkedBlockSourceLines`).
 */
export function reanchorAnnotationInSourceIndex(
  index: SourceMappedPlainTextIndex,
  ann: NoteAnnotation,
): { reanchor: ReanchorResult; sourceRange: { from: number; to: number } | null } {
  const selector = {
    quoteExact: ann.quote.exact,
    quotePrefix: ann.quote.prefix,
    quoteSuffix: ann.quote.suffix,
    startOffset: ann.startOffset,
    endOffset: ann.endOffset,
    headingAnchor: ann.headingAnchor,
  };

  let res = reanchorAnnotation(index, selector);

  // Guard Tier 1: stored `startOffset` is a rendered-space hint, so if a raw
  // offset collision landed under a different heading than `ann.headingAnchor`,
  // force Tier 2/3 context + heading scoring so Read and Live always agree.
  if (res.status === 'exact_offset' && ann.headingAnchor) {
    const hitHeading = findHeadingAtOffset(index.headings, res.start);
    if (hitHeading?.id !== ann.headingAnchor) {
      const targetHeading = index.headings.find((h) => h.id === ann.headingAnchor);
      const hintOffset = targetHeading ? targetHeading.start : index.fullText.length;
      const retry = reanchorAnnotation(index, {
        ...selector,
        startOffset: hintOffset,
        endOffset: hintOffset,
      });
      if (retry.status !== 'orphaned') {
        res = retry;
      }
    }
  }

  if (res.status === 'orphaned') {
    return { reanchor: res, sourceRange: null };
  }

  const sourceRange = mapPlainRangeToSourceRange(index, res.start, res.end);
  if (!sourceRange) {
    return {
      reanchor: {
        status: 'orphaned',
        tier: 0,
        start: ann.startOffset,
        end: ann.endOffset,
        matchedText: '',
        similarity: 0,
      },
      sourceRange: null,
    };
  }

  return { reanchor: res, sourceRange };
}

// ---------------------------------------------------------------------------
// Tracked editor annotation state & live `changes.mapPos` mapping

export interface TrackedEditorAnnotation {
  annotation: NoteAnnotation;
  /** Current live primary range in CM6 doc offsets, or `null` when unanchored/deleted. */
  primary: { from: number; to: number } | null;
  /** Current live secondary ranges for `matchAll` callouts. */
  secondaries: Array<{ from: number; to: number }>;
  /** Initial source range captured at last sync/anchor for diffing. */
  anchoredRange: { from: number; to: number } | null;
  /** Last re-anchor status (or `'deleted'` when range collapsed during editing). */
  status: ReanchorStatus | 'deleted';
  /** True if live edits shifted or modified this annotation's mapped range since last sync. */
  dirty: boolean;
  /** True if live edits directly modified characters inside this annotation's primary span since last sync. */
  editedInside: boolean;
  /** Monotonic `editSeq` of the last user edit that shifted or touched this entry's primary span. */
  lastEditSeq: number;
}

export interface EditorAnnotationsResolutionSummary {
  resolved: ResolvedAnnotationEntry[];
  orphaned: NoteAnnotation[];
}

export interface EditorAnnotationsContext {
  busy: boolean;
  readOnly: boolean;
  noteRenderContext: NoteRenderContext | null;
  onOpenPopover: (
    annIds: string[],
    activeId: string,
    isSecondary: boolean,
    rect: AnchoredRect,
    mode: 'hover' | 'pinned',
  ) => void;
  onHoverLeave: () => void;
  onSwitchToPopover: (annotation: NoteAnnotation) => void;
  onEdit: (annotation: NoteAnnotation) => void;
  onDelete: (annotation: NoteAnnotation) => void;
  /** PA-285: Opens an ink annotation in Read mode when its compact Live Preview widget is clicked. */
  onOpenInkInReadMode?: (annotation: NoteAnnotation) => void;
}

const DEFAULT_EDITOR_ANNOTATIONS_CONTEXT: EditorAnnotationsContext = {
  busy: false,
  readOnly: false,
  noteRenderContext: null,
  onOpenPopover: () => undefined,
  onHoverLeave: () => undefined,
  onSwitchToPopover: () => undefined,
  onEdit: () => undefined,
  onDelete: () => undefined,
  onOpenInkInReadMode: () => undefined,
};

export interface EditorAnnotationsState {
  annotations: readonly NoteAnnotation[];
  tracked: readonly TrackedEditorAnnotation[];
  visible: boolean;
  pulsedId: string | null;
  hasUserEdits: boolean;
  /** Monotonic counter incremented on every user edit (and external reload) to guard in-flight write-back syncs. */
  editSeq: number;
  context: EditorAnnotationsContext;
  resolutionSeq: number;
}

export interface MarkEditorAnnotationsSyncedPayload {
  annotations: readonly NoteAnnotation[];
  /** `editSeq` captured when the synced batch was computed; `hasUserEdits` only clears when no edits occurred since. */
  syncedEditSeq?: number;
  /** Annotation IDs whose stored anchors were updated by this batch write-back. */
  updatedIds?: readonly string[];
}

export const setEditorAnnotationsEffect = StateEffect.define<{
  annotations: readonly NoteAnnotation[];
  forceReanchor?: boolean;
}>();
export const setEditorAnnotationsVisibleEffect = StateEffect.define<boolean>();
export const setEditorAnnotationsContextEffect = StateEffect.define<EditorAnnotationsContext>();
export const setEditorAnnotationPulseEffect = StateEffect.define<string | null>();
export const markEditorAnnotationsSyncedEffect = StateEffect.define<
  readonly NoteAnnotation[] | MarkEditorAnnotationsSyncedPayload
>();

function anchorOneInIndex(
  index: SourceMappedPlainTextIndex,
  ann: NoteAnnotation,
): TrackedEditorAnnotation {
  if (ann.deleted === true || ann.anchorType !== 'text' || ann.kind === 'ink') {
    return {
      annotation: ann,
      primary: null,
      secondaries: [],
      anchoredRange: null,
      status: 'orphaned',
      dirty: false,
      editedInside: false,
      lastEditSeq: 0,
    };
  }

  const { reanchor, sourceRange } = reanchorAnnotationInSourceIndex(index, ann);
  if (!sourceRange || reanchor.status === 'orphaned') {
    return {
      annotation: ann,
      primary: null,
      secondaries: [],
      anchoredRange: null,
      status: 'orphaned',
      dirty: false,
      editedInside: false,
      lastEditSeq: 0,
    };
  }

  const secondaryPlain = findMatchAllOccurrences(index, ann, {
    start: reanchor.start,
    end: reanchor.end,
  });
  const secondaries: Array<{ from: number; to: number }> = [];
  for (const hit of secondaryPlain) {
    const mapped = mapPlainRangeToSourceRange(index, hit.start, hit.end);
    if (mapped) secondaries.push(mapped);
  }

  return {
    annotation: ann,
    primary: sourceRange,
    secondaries,
    anchoredRange: { ...sourceRange },
    status: reanchor.status,
    dirty: false,
    editedInside: false,
    lastEditSeq: 0,
  };
}

function anchorAllFromScratch(
  doc: Text,
  annotations: readonly NoteAnnotation[],
): TrackedEditorAnnotation[] {
  const active = annotations.filter(
    (a) => a.deleted !== true && a.anchorType === 'text' && a.kind !== 'ink',
  );
  if (active.length === 0) return [];
  const index = buildSourceMappedPlainTextIndex(doc);
  return active.map((ann) => anchorOneInIndex(index, ann));
}

function hasVisibleTextInDocRange(doc: Text, from: number, to: number): boolean {
  if (to <= from) return false;
  const raw = doc.sliceString(from, to, '\n');
  if (!raw.trim()) return false;
  return extractPlainTextFromMarkdownInline(raw).trim().length > 0;
}

/**
 * Extracts a Read-mode-compatible `{ resolved, orphaned }` summary from the
 * live CodeMirror annotation state so the right-dock Annotations panel stays
 * in sync as ranges are edited or deleted.
 */
export function summarizeEditorAnnotationsResolution(
  state: EditorState,
): EditorAnnotationsResolutionSummary {
  const annState = state.field(editorAnnotationsStateField, false);
  if (!annState) return { resolved: [], orphaned: [] };

  const resolved: ResolvedAnnotationEntry[] = [];
  const orphaned: NoteAnnotation[] = [];

  for (const entry of annState.tracked) {
    if (entry.annotation.deleted === true || entry.annotation.anchorType !== 'text' || entry.annotation.kind === 'ink') {
      continue;
    }
    if (!entry.primary) {
      orphaned.push(entry.annotation);
      continue;
    }
    const { from, to } = entry.primary;
    const clampedFrom = Math.max(0, Math.min(from, state.doc.length));
    const clampedTo = Math.max(clampedFrom, Math.min(to, state.doc.length));
    resolved.push({
      annotation: entry.annotation,
      reanchor: {
        status: entry.status === 'deleted' ? 'orphaned' : entry.status,
        tier: entry.status === 'exact_offset' ? 1 : entry.status === 'context_matched' ? 2 : 3,
        start: clampedFrom,
        end: clampedTo,
        matchedText: extractPlainTextFromMarkdownInline(
          state.doc.sliceString(clampedFrom, clampedTo, '\n'),
        ),
        similarity: 1,
      },
      secondaryMatches: entry.secondaries.map((s) => ({ start: s.from, end: s.to })),
    });
  }

  return { resolved, orphaned };
}

export interface BatchAnchorWriteBackComputation {
  updates: BatchNoteAnnotationAnchorPatchItem[];
  /** Stored anchor snapshot each emitted update was computed from, keyed by annotation ID. */
  baseAnchorsById: Record<string, StoredAnnotationAnchorSnapshot>;
}

/**
 * Computes changed-only batch anchor write-back items and their pre-update
 * stored-anchor baselines for the saved document.
 *
 * - Returns empty immediately when `hasUserEdits === false` (no-op invariant:
 *   open/close or mode switches produce zero sidecar writes).
 * - Unanchored/deleted entries are skipped (kept in the unanchored bucket;
 *   never overwritten or dropped).
 * - **Never** writes back an untouched tier-3 (`fuzzy_matched`) match — even if
 *   edits elsewhere in the note shifted its mapped positions — so an approximate
 *   fuzzy match can never permanently rewrite `quote.exact`/context/offsets to a
 *   possibly different passage.
 * - Writes back entries whose mapped range actually changed (tier 1/2 shifts or
 *   direct edits inside a span). An untouched entry is included ONLY when it
 *   matched at tier 1 (`exact_offset`) or tier 2 (`context_matched`) with an
 *   exact quote and merely its stored offsets drifted.
 */
export function computeBatchAnchorWriteBackDetailed(
  savedDoc: Text,
  tracked: readonly TrackedEditorAnnotation[],
  hasUserEdits: boolean,
  opts?: { renderedIndex?: PlainTextIndex | null },
): BatchAnchorWriteBackComputation {
  if (!hasUserEdits || tracked.length === 0) {
    return { updates: [], baseAnchorsById: {} };
  }

  const savedIndex = buildSourceMappedPlainTextIndex(savedDoc);
  const updates: BatchNoteAnnotationAnchorPatchItem[] = [];
  const baseAnchorsById: Record<string, StoredAnnotationAnchorSnapshot> = {};

  for (const entry of tracked) {
    const ann = entry.annotation;
    if (ann.deleted === true || ann.anchorType !== 'text' || ann.kind === 'ink') continue;
    if (!entry.primary) continue;

    const isExactOrContext =
      entry.status === 'exact_offset' || entry.status === 'context_matched';
    const isFuzzy = entry.status === 'fuzzy_matched';

    // Never write back an untouched tier-3 fuzzy match.
    if (isFuzzy && !entry.editedInside) continue;
    if (!isExactOrContext && !isFuzzy) continue;

    const rangeShifted =
      !entry.anchoredRange ||
      entry.primary.from !== entry.anchoredRange.from ||
      entry.primary.to !== entry.anchoredRange.to;
    const mappedRangeChanged = entry.dirty && (entry.editedInside || rangeShifted);

    const from = Math.max(0, Math.min(entry.primary.from, savedDoc.length));
    const to = Math.max(from, Math.min(entry.primary.to, savedDoc.length));
    if (to <= from) continue;

    let extracted = extractSourceSelectionAnchorFromIndex(savedIndex, from, to);
    if (!extracted) continue;
    if (extracted.quoteExact.length > MAX_ANNOTATION_QUOTE_EXACT_CHARS) continue;

    if (opts?.renderedIndex && opts.renderedIndex.fullText) {
      extracted = alignExtractedAnchorToRenderedIndex(extracted, opts.renderedIndex);
    }

    if (!mappedRangeChanged) {
      if (!isExactOrContext) continue;
      const offsetsDrifted =
        extracted.startOffset !== ann.startOffset ||
        extracted.endOffset !== ann.endOffset;
      if (!offsetsDrifted || extracted.quoteExact !== ann.quote.exact) continue;
    }

    // Preserve stored `quote.exact` unless the user directly edited inside the span.
    const nextQuoteExact = entry.editedInside ? extracted.quoteExact : ann.quote.exact;

    const changed =
      extracted.startOffset !== ann.startOffset ||
      extracted.endOffset !== ann.endOffset ||
      extracted.headingAnchor !== ann.headingAnchor ||
      nextQuoteExact !== ann.quote.exact ||
      extracted.quotePrefix !== ann.quote.prefix ||
      extracted.quoteSuffix !== ann.quote.suffix;

    if (!changed) continue;

    baseAnchorsById[ann.id] = snapshotStoredAnnotationAnchor(ann);
    updates.push({
      id: ann.id,
      quote: {
        exact: nextQuoteExact,
        prefix: extracted.quotePrefix,
        suffix: extracted.quoteSuffix,
      },
      startOffset: extracted.startOffset,
      endOffset: extracted.endOffset,
      headingAnchor: extracted.headingAnchor,
    });
  }

  return { updates, baseAnchorsById };
}

/**
 * Convenience wrapper returning only the changed-only batch anchor write-back
 * patch items for the saved document.
 */
export function computeBatchAnchorWriteBack(
  savedDoc: Text,
  tracked: readonly TrackedEditorAnnotation[],
  hasUserEdits: boolean,
  opts?: { renderedIndex?: PlainTextIndex | null },
): BatchNoteAnnotationAnchorPatchItem[] {
  return computeBatchAnchorWriteBackDetailed(savedDoc, tracked, hasUserEdits, opts).updates;
}

export const editorAnnotationsStateField = StateField.define<EditorAnnotationsState>({
  create: () => ({
    annotations: [],
    tracked: [],
    visible: true,
    pulsedId: null,
    hasUserEdits: false,
    editSeq: 0,
    context: DEFAULT_EDITOR_ANNOTATIONS_CONTEXT,
    resolutionSeq: 0,
  }),
  update(value, tr) {
    let next = value;
    let changed = false;

    const ensureMutable = (): EditorAnnotationsState => {
      if (!changed) {
        next = { ...next };
        changed = true;
      }
      return next;
    };

    for (const eff of tr.effects) {
      if (eff.is(setEditorAnnotationsContextEffect)) {
        ensureMutable().context = eff.value;
      } else if (eff.is(setEditorAnnotationsVisibleEffect)) {
        if (next.visible !== eff.value) {
          ensureMutable().visible = eff.value;
        }
      } else if (eff.is(setEditorAnnotationPulseEffect)) {
        if (next.pulsedId !== eff.value) {
          ensureMutable().pulsedId = eff.value;
        }
      }
    }

    const isExternalReload = tr.annotation(editorAnnotationsExternalReloadAnnotation) === true;

    if (tr.docChanged) {
      if (isExternalReload) {
        // Outside edit while open (Notes 2 live reload / applyExternalContent):
        // re-anchor every annotation from scratch against the reloaded doc.
        const m = ensureMutable();
        m.tracked = anchorAllFromScratch(tr.newDoc, m.annotations);
        m.hasUserEdits = false;
        m.editSeq = m.editSeq + 1;
        m.resolutionSeq = m.resolutionSeq + 1;
      } else {
        const m = ensureMutable();
        const nextEditSeq = m.editSeq + 1;
        m.editSeq = nextEditSeq;
        const isUndoRedo = tr.isUserEvent('undo') || tr.isUserEvent('redo');
        let membershipChanged = false;
        let lazyUndoIndex: SourceMappedPlainTextIndex | null = null;

        m.tracked = m.tracked.map((entry) => {
          if (!entry.primary) {
            if (isUndoRedo) {
              lazyUndoIndex ??= buildSourceMappedPlainTextIndex(tr.newDoc);
              const restored = anchorOneInIndex(lazyUndoIndex, entry.annotation);
              if (restored.primary) {
                membershipChanged = true;
                return { ...restored, dirty: true, lastEditSeq: nextEditSeq };
              }
            }
            return entry;
          }

          const pFrom = entry.primary.from;
          const pTo = entry.primary.to;
          let editedThisTx = false;
          tr.changes.iterChangedRanges((fromA, toA) => {
            if (editedThisTx) return;
            if (fromA === toA) {
              // Edge insertions at pFrom (assoc=+1) or pTo (assoc=-1) stay outside the span.
              if (fromA > pFrom && fromA < pTo) {
                editedThisTx = true;
              }
            } else if (fromA < pTo && toA > pFrom) {
              editedThisTx = true;
            }
          });

          // Map start with assoc=+1 (insertions right before stay outside) and
          // end with assoc=-1 (insertions right after stay outside).
          const nextFrom = tr.changes.mapPos(pFrom, 1);
          const nextTo = tr.changes.mapPos(pTo, -1);

          if (nextTo <= nextFrom || !hasVisibleTextInDocRange(tr.newDoc, nextFrom, nextTo)) {
            membershipChanged = true;
            return {
              ...entry,
              primary: null,
              secondaries: [],
              status: 'deleted',
              dirty: true,
              editedInside: true,
              lastEditSeq: nextEditSeq,
            };
          }

          const nextSecondaries: Array<{ from: number; to: number }> = [];
          for (const sec of entry.secondaries) {
            const sf = tr.changes.mapPos(sec.from, 1);
            const st = tr.changes.mapPos(sec.to, -1);
            if (st > sf && hasVisibleTextInDocRange(tr.newDoc, sf, st)) {
              nextSecondaries.push({ from: sf, to: st });
            }
          }

          const moved = nextFrom !== pFrom || nextTo !== pTo;
          const touched = moved || editedThisTx;
          return {
            ...entry,
            primary: { from: nextFrom, to: nextTo },
            secondaries: nextSecondaries,
            dirty: entry.dirty || touched,
            editedInside: entry.editedInside || editedThisTx,
            lastEditSeq: touched ? nextEditSeq : entry.lastEditSeq,
          };
        });

        m.hasUserEdits = true;
        if (membershipChanged) {
          m.resolutionSeq = m.resolutionSeq + 1;
        }
      }
    }

    for (const eff of tr.effects) {
      if (eff.is(setEditorAnnotationsEffect)) {
        const m = ensureMutable();
        const incoming = eff.value.annotations;
        m.annotations = incoming;

        if (eff.value.forceReanchor) {
          m.tracked = anchorAllFromScratch(tr.state.doc, incoming);
          m.hasUserEdits = false;
          m.resolutionSeq = m.resolutionSeq + 1;
        } else {
          const prevById = new Map<string, TrackedEditorAnnotation>();
          for (const t of m.tracked) prevById.set(t.annotation.id, t);

          let lazyIndex: SourceMappedPlainTextIndex | null = null;
          const getIndex = (): SourceMappedPlainTextIndex => {
            lazyIndex ??= buildSourceMappedPlainTextIndex(tr.state.doc);
            return lazyIndex;
          };

          const nextTracked: TrackedEditorAnnotation[] = [];
          for (const ann of incoming) {
            if (ann.deleted === true || ann.anchorType !== 'text' || ann.kind === 'ink') continue;
            const prev = prevById.get(ann.id);
            if (prev && storedAnchorSnapshotsEqual(prev.annotation, ann)) {
              if (prev.annotation.matchAll !== ann.matchAll) {
                nextTracked.push(anchorOneInIndex(getIndex(), ann));
              } else {
                nextTracked.push({
                  ...prev,
                  annotation: ann,
                });
              }
            } else {
              nextTracked.push(anchorOneInIndex(getIndex(), ann));
            }
          }
          m.tracked = nextTracked;
          m.resolutionSeq = m.resolutionSeq + 1;
        }
      } else if (eff.is(markEditorAnnotationsSyncedEffect)) {
        const m = ensureMutable();
        const payload: MarkEditorAnnotationsSyncedPayload = Array.isArray(eff.value)
          ? { annotations: eff.value }
          : (eff.value as MarkEditorAnnotationsSyncedPayload);
        const incoming = payload.annotations;
        const syncedEditSeq = payload.syncedEditSeq;
        // Only clear `hasUserEdits` when no user edits happened while the batch PATCH was in flight.
        const hasInFlightEdits = syncedEditSeq !== undefined && m.editSeq !== syncedEditSeq;
        const updatedIdSet = payload.updatedIds ? new Set(payload.updatedIds) : null;

        const prevById = new Map<string, TrackedEditorAnnotation>();
        for (const t of m.tracked) prevById.set(t.annotation.id, t);

        let lazyIndex: SourceMappedPlainTextIndex | null = null;
        const getIndex = (): SourceMappedPlainTextIndex => {
          lazyIndex ??= buildSourceMappedPlainTextIndex(tr.state.doc);
          return lazyIndex;
        };

        let resolutionChanged = false;
        const nextTracked: TrackedEditorAnnotation[] = [];
        const seenIds = new Set<string>();

        for (const ann of incoming) {
          if (ann.deleted === true || ann.anchorType !== 'text' || ann.kind === 'ink') continue;
          seenIds.add(ann.id);
          const prev = prevById.get(ann.id);
          if (!prev) {
            nextTracked.push(anchorOneInIndex(getIndex(), ann));
            resolutionChanged = true;
            continue;
          }

          const anchorUnchanged = storedAnchorSnapshotsEqual(prev.annotation, ann);
          const wasUpdatedByBatch = updatedIdSet ? updatedIdSet.has(ann.id) : !anchorUnchanged;
          const editedAfterBatch = syncedEditSeq !== undefined && prev.lastEditSeq > syncedEditSeq;

          if (wasUpdatedByBatch) {
            if (editedAfterBatch) {
              // User edited/shifted this entry again while the batch PATCH was in flight:
              // preserve `dirty`/`editedInside` and drop `anchoredRange` so the next write-back
              // reconciles against the just-saved server anchor.
              nextTracked.push({
                ...prev,
                annotation: ann,
                anchoredRange: null,
                status: prev.primary ? 'exact_offset' : prev.status,
                dirty: true,
              });
            } else {
              nextTracked.push({
                ...prev,
                annotation: ann,
                anchoredRange: prev.primary ? { ...prev.primary } : null,
                status: prev.primary ? 'exact_offset' : prev.status,
                dirty: false,
                editedInside: false,
              });
            }
          } else if (anchorUnchanged) {
            if (editedAfterBatch || (hasInFlightEdits && prev.dirty)) {
              nextTracked.push({
                ...prev,
                annotation: ann,
              });
            } else {
              nextTracked.push({
                ...prev,
                annotation: ann,
                anchoredRange: prev.primary ? { ...prev.primary } : null,
                dirty: false,
                editedInside: false,
              });
            }
          } else {
            // Another device modified this annotation's stored anchor while our batch was
            // in flight (e.g. dropped on 409 retry): re-anchor from the fresh server anchor.
            nextTracked.push(anchorOneInIndex(getIndex(), ann));
            resolutionChanged = true;
          }
        }

        for (const prev of m.tracked) {
          if (!seenIds.has(prev.annotation.id)) {
            resolutionChanged = true;
          }
        }

        m.annotations = incoming;
        m.tracked = nextTracked;
        if (!hasInFlightEdits) {
          m.hasUserEdits = false;
        }
        if (resolutionChanged) {
          m.resolutionSeq = m.resolutionSeq + 1;
        }
      }
    }

    return next;
  },
});

// ---------------------------------------------------------------------------
// Widgets: end-of-range remark/callout dot & `block: true` InlineCalloutCard

class AnnotationDotWidget extends WidgetType {
  constructor(
    readonly annotation: NoteAnnotation,
    readonly ctx: EditorAnnotationsContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof AnnotationDotWidget &&
      other.annotation.id === this.annotation.id &&
      other.annotation.kind === this.annotation.kind &&
      other.annotation.color === this.annotation.color &&
      other.annotation.calloutStyle === this.annotation.calloutStyle &&
      other.annotation.title === this.annotation.title &&
      other.annotation.body === this.annotation.body &&
      other.annotation.updatedAt === this.annotation.updatedAt
    );
  }

  override toDOM(): HTMLElement {
    const ann = this.annotation;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pa-ann-cm-dot pa-ann-kind-${ann.kind} pa-ann-color-${ann.color}`;
    btn.setAttribute('data-annotation-ui', 'true');
    btn.setAttribute('data-pa-ann-dot', '1');
    btn.setAttribute('data-ann-ids', ann.id);
    btn.setAttribute('data-ann-primary', ann.id);
    btn.setAttribute('data-ann-kind', ann.kind);
    btn.setAttribute('data-ann-color', ann.color);
    const kindLabel = formatAnnotationKindLabel(ann);
    const preview = ann.title?.trim() || formatExcerpt(ann.body || ann.quote.exact, 60);
    btn.title = preview ? `${kindLabel}: ${preview}` : kindLabel;
    btn.setAttribute('aria-label', `Open ${kindLabel.toLowerCase()} annotation`);
    btn.style.setProperty('--pa-ann-dot-color', ANNOTATION_COLOR_META[ann.color].dot);

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const r = btn.getBoundingClientRect();
      this.ctx.onOpenPopover(
        [ann.id],
        ann.id,
        false,
        { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height },
        'pinned',
      );
    });
    btn.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
      const r = btn.getBoundingClientRect();
      this.ctx.onOpenPopover(
        [ann.id],
        ann.id,
        false,
        { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height },
        'hover',
      );
    });
    btn.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
      const rel = e.relatedTarget as Element | null;
      if (rel?.closest?.('[data-annotation-ui="true"]')) return;
      this.ctx.onHoverLeave();
    });

    return btn;
  }

  override ignoreEvent(event: Event): boolean {
    return (
      event.type === 'mousedown' ||
      event.type === 'click' ||
      event.type === 'pointerdown' ||
      event.type === 'mouseup'
    );
  }
}

const inlineCalloutWidgetRoots = new WeakMap<HTMLElement, Root>();

class InlineCalloutBlockWidget extends WidgetType {
  constructor(
    readonly annotation: NoteAnnotation,
    readonly pulsed: boolean,
    readonly ctx: EditorAnnotationsContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof InlineCalloutBlockWidget &&
      other.annotation.id === this.annotation.id &&
      other.annotation.updatedAt === this.annotation.updatedAt &&
      other.annotation.color === this.annotation.color &&
      other.annotation.calloutStyle === this.annotation.calloutStyle &&
      other.annotation.title === this.annotation.title &&
      other.annotation.body === this.annotation.body &&
      other.annotation.matchAll === this.annotation.matchAll &&
      other.annotation.displayMode === this.annotation.displayMode &&
      other.annotation.quote.exact === this.annotation.quote.exact &&
      other.pulsed === this.pulsed &&
      other.ctx.busy === this.ctx.busy &&
      other.ctx.readOnly === this.ctx.readOnly
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const outer = document.createElement('div');
    outer.className = `cm-note-block-host pa-ann-cm-inline-host pa-ann-inline-host${this.pulsed ? ' pa-ann-pulse' : ''}`;
    outer.setAttribute('data-annotation-ui', 'true');
    outer.setAttribute('data-tts-skip', 'true');
    outer.setAttribute('data-ann-host-for', this.annotation.id);
    outer.setAttribute('data-cm-block', 'annotation-callout');

    const inner = document.createElement('div');
    inner.className = 'pa-ann-cm-inline-inner';
    outer.appendChild(inner);

    const root = createRoot(inner);
    inlineCalloutWidgetRoots.set(outer, root);
    root.render(
      createElement(InlineCalloutCard, {
        annotation: this.annotation,
        busy: this.ctx.busy,
        readOnly: this.ctx.readOnly,
        noteRenderContext: this.ctx.noteRenderContext,
        onSwitchToPopover: (ann) => this.ctx.onSwitchToPopover(ann),
        onEdit: (ann) => this.ctx.onEdit(ann),
        onDelete: (ann) => this.ctx.onDelete(ann),
      }),
    );

    // Ask CM6 to re-measure height after collapse/expand clicks in Source mode too.
    outer.addEventListener('click', () => {
      requestAnimationFrame(() => view.requestMeasure());
    });

    return outer;
  }

  override destroy(dom: HTMLElement): void {
    const root = inlineCalloutWidgetRoots.get(dom);
    if (root) {
      inlineCalloutWidgetRoots.delete(dom);
      setTimeout(() => root.unmount(), 0);
    }
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/**
 * PA-285: Compact `"✎ ink"` widget rendered at an ink annotation's block in
 * Live Preview / Source mode. Drawing is Read-mode only; clicking opens Read
 * mode focused on this ink annotation.
 */
class InkBlockWidget extends WidgetType {
  constructor(
    readonly annotation: NoteAnnotation,
    readonly pulsed: boolean,
    readonly ctx: EditorAnnotationsContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof InkBlockWidget &&
      other.annotation.id === this.annotation.id &&
      other.annotation.updatedAt === this.annotation.updatedAt &&
      other.annotation.title === this.annotation.title &&
      other.annotation.inkData?.mode === this.annotation.inkData?.mode &&
      (other.annotation.inkData?.strokes.length ?? 0) === (this.annotation.inkData?.strokes.length ?? 0) &&
      other.pulsed === this.pulsed
    );
  }

  override toDOM(): HTMLElement {
    const ann = this.annotation;
    const host = document.createElement('div');
    host.className = `cm-note-block-host pa-ann-cm-ink-host${this.pulsed ? ' pa-ann-pulse' : ''}`;
    host.setAttribute('data-annotation-ui', 'true');
    host.setAttribute('data-tts-skip', 'true');
    host.setAttribute('data-ann-ink-widget-for', ann.id);
    host.setAttribute('data-cm-block', 'annotation-ink');

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pa-ann-cm-ink-chip';
    btn.setAttribute('data-annotation-ui', 'true');
    const kindLabel = formatAnnotationKindLabel(ann);
    const strokeCount = ann.inkData?.strokes.length ?? 0;
    const detail = ann.title?.trim()
      ? ann.title.trim()
      : strokeCount > 0
        ? `${kindLabel} · ${strokeCount} ${strokeCount === 1 ? 'stroke' : 'strokes'}`
        : kindLabel;
    btn.title = `Open ${detail} in Read mode`;
    btn.setAttribute('aria-label', `Open ${detail} in Read mode`);

    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'pa-ann-cm-ink-glyph';
    badgeSpan.textContent = '✎ ink';
    btn.appendChild(badgeSpan);

    const metaSpan = document.createElement('span');
    metaSpan.className = 'pa-ann-cm-ink-meta';
    metaSpan.textContent = formatExcerpt(detail, 48);
    btn.appendChild(metaSpan);

    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.onOpenInkInReadMode?.(ann);
    });

    host.appendChild(btn);
    return host;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function mapMarkedBlockTypeToTag(type: string): string {
  if (type === 'paragraph') return 'p';
  if (type === 'list_item') return 'li';
  if (type === 'blockquote') return 'blockquote';
  if (type === 'code') return 'pre';
  if (type === 'table') return 'table';
  if (type === 'math' || type === 'html') return 'div';
  return type.toLowerCase();
}

function resolveDiagramImageLineInDoc(doc: Text, targetRef: string): number | null {
  const hashIdx = targetRef.lastIndexOf('#');
  const rawPath = (hashIdx >= 0 ? targetRef.slice(0, hashIdx) : targetRef).replace(/\\/g, '/').trim();
  const targetOcc = hashIdx >= 0 ? Number.parseInt(targetRef.slice(hashIdx + 1), 10) || 0 : 0;
  if (!rawPath) return null;

  const lowerPath = rawPath.toLowerCase();
  const baseName = (lowerPath.split('/').pop() ?? lowerPath).toLowerCase();
  const wikiImgRe = /!\[\[([^[\]\n]+)\]\]/g;
  const mdImgRe = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;

  const matches: number[] = [];
  for (let ln = 1; ln <= doc.lines; ln++) {
    const lineText = doc.line(ln).text;
    let m: RegExpExecArray | null;
    wikiImgRe.lastIndex = 0;
    while ((m = wikiImgRe.exec(lineText)) !== null) {
      const inner = parseWikilinkInner(m[1]!).targetPath.replace(/\\/g, '/').trim().toLowerCase();
      if (inner === lowerPath || inner.endsWith(`/${baseName}`) || inner === baseName) {
        matches.push(ln);
      }
    }
    mdImgRe.lastIndex = 0;
    while ((m = mdImgRe.exec(lineText)) !== null) {
      let href = m[1]!.trim().replace(/^<|>$/g, '').split(/\s+/)[0] ?? '';
      try {
        href = decodeURIComponent(href);
      } catch {
        // keep raw
      }
      const normHref = href.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (normHref === lowerPath || normHref.endsWith(`/${baseName}`) || normHref === baseName) {
        matches.push(ln);
      }
    }
  }

  if (matches.length === 0) return null;
  return matches[Math.min(targetOcc, matches.length - 1)] ?? matches[0]!;
}

/**
 * Resolves the 1-based CM6 line number at which to attach a compact `"✎ ink"`
 * block widget for an ink annotation (diagram, sketch card, or prose ink).
 */
export function resolveInkBlockLineInDoc(
  doc: Text,
  srcIndex: SourceMappedPlainTextIndex,
  ann: NoteAnnotation,
): number | null {
  if (doc.lines === 0) return null;

  if (ann.anchorType === 'image' && ann.targetRef) {
    const imgLine = resolveDiagramImageLineInDoc(doc, ann.targetRef);
    if (imgLine !== null) return imgLine;
  }

  if (ann.anchorType === 'text' && ann.quote.exact.trim().length > 0) {
    const { reanchor, sourceRange } = reanchorAnnotationInSourceIndex(srcIndex, ann);
    if (sourceRange && reanchor.status !== 'orphaned') {
      const anchorPos = Math.max(0, Math.min(Math.max(sourceRange.from, sourceRange.to - 1), doc.length));
      return doc.lineAt(anchorPos).number;
    }
  }

  if (ann.anchorType === 'block' && ann.targetRef && srcIndex.blocks.length > 0) {
    const descriptors: BlockDescriptor[] = srcIndex.blocks.map((blk) => ({
      headingAnchor: blk.headingAnchor,
      tagName: mapMarkedBlockTypeToTag(blk.type),
      textContent: srcIndex.fullText.slice(blk.plainStart, blk.plainEnd),
    }));
    const idx = matchBlockFingerprint(descriptors, ann.targetRef);
    if (idx >= 0) {
      return Math.max(1, Math.min(srcIndex.blocks[idx]!.endLine, doc.lines));
    }
  }

  if (ann.quote.exact.trim().length > 0 && srcIndex.blocks.length > 0) {
    const needle = normalizeBlockTextForHash(ann.quote.exact).slice(0, 60).toLowerCase();
    if (needle.length >= 4) {
      const hit = srcIndex.blocks.find((blk) =>
        normalizeBlockTextForHash(srcIndex.fullText.slice(blk.plainStart, blk.plainEnd))
          .toLowerCase()
          .includes(needle),
      );
      if (hit) {
        return Math.max(1, Math.min(hit.endLine, doc.lines));
      }
    }
  }

  if (ann.headingAnchor) {
    const headingSlugLower = ann.headingAnchor.toLowerCase();
    for (let ln = 1; ln <= doc.lines; ln++) {
      const m = ATX_HEADING_PREFIX_RE.exec(doc.line(ln).text);
      if (m?.[3] && headingSlug(m[3].trim()).toLowerCase() === headingSlugLower) {
        return ln;
      }
    }
  }

  const firstBlock = srcIndex.blocks[0];
  if (firstBlock) {
    return Math.max(1, Math.min(firstBlock.endLine, doc.lines));
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Decoration builder (`StateField<DecorationSet>`)

function findEnclosingCollapsedBlockEnd(
  state: EditorState,
  pos: number,
): number | null {
  const blockLayout = state.field(livePreviewBlockField, false);
  if (!blockLayout) return null;
  let collapsedEnd: number | null = null;
  blockLayout.decorations.between(pos, pos, (from, to, value) => {
    const spec = value.spec as { block?: boolean };
    if (spec.block && from < to && from <= pos && pos < to) {
      collapsedEnd = collapsedEnd === null ? to : Math.max(collapsedEnd, to);
    }
  });
  return collapsedEnd;
}

function isInsideCollapsedBlockReplace(state: EditorState, pos: number): boolean {
  const blockLayout = state.field(livePreviewBlockField, false);
  if (!blockLayout) return false;
  let inside = false;
  blockLayout.decorations.between(pos, pos, (from, to, value) => {
    const spec = value.spec as { block?: boolean };
    if (spec.block && from < to && from <= pos && pos <= to) {
      inside = true;
    }
  });
  return inside;
}

/**
 * Pure builder producing the CodeMirror 6 `DecorationSet` (marks, end-of-range
 * remark/callout dots, and `block: true` inline callout widgets) from
 * `editorAnnotationsStateField` while composing safely with
 * `cm-live-preview.ts` collapsed block widgets.
 */
export function buildEditorAnnotationDecorations(state: EditorState): DecorationSet {
  const annState = state.field(editorAnnotationsStateField, false);
  const liveInkAnnotations = annState
    ? annState.annotations.filter((a) => a.deleted !== true && a.kind === 'ink')
    : [];
  if (
    !annState ||
    !annState.visible ||
    (annState.tracked.length === 0 && liveInkAnnotations.length === 0)
  ) {
    return Decoration.none;
  }

  const docLen = state.doc.length;
  const spanInputs: ResolvedSpanInput[] = [];
  const activePrimaries: Array<{
    annotation: NoteAnnotation;
    from: number;
    to: number;
  }> = [];

  for (const entry of annState.tracked) {
    const ann = entry.annotation;
    if (ann.deleted === true || ann.anchorType !== 'text' || ann.kind === 'ink') continue;
    if (!entry.primary) continue;

    const from = Math.max(0, Math.min(entry.primary.from, docLen));
    const to = Math.max(from, Math.min(entry.primary.to, docLen));
    if (to <= from) continue;

    const createdAtMs = ann.createdAt ? Date.parse(ann.createdAt) || 0 : 0;
    activePrimaries.push({ annotation: ann, from, to });
    spanInputs.push({
      annotationId: ann.id,
      kind: ann.kind,
      color: ann.color,
      calloutStyle: ann.calloutStyle,
      displayMode: ann.displayMode,
      isSecondary: false,
      start: from,
      end: to,
      createdAtMs,
    });

    for (const sec of entry.secondaries) {
      const sf = Math.max(0, Math.min(sec.from, docLen));
      const st = Math.max(sf, Math.min(sec.to, docLen));
      if (st <= sf) continue;
      spanInputs.push({
        annotationId: ann.id,
        kind: ann.kind,
        color: ann.color,
        calloutStyle: ann.calloutStyle,
        displayMode: 'popover',
        isSecondary: true,
        start: sf,
        end: st,
        createdAtMs,
      });
    }
  }

  const partitioned = partitionAnnotationSpans(spanInputs);
  const ranges: Range<Decoration>[] = [];
  const pulsedId = annState.pulsedId;

  // 1. Span marks (`Decoration.mark` with color & kind classes matching Read mode)
  for (const span of partitioned) {
    if (span.end <= span.start) continue;
    const isPulsed = Boolean(pulsedId && span.annIds.includes(pulsedId));
    const cls = [
      'pa-ann-cm-mark',
      'pa-ann-mark',
      `pa-ann-kind-${span.primaryKind}`,
      `pa-ann-color-${span.primaryColor}`,
      span.primaryIsSecondary ? 'pa-ann-secondary' : '',
      isPulsed ? 'pa-ann-pulse' : '',
    ]
      .filter(Boolean)
      .join(' ');

    ranges.push(
      Decoration.mark({
        class: cls,
        attributes: {
          'data-pa-ann-mark': '1',
          'data-ann-ids': span.annIds.join(','),
          'data-ann-primary': span.primaryId,
          'data-ann-kind': span.primaryKind,
          'data-ann-color': span.primaryColor,
          ...(span.primaryIsSecondary ? { 'data-ann-secondary': '1' } : {}),
        },
      }).range(span.start, span.end),
    );
  }

  // 2. End-of-range widget dots for remarks & callouts, plus `block: true`
  //    inline callout cards placed immediately after the containing line.
  const orderedPrimaries = [...activePrimaries].sort(
    (a, b) => a.from - b.from || (a.annotation.id < b.annotation.id ? -1 : 1),
  );

  let blockWidgetOrder = 0;
  for (const item of orderedPrimaries) {
    const { annotation, from, to } = item;
    if (annotation.kind === 'remark' || annotation.kind === 'callout') {
      if (!isInsideCollapsedBlockReplace(state, to)) {
        ranges.push(
          Decoration.widget({
            widget: new AnnotationDotWidget(annotation, annState.context),
            side: 1,
          }).range(to),
        );
      }
    }

    if (annotation.kind === 'callout' && annotation.displayMode === 'inline') {
      const anchorOffset = Math.max(from, to - 1);
      const containingLine = state.doc.lineAt(anchorOffset);
      const collapsedBlockEnd = findEnclosingCollapsedBlockEnd(state, containingLine.to);
      const blockPos = collapsedBlockEnd !== null ? collapsedBlockEnd : containingLine.to;

      ranges.push(
        Decoration.widget({
          widget: new InlineCalloutBlockWidget(
            annotation,
            pulsedId === annotation.id,
            annState.context,
          ),
          block: true,
          side: 10 + blockWidgetOrder++,
        }).range(blockPos),
      );
    }
  }

  // 3. PA-285: Compact `"✎ ink"` block widgets in Live Preview / Source mode
  //    (click opens Read-mode view; drawing is Read-mode only).
  if (liveInkAnnotations.length > 0) {
    const srcIndex = buildSourceMappedPlainTextIndex(state.doc);
    for (const inkAnn of liveInkAnnotations) {
      const lineNum = resolveInkBlockLineInDoc(state.doc, srcIndex, inkAnn);
      if (lineNum === null) continue;
      const safeLine = Math.max(1, Math.min(lineNum, state.doc.lines));
      const containingLine = state.doc.line(safeLine);
      const collapsedBlockEnd = findEnclosingCollapsedBlockEnd(state, containingLine.to);
      const blockPos = collapsedBlockEnd !== null ? collapsedBlockEnd : containingLine.to;

      ranges.push(
        Decoration.widget({
          widget: new InkBlockWidget(inkAnn, pulsedId === inkAnn.id, annState.context),
          block: true,
          side: 10 + blockWidgetOrder++,
        }).range(blockPos),
      );
    }
  }

  return Decoration.set(ranges, true);
}

/**
 * `StateField<DecorationSet>` providing annotation marks, end-of-range widget
 * dots, and `block: true` inline callout widgets to CodeMirror 6.
 */
export const editorAnnotationsDecorationsField = StateField.define<DecorationSet>({
  create(state) {
    return buildEditorAnnotationDecorations(state);
  },
  update(prev, tr) {
    const prevAnn = tr.startState.field(editorAnnotationsStateField, false);
    const nextAnn = tr.state.field(editorAnnotationsStateField, false);
    const prevBlockKey = tr.startState.field(livePreviewBlockField, false)?.activeKey ?? null;
    const nextBlockKey = tr.state.field(livePreviewBlockField, false)?.activeKey ?? null;

    if (
      prevAnn !== nextAnn ||
      tr.docChanged ||
      tr.reconfigured ||
      prevBlockKey !== nextBlockKey
    ) {
      return buildEditorAnnotationDecorations(tr.state);
    }
    return prev;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export interface EditorAnnotationsExtensionOptions {
  initialAnnotations?: readonly NoteAnnotation[];
  visible?: boolean;
  context?: EditorAnnotationsContext;
}

/**
 * Complete CodeMirror 6 extension bundle for Notes annotations in Live & Source
 * modes. Mount AFTER `modeCompartment` so `livePreviewBlockField` has updated
 * before `editorAnnotationsDecorationsField` inspects collapsed block ranges.
 */
function resolveAnnotationOverlayForWidgetRange(
  state: EditorState,
  from: number,
  to: number,
): LivePreviewWidgetOverlay | null {
  const annState = state.field(editorAnnotationsStateField, false);
  if (!annState || !annState.visible || annState.tracked.length === 0) return null;
  const decos = state.field(editorAnnotationsDecorationsField, false);
  if (!decos) return null;

  let hit: LivePreviewWidgetOverlay | null = null;
  decos.between(from, to, (dFrom, dTo, value) => {
    if (hit) return;
    if (dFrom >= dTo) return; // skip point widgets
    if (dFrom <= from && dTo >= to) {
      const spec = value.spec as { class?: string; attributes?: Record<string, string> };
      if (spec.class && spec.attributes?.['data-pa-ann-mark'] === '1') {
        hit = { className: spec.class, attrs: spec.attributes };
      }
    }
  });
  return hit;
}

export function editorAnnotationsExtension(
  opts: EditorAnnotationsExtensionOptions = {},
): Extension {
  const initialAnnotations = opts.initialAnnotations ?? [];
  const visible = opts.visible ?? true;
  const context = opts.context ?? DEFAULT_EDITOR_ANNOTATIONS_CONTEXT;

  return [
    editorAnnotationsStateField.init((state) => ({
      annotations: initialAnnotations,
      tracked: anchorAllFromScratch(state.doc, initialAnnotations),
      visible,
      pulsedId: null,
      hasUserEdits: false,
      editSeq: 0,
      context,
      resolutionSeq: 0,
    })),
    editorAnnotationsDecorationsField,
    livePreviewWidgetOverlayFacet.of({
      resolve: resolveAnnotationOverlayForWidgetRange,
      revision: (state) => {
        const s = state.field(editorAnnotationsStateField, false);
        if (!s) return '';
        const metaKey = s.annotations
          .map((a) => `${a.id}:${a.color}:${a.kind}:${a.displayMode}:${a.updatedAt}`)
          .join(',');
        return `${s.visible ? '1' : '0'}|${s.resolutionSeq}|${s.pulsedId ?? ''}|${metaKey}`;
      },
    }),
  ];
}
