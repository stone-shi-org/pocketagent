import { completionStatus } from '@codemirror/autocomplete';
import {
  EditorSelection,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  type EditorState,
  type Extension,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type Command,
  type DecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view';
import type {
  AutocompleteContextLevel,
  AutocompleteDevice,
  PromptCompletionWireMode,
  VaultIndexNoteItem,
} from '@pocketagent/protocol';
import {
  AutocompleteImpressionTracker,
  type AutocompleteMetricsCollector,
} from '../agent/autocomplete-metrics.js';
import {
  MIN_PERSONAL_WORD_COUNT,
  buildWordDictionary,
  countPersonalWords,
  extractDictionaryToken,
  matchDictionaryWord,
  type WordDictionary,
} from '../agent/dictionary.js';
import { extractNextWord } from '../agent/inline-completion.js';
import { findNextInlineMath, matchBlockMath } from '../agent/math.js';
import {
  buildNgramTable,
  predictNextWords,
  trailingLineWords,
  type BuildNgramOptions,
  type NgramTable,
} from '../agent/ngram.js';
import {
  resolveStillContinuingModelSuffix,
  type PendingModelCompletion,
} from '../agent/prompt-autocomplete.js';
import {
  buildCompletionVocabulary,
  extractJiraKeys,
  extractSymbolsFromText,
  extractTrailingToken,
  matchVocabularyToken,
  type CompletionVocabulary,
} from '../agent/vocabulary.js';
import { isNoteDictationActive } from './cm-dictation.js';
import {
  findFencedCodeBlocks,
  findFrontmatterSpan,
  findGfmTablesInRange,
  findMathBlocks,
  hasTablePipe,
  isLineInsideCodeOrFrontmatter,
  isPosInsideInlineCode,
} from './cm-helpers.js';
import { extractOutlineHeadings } from './outline.js';

/**
 * PA-310 (Epic PA-309, Phase 1): CodeMirror 6 inline ghost-text autocomplete
 * extension for the Markdown note editor (`CodeMirrorNoteEditor`).
 *
 * Strictly zero-network while typing: resolves completions synchronously from
 * browser-local sources (current-note + vault-title vocabulary, current-note
 * n-grams, and the lazily loaded English dictionary boosted by personal words
 * from the current note). Never auto-accepts and never logs note content.
 *
 * Exposes `setNoteModelCompletionEffect` for Phase 2 async model continuations
 * and `noteInlineCompletionObserverFacet` so metrics tracking
 * (`AutocompleteImpressionTracker`) can attach without touching the widget layer.
 */

/** Stricter than PromptBox's (2 / 0.6) so repeated prose phrasing isn't noisy. */
export const NOTE_NGRAM_MIN_COUNT = 3;
export const NOTE_NGRAM_MIN_SHARE = 0.75;
export const NOTE_NGRAM_MAX_TOKENS = 8_000;
export const NOTE_NGRAM_MAX_TOKENS_PER_LINE = 200;

/** Debounce window used by the editor when rebuilding note-local indexes on edit. */
export const NOTE_INLINE_COMPLETION_INDEX_DEBOUNCE_MS = 250;

const NOTE_INDEX_MAX_CHARS = 40_000;
const SYMBOL_CHUNK_CHARS = 4_000;
const NOTE_VOCAB_MAX_SYMBOLS = 250;
const NOTE_VOCAB_MAX_ACRONYMS = 100;
const NOTE_VOCAB_MAX_VAULT_ITEMS = 1_000;
const NOTE_VOCAB_MIN_TERM_LEN = 4;
const NOTE_VOCAB_MAX_HEADING_LEN = 60;
const NOTE_VOCAB_MAX_TITLE_LEN = 80;

export type NoteInlineCompletionSource = 'vocabulary' | 'ngram' | 'dictionary' | 'model';

export interface NoteInlineCompletion {
  /** Document offset where the ghost widget sits and text will be inserted. */
  pos: number;
  /** Line text before `pos` (paired with `fullText` for impression tracking). */
  prefix: string;
  /** `prefix + remainder`, structurally compatible with `ObservedCompletion`. */
  fullText: string;
  /** Exact suffix inserted on full accept (`Tab`). */
  remainder: string;
  /** Suffix rendered in the ghost widget (truncated at first newline + `…`). */
  displayRemainder: string;
  /** Origin of the completion. */
  source: NoteInlineCompletionSource;
  /** True when `remainder` spans additional lines beyond the current line. */
  multiline: boolean;
  /** Optional Phase 2 model metadata propagated for metrics correlation. */
  requestId?: string | null;
  modelId?: string | null;
  wireMode?: PromptCompletionWireMode | null;
  latencyMs?: number | null;
  contextLevel?: AutocompleteContextLevel;
}

export interface NotePendingModelCompletion extends PendingModelCompletion {
  /**
   * Document offset where the request was issued (mapped across edits).
   * Used to prevent a stale completion from matching on a different line.
   */
  basePos?: number;
}

export interface NoteInlineCompletionSources {
  vocabulary?: CompletionVocabulary | null;
  ngramTable?: NgramTable | null;
  wordDictionary?: WordDictionary | null;
}

export interface NoteInlineCompletionState {
  enabled: boolean;
  composing: boolean;
  dismissed: boolean;
  completionOpen: boolean;
  /** PA-318: True while hands-free voice dictation is active in the editor. */
  dictating: boolean;
  sources: NoteInlineCompletionSources;
  modelCompletion: NotePendingModelCompletion | null;
  active: NoteInlineCompletion | null;
  /** True when the cursor is suppressed by Markdown/cursor context guards. */
  suppressed: boolean;
  /** True when a non-suppressed 3+ ASCII letter word is being typed (lazy dict trigger). */
  wantsDictionary: boolean;
}

export interface NoteInlineCompletionChangeSnapshot {
  active: NoteInlineCompletion | null;
  linePrefix: string;
  pos: number;
  suppressed: boolean;
  enabled: boolean;
  state: EditorState;
}

export interface NoteInlineCompletionObserver {
  onChange?: (snapshot: NoteInlineCompletionChangeSnapshot) => void;
  onAccept?: (event: {
    completion: NoteInlineCompletion;
    acceptedChunk: string;
    partial: boolean;
  }) => void;
  onDismiss?: (event: { completion: NoteInlineCompletion }) => void;
  /** Fired when a plain ASCII word is typed and no `wordDictionary` is loaded yet. */
  onNeedDictionary?: () => void;
}

export interface NoteInlineCompletionExtensionOptions {
  enabled?: boolean;
  sources?: NoteInlineCompletionSources;
  observer?: NoteInlineCompletionObserver;
}

export const setNoteInlineCompletionEnabledEffect = StateEffect.define<boolean>();
export const setNoteInlineCompletionSourcesEffect =
  StateEffect.define<NoteInlineCompletionSources>();
export const setNoteInlineCompletionComposingEffect = StateEffect.define<boolean>();
export const setNoteModelCompletionEffect =
  StateEffect.define<NotePendingModelCompletion | null>();
export const dismissNoteInlineCompletionEffect = StateEffect.define<void>();

/**
 * Facet allowing callers (e.g. `CodeMirrorNoteEditor`, Phase 2 model scheduler,
 * or the Metrics ticket's `AutocompleteImpressionTracker`) to subscribe to
 * ghost lifecycle events without mutating the widget layer.
 */
export const noteInlineCompletionObserverFacet = Facet.define<NoteInlineCompletionObserver>();

// ---- Pure line/context guards -----------------------------------------------

/** Trailing text allowed after the collapsed caret: horizontal whitespace and closing punctuation. */
const ALLOWED_AFTER_CURSOR_RE = /^[ \t.,;:!?)\]}"'»›）］｝」』】、。]*$/;

const MATH_DOLLAR_OPEN_ONLY_RE = /^[ \t]{0,3}\$\$[ \t]*$/;
const MATH_BRACKET_OPEN_ONLY_RE = /^[ \t]{0,3}\\\[[ \t]*$/;
const MATH_BRACKET_CLOSE_ONLY_RE = /^[ \t]{0,3}\\\][ \t]*$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)/;
const LEADING_PIPE_RE = /^[ \t]{0,3}\|/;
const TABLE_DELIM_RE =
  /^[ \t]{0,3}\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;
const REF_LINK_DEF_RE = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*/;
const AUTOLINK_URL_RE = /<(?:https?:\/\/|mailto:|ftp:\/\/|file:\/\/)[^>\s]*>?/gi;
const BARE_URL_RE =
  /(?:^|(?<=[\s([{"'<>]))(?:https?:\/\/|mailto:|ftp:\/\/|file:\/\/|www\.)[^\s<>"'`\])}]*/gi;
const TAG_AT_CURSOR_RE = /(^|[ \t])#([\p{L}\p{N}_/-]*)$/u;
const YAML_LINE_RE = /^[ \t]*(?:$|#|- |[A-Za-z0-9_.-]+[ \t]*:)/;
const ACRONYM_RE = /\b([A-Z][A-Z0-9]{3,15})\b/g;

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && text[i] === '\\') {
    backslashes++;
    i--;
  }
  return (backslashes & 1) === 1;
}

interface TextSpan {
  from: number;
  to: number;
}

function collectInlineCodeSpans(lineText: string): TextSpan[] {
  const spans: TextSpan[] = [];
  let i = 0;
  while (i < lineText.length) {
    if (lineText[i] !== '`') {
      i++;
      continue;
    }
    if (isEscapedAt(lineText, i)) {
      i++;
      continue;
    }
    let tickLen = 1;
    while (i + tickLen < lineText.length && lineText[i + tickLen] === '`') tickLen++;
    const needle = '`'.repeat(tickLen);
    let search = i + tickLen;
    let found = -1;
    while (search < lineText.length) {
      const idx = lineText.indexOf(needle, search);
      if (idx === -1) break;
      const prevSame = idx > 0 && lineText[idx - 1] === '`';
      const nextSame = idx + tickLen < lineText.length && lineText[idx + tickLen] === '`';
      if (!prevSame && !nextSame) {
        found = idx;
        break;
      }
      search = idx + 1;
    }
    if (found === -1) {
      i += tickLen;
      continue;
    }
    spans.push({ from: i, to: found + tickLen });
    i = found + tickLen;
  }
  return spans;
}

function isOffsetInSpans(offset: number, spans: readonly TextSpan[]): boolean {
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    if (offset >= s.from && offset < s.to) return true;
  }
  return false;
}

function isPosInsideInlineCodeOrUnclosed(
  lineText: string,
  offset: number,
  closedSpans: readonly TextSpan[],
): boolean {
  if (isPosInsideInlineCode(lineText, offset)) return true;
  // Also suppress while the user is typing inside an unclosed backtick span.
  let i = 0;
  while (i < offset) {
    if (lineText[i] !== '`' || isEscapedAt(lineText, i)) {
      i++;
      continue;
    }
    let tickLen = 1;
    while (i + tickLen < offset && lineText[i + tickLen] === '`') tickLen++;
    const closed = closedSpans.find((s) => s.from === i && s.to <= offset);
    if (closed) {
      i = closed.to;
      continue;
    }
    // Any unescaped opening run starting before `offset` that is not closed before `offset`.
    return true;
  }
  return false;
}

function isLineInsideUnclosedFrontmatter(doc: Text, lineNumber: number): boolean {
  if (doc.lines < 1) return false;
  if (!/^\uFEFF?---[ \t]*$/.test(doc.line(1).text)) return false;
  if (lineNumber === 1) return true;
  let sawYamlKey = false;
  for (let ln = 2; ln <= lineNumber; ln++) {
    const text = doc.line(ln).text;
    if (/^(?:---|\.\.\.)[ \t]*$/.test(text)) return false;
    if (/^[A-Za-z0-9_.-]+[ \t]*:/.test(text)) {
      sawYamlKey = true;
      continue;
    }
    if (ln < lineNumber && !YAML_LINE_RE.test(text)) return false;
    // Allow typing a new YAML key/token on the active line once prior lines look like YAML.
    if (ln === lineNumber && !YAML_LINE_RE.test(text) && !(sawYamlKey && /^[ \t]*[A-Za-z0-9_.-]*$/.test(text))) {
      return false;
    }
  }
  return sawYamlKey || /^[ \t]*$/.test(doc.line(lineNumber).text);
}

function matchFenceClose(text: string, char: '`' | '~', len: number): boolean {
  let i = 0;
  while (i < text.length && i < 3 && (text[i] === ' ' || text[i] === '\t')) i++;
  let count = 0;
  while (i < text.length && text[i] === char) {
    count++;
    i++;
  }
  if (count < len) return false;
  while (i < text.length) {
    if (text[i] !== ' ' && text[i] !== '\t') return false;
    i++;
  }
  return true;
}

function isLineInsideUnclosedFence(doc: Text, startLine: number, lineNumber: number): boolean {
  let inFence: { char: '`' | '~'; len: number } | null = null;
  for (let ln = startLine; ln <= lineNumber; ln++) {
    const text = doc.line(ln).text;
    if (!inFence) {
      const open = FENCE_OPEN_RE.exec(text);
      if (open) {
        const fence = open[1]!;
        const char = fence[0] as '`' | '~';
        if (char === '`' && text.slice(open[0].length).includes('`')) continue;
        inFence = { char, len: fence.length };
      }
    } else if (matchFenceClose(text, inFence.char, inFence.len)) {
      inFence = null;
    }
  }
  return inFence !== null;
}

function isLineInsideMathBlock(
  doc: Text,
  lineNumber: number,
  excludedLineRanges: readonly [number, number][],
): boolean {
  const blocks = findMathBlocks(doc, excludedLineRanges);
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (lineNumber >= b.startLine && lineNumber <= b.endLine) return true;
  }

  // Also cover empty or still-unclosed `$$` / `\[` display math blocks.
  const isExcluded = (ln: number): boolean => {
    for (let i = 0; i < excludedLineRanges.length; i++) {
      const [a, b] = excludedLineRanges[i]!;
      if (ln >= a && ln <= b) return true;
    }
    return false;
  };

  let openKind: 'dollar' | 'bracket' | null = null;
  for (let ln = 1; ln <= lineNumber; ln++) {
    if (isExcluded(ln)) {
      openKind = null;
      continue;
    }
    const text = doc.line(ln).text;
    if (openKind === null) {
      if (MATH_DOLLAR_OPEN_ONLY_RE.test(text)) {
        openKind = 'dollar';
      } else if (MATH_BRACKET_OPEN_ONLY_RE.test(text)) {
        openKind = 'bracket';
      } else if (ln === lineNumber) {
        if (matchBlockMath(text)) return true;
        // Single-line unclosed `$$...` or `\[...`
        if (/^[ \t]{0,3}(?:\$\$(?!\$)|\\\[)/.test(text)) return true;
      }
    } else if (
      (openKind === 'dollar' && MATH_DOLLAR_OPEN_ONLY_RE.test(text)) ||
      (openKind === 'bracket' && MATH_BRACKET_CLOSE_ONLY_RE.test(text))
    ) {
      if (ln === lineNumber) return true;
      openKind = null;
    }
  }
  return openKind !== null;
}

function isPosInsideInlineMath(
  lineText: string,
  offset: number,
  inlineCodeSpans: readonly TextSpan[],
): boolean {
  // 1. Closed inline math spans (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`).
  let search = 0;
  while (search < lineText.length) {
    const match = findNextInlineMath(lineText, search);
    if (!match) break;
    if (isOffsetInSpans(match.start, inlineCodeSpans)) {
      search = match.start + 1;
      continue;
    }
    if (offset >= match.start && offset < match.end) return true;
    search = match.end;
  }

  // 2. Unclosed inline math before `offset` (skipping inline code and closed math spans).
  let i = 0;
  while (i < offset) {
    const codeSpan = inlineCodeSpans.find((s) => s.from === i);
    if (codeSpan) {
      i = codeSpan.to;
      continue;
    }
    const ch = lineText[i];
    if (ch === '\\' && !isEscapedAt(lineText, i)) {
      const next = lineText[i + 1];
      if (next === '(' || next === '[') {
        const closed = findNextInlineMath(lineText, i);
        if (closed && closed.start === i && closed.end <= offset) {
          i = closed.end;
          continue;
        }
        return true;
      }
      i += 2;
      continue;
    }
    if (ch === '$' && !isEscapedAt(lineText, i)) {
      const closed = findNextInlineMath(lineText, i);
      if (closed && closed.start === i) {
        if (closed.end <= offset) {
          i = closed.end;
          continue;
        }
        return offset >= closed.start;
      }
      if (lineText[i + 1] === '$') {
        if (lineText[i + 2] !== '$') return true;
        while (i < offset && lineText[i] === '$') i++;
        continue;
      }
      const prev = i > 0 ? lineText[i - 1] : '';
      const next = lineText[i + 1];
      // Require non-alnum before `$` and non-space/non-digit after `$` so currency
      // like `$5` or `$50` does not suppress subsequent prose completions.
      const prevIsAlnum = prev !== undefined && /[A-Za-z0-9$]/.test(prev);
      const nextStartsMath =
        next !== undefined && next !== ' ' && next !== '\t' && next !== '$' && !/[0-9]/.test(next);
      if (!prevIsAlnum && nextStartsMath) {
        return true;
      }
    }
    i++;
  }
  return false;
}

function isLineInsideTable(
  doc: Text,
  lineNumber: number,
  excludedLineRanges: readonly [number, number][],
): boolean {
  const lineText = doc.line(lineNumber).text;
  if (!hasTablePipe(lineText)) return false;
  // A line starting with `|` (optional 0-3 spaces) is a table row even before its
  // delimiter row has been typed.
  if (LEADING_PIPE_RE.test(lineText)) return true;

  const isExcluded = (ln: number): boolean => {
    for (let i = 0; i < excludedLineRanges.length; i++) {
      const [a, b] = excludedLineRanges[i]!;
      if (ln >= a && ln <= b) return true;
    }
    return false;
  };

  let start = lineNumber;
  while (start > 1 && !isExcluded(start - 1) && hasTablePipe(doc.line(start - 1).text)) {
    start--;
  }
  let end = lineNumber;
  while (end < doc.lines && !isExcluded(end + 1) && hasTablePipe(doc.line(end + 1).text)) {
    end++;
  }

  const tables = findGfmTablesInRange(doc, start, end);
  for (let i = 0; i < tables.length; i++) {
    const t = tables[i]!;
    if (lineNumber >= t.startLine && lineNumber <= t.endLine) return true;
  }
  return false;
}

function isPosInsideMarkdownUrl(
  lineText: string,
  offset: number,
  inlineCodeSpans: readonly TextSpan[],
): boolean {
  // 1. Reference link definition: `[ref]: https://...`
  const refMatch = REF_LINK_DEF_RE.exec(lineText);
  if (refMatch && offset >= refMatch[0].length) {
    return true;
  }

  // 2. Markdown link / image destination: `[label](url)` or `![alt](url)` (closed or unclosed).
  let search = 0;
  while (search < lineText.length - 1) {
    const idx = lineText.indexOf('](', search);
    if (idx === -1) break;
    search = idx + 2;
    if (isEscapedAt(lineText, idx) || isOffsetInSpans(idx, inlineCodeSpans)) continue;
    // Require an opening `[` on the same line before `]`.
    if (lineText.lastIndexOf('[', idx - 1) === -1) continue;
    const destStart = idx + 2;
    if (offset < destStart) continue;

    let j = destStart;
    while (j < lineText.length && (lineText[j] === ' ' || lineText[j] === '\t')) j++;
    let inAngle = j < lineText.length && lineText[j] === '<';
    if (inAngle) j++;
    let depth = 0;
    let quote: '"' | "'" | null = null;
    let closeIdx = -1;

    while (j < lineText.length) {
      const ch = lineText[j]!;
      if (ch === '\\' && j + 1 < lineText.length) {
        j += 2;
        continue;
      }
      if (inAngle) {
        if (ch === '>') inAngle = false;
        j++;
        continue;
      }
      if (quote !== null) {
        if (ch === quote) quote = null;
        j++;
        continue;
      }
      if ((ch === '"' || ch === "'") && j > destStart && (lineText[j - 1] === ' ' || lineText[j - 1] === '\t')) {
        quote = ch;
        j++;
        continue;
      }
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) {
          closeIdx = j;
          break;
        }
        depth--;
      }
      j++;
    }

    if (closeIdx === -1 || offset <= closeIdx) {
      return true;
    }
  }

  // 3. Angle-bracket autolinks: `<https://...>` (closed or unclosed).
  AUTOLINK_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AUTOLINK_URL_RE.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isOffsetInSpans(start, inlineCodeSpans)) continue;
    const closed = match[0].endsWith('>');
    if (closed ? offset > start && offset < end : offset > start && offset <= end) {
      return true;
    }
  }

  // 4. Bare URLs: `https://...`, `http://...`, `mailto:...`, `ftp://...`, `file://...`, `www....`.
  BARE_URL_RE.lastIndex = 0;
  while ((match = BARE_URL_RE.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (isOffsetInSpans(start, inlineCodeSpans)) continue;
    if (offset >= start && offset <= end) {
      return true;
    }
  }

  return false;
}

function isPosInsideWikilinkOrTag(
  beforeCursor: string,
  inlineCodeSpans: readonly TextSpan[],
): boolean {
  const openIdx = beforeCursor.lastIndexOf('[[');
  if (openIdx !== -1 && !isOffsetInSpans(openIdx, inlineCodeSpans)) {
    const tail = beforeCursor.slice(openIdx + 2);
    if (!tail.includes(']') && !tail.includes('[')) {
      return true;
    }
  }
  const tagMatch = TAG_AT_CURSOR_RE.exec(beforeCursor);
  if (tagMatch) {
    const hashOffset = tagMatch.index + (tagMatch[1]?.length ?? 0);
    if (!isOffsetInSpans(hashOffset, inlineCodeSpans)) {
      return true;
    }
  }
  return false;
}

/**
 * Strips leading Markdown blockquote (`>`), list (`- `, `* `, `+ `, `1. `, `1) `),
 * optional task checkbox (`[ ] `), or ATX heading (`# `..`###### `) prefixes
 * from a line fragment so marker-only lines are suppressed and prose n-grams
 * do not treat markers as words.
 */
export function stripLineMarkerPrefix(text: string): string {
  let rest = text;
  while (true) {
    const bq = /^[ \t]*>[ \t]?/.exec(rest);
    if (!bq) break;
    rest = rest.slice(bq[0].length);
  }

  const list = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(rest);
  if (list) {
    rest = rest.slice(list[0].length);
    const task = /^\[[^\]]\](?:[ \t]+|$)/.exec(rest);
    if (task) {
      rest = rest.slice(task[0].length);
    }
  } else {
    const heading = /^[ \t]*#{1,6}(?:[ \t]+|$)/.exec(rest);
    if (heading) {
      rest = rest.slice(heading[0].length);
    }
  }

  return rest;
}

/**
 * Checks whether inline completion should be suppressed at the collapsed cursor
 * position in `doc`, ignoring external flags (`enabled`, `composing`, `dismissed`,
 * `completionStatus`).
 */
export function isNoteCursorSuppressed(doc: Text, pos: number): boolean {
  const line = doc.lineAt(pos);
  const offset = pos - line.from;
  const beforeCursor = line.text.slice(0, offset);
  const afterCursor = line.text.slice(offset);

  if (!ALLOWED_AFTER_CURSOR_RE.test(afterCursor)) {
    return true;
  }

  const contentBeforeCursor = stripLineMarkerPrefix(beforeCursor);
  if (contentBeforeCursor.trim().length === 0) {
    return true;
  }

  if (isLineInsideCodeOrFrontmatter(doc, line.number)) {
    return true;
  }

  const fm = findFrontmatterSpan(doc);
  if (!fm && isLineInsideUnclosedFrontmatter(doc, line.number)) {
    return true;
  }

  const bodyStartLine = fm ? fm.endLine + 1 : 1;
  if (isLineInsideUnclosedFence(doc, bodyStartLine, line.number)) {
    return true;
  }

  const inlineCodeSpans = collectInlineCodeSpans(line.text);
  if (isPosInsideInlineCodeOrUnclosed(line.text, offset, inlineCodeSpans)) {
    return true;
  }

  if (isPosInsideWikilinkOrTag(beforeCursor, inlineCodeSpans)) {
    return true;
  }

  if (isPosInsideMarkdownUrl(line.text, offset, inlineCodeSpans)) {
    return true;
  }

  if (isPosInsideInlineMath(line.text, offset, inlineCodeSpans)) {
    return true;
  }

  const fencedBlocks = findFencedCodeBlocks(doc, bodyStartLine);
  const excludedRanges: Array<[number, number]> = [];
  if (fm) excludedRanges.push([fm.startLine, fm.endLine]);
  for (let i = 0; i < fencedBlocks.length; i++) {
    const b = fencedBlocks[i]!;
    excludedRanges.push([b.startLine, b.endLine]);
  }

  if (isLineInsideMathBlock(doc, line.number, excludedRanges)) {
    return true;
  }

  if (isLineInsideTable(doc, line.number, excludedRanges)) {
    return true;
  }

  return false;
}

// ---- Local completion index builders (zero network) -------------------------

function stripLeadingFrontmatterText(noteText: string): string {
  const lines = noteText.split(/\r\n?|\n/);
  if (lines.length < 2) return noteText;
  if (!/^\uFEFF?---[ \t]*$/.test(lines[0]!)) return noteText;
  let sawYamlKey = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      return lines.slice(i + 1).join('\n');
    }
    if (/^[A-Za-z0-9_.-]+[ \t]*:/.test(line)) {
      sawYamlKey = true;
    }
  }
  return sawYamlKey ? '' : noteText;
}

function extractNoteProseLines(noteText: string): string[] {
  const bounded =
    noteText.length > NOTE_INDEX_MAX_CHARS ? noteText.slice(0, NOTE_INDEX_MAX_CHARS) : noteText;
  const lines = stripLeadingFrontmatterText(bounded).split(/\r\n?|\n/);
  const prose: string[] = [];
  let inFence: { char: '`' | '~'; len: number } | null = null;
  let inMath: 'dollar' | 'bracket' | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (inFence) {
      if (matchFenceClose(raw, inFence.char, inFence.len)) inFence = null;
      continue;
    }
    const fenceOpen = FENCE_OPEN_RE.exec(raw);
    if (fenceOpen) {
      const fence = fenceOpen[1]!;
      const char = fence[0] as '`' | '~';
      if (!(char === '`' && raw.slice(fenceOpen[0].length).includes('`'))) {
        inFence = { char, len: fence.length };
        continue;
      }
    }

    if (inMath) {
      if (
        (inMath === 'dollar' && MATH_DOLLAR_OPEN_ONLY_RE.test(raw)) ||
        (inMath === 'bracket' && MATH_BRACKET_CLOSE_ONLY_RE.test(raw))
      ) {
        inMath = null;
      }
      continue;
    }
    if (MATH_DOLLAR_OPEN_ONLY_RE.test(raw)) {
      inMath = 'dollar';
      continue;
    }
    if (MATH_BRACKET_OPEN_ONLY_RE.test(raw)) {
      inMath = 'bracket';
      continue;
    }
    if (matchBlockMath(raw)) continue;

    if (LEADING_PIPE_RE.test(raw) || TABLE_DELIM_RE.test(raw)) continue;
    if (REF_LINK_DEF_RE.test(raw)) continue;

    const stripped = stripLineMarkerPrefix(raw).trim();
    if (stripped.length > 0) {
      prose.push(stripped);
    }
  }
  return prose;
}

function sanitizePlainVocabTerm(raw: string, maxLen: number): string | null {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed.length < NOTE_VOCAB_MIN_TERM_LEN || trimmed.length > maxLen) return null;
  if (/^[/#@[]/.test(trimmed)) return null;
  if (/[[\]`\r\n<>]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

export interface BuildNoteVocabularyOptions {
  indexNotes?: readonly VaultIndexNoteItem[];
  aliasesByPath?: ReadonlyMap<string, readonly string[]>;
}

/**
 * Builds the mid-word vocabulary for a Markdown note from current-note
 * identifiers, acronyms, Jira keys, and headings plus already-loaded vault
 * note titles and aliases (plain text only; no git branches or slash commands).
 */
export function buildNoteVocabulary(
  noteText: string,
  options: BuildNoteVocabularyOptions = {},
): CompletionVocabulary {
  const bounded =
    noteText.length > NOTE_INDEX_MAX_CHARS ? noteText.slice(0, NOTE_INDEX_MAX_CHARS) : noteText;
  const body = stripLeadingFrontmatterText(bounded);

  const jiraKeys = extractJiraKeys(body);
  const symbolSet = new Set<string>();

  // `extractSymbolsFromText` caps each call at 4,000 chars; walk chunks so longer notes are covered.
  for (let i = 0; i < body.length && symbolSet.size < NOTE_VOCAB_MAX_SYMBOLS; i += SYMBOL_CHUNK_CHARS) {
    const chunk = body.slice(i, i + SYMBOL_CHUNK_CHARS);
    const extracted = extractSymbolsFromText(chunk, NOTE_VOCAB_MAX_SYMBOLS - symbolSet.size);
    for (let j = 0; j < extracted.length; j++) {
      symbolSet.add(extracted[j]!);
    }
  }

  // `extractSymbolsFromText` skips ALLCAPS acronyms; include them explicitly.
  let acronymCount = 0;
  ACRONYM_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ACRONYM_RE.exec(body)) !== null && acronymCount < NOTE_VOCAB_MAX_ACRONYMS) {
    const acronym = match[1]!;
    if (!symbolSet.has(acronym)) {
      symbolSet.add(acronym);
      acronymCount++;
    }
  }

  const headings = extractOutlineHeadings(bounded);
  for (let i = 0; i < headings.length; i++) {
    const term = sanitizePlainVocabTerm(headings[i]!.text, NOTE_VOCAB_MAX_HEADING_LEN);
    if (term) symbolSet.add(term);
  }

  const indexNotes = options.indexNotes ?? [];
  const vaultLimit = Math.min(indexNotes.length, NOTE_VOCAB_MAX_VAULT_ITEMS);
  for (let i = 0; i < vaultLimit; i++) {
    const item = indexNotes[i]!;
    if (!item.isMarkdown) continue;
    const title = sanitizePlainVocabTerm(item.title, NOTE_VOCAB_MAX_TITLE_LEN);
    if (title) symbolSet.add(title);
    for (let j = 0; j < item.aliases.length; j++) {
      const alias = sanitizePlainVocabTerm(item.aliases[j]!, NOTE_VOCAB_MAX_TITLE_LEN);
      if (alias) symbolSet.add(alias);
    }
  }

  if (options.aliasesByPath) {
    for (const aliases of options.aliasesByPath.values()) {
      for (let i = 0; i < aliases.length; i++) {
        const alias = sanitizePlainVocabTerm(aliases[i]!, NOTE_VOCAB_MAX_TITLE_LEN);
        if (alias) symbolSet.add(alias);
      }
    }
  }

  return buildCompletionVocabulary({
    jiraKeys,
    symbols: Array.from(symbolSet),
  });
}

/**
 * Builds the next-word n-gram table strictly from the current note's prose lines
 * using strict `minCount` / `minShare` thresholds so everyday prose stays quiet.
 */
export function buildNoteNgramTable(
  noteText: string,
  options: BuildNgramOptions = {},
): NgramTable {
  const proseLines = extractNoteProseLines(noteText);
  const cappedLines: string[] = [];
  let approxTokens = 0;
  for (let i = 0; i < proseLines.length; i++) {
    const line = proseLines[i]!;
    const words = line.split(/\s+/).length;
    if (approxTokens + words > NOTE_NGRAM_MAX_TOKENS) break;
    cappedLines.push(line);
    approxTokens += words;
  }

  return buildNgramTable(cappedLines, {
    minCount: options.minCount ?? NOTE_NGRAM_MIN_COUNT,
    minShare: options.minShare ?? NOTE_NGRAM_MIN_SHARE,
    maxTokensPerEntry: options.maxTokensPerEntry ?? NOTE_NGRAM_MAX_TOKENS_PER_LINE,
  });
}

/**
 * Counts repeated prose words in the current note (`count >= MIN_PERSONAL_WORD_COUNT`)
 * for boosting `buildWordDictionary`.
 */
export function countNotePersonalWords(noteText: string): Map<string, number> {
  const raw = countPersonalWords(extractNoteProseLines(noteText));
  const filtered = new Map<string, number>();
  for (const [word, count] of raw) {
    if (count >= MIN_PERSONAL_WORD_COUNT) {
      filtered.set(word, count);
    }
  }
  return filtered;
}

function areWordCountMapsEqual(
  a: ReadonlyMap<string, number> | null,
  b: ReadonlyMap<string, number>,
): boolean {
  if (a === null) return false;
  if (a.size !== b.size) return false;
  for (const [word, count] of a) {
    if (b.get(word) !== count) return false;
  }
  return true;
}

export interface NoteLocalIndexCache {
  update: (params: {
    noteText: string;
    indexNotes?: readonly VaultIndexNoteItem[];
    aliasesByPath?: ReadonlyMap<string, readonly string[]>;
    englishWords: readonly string[] | null;
  }) => NoteInlineCompletionSources;
  clear: () => void;
}

/**
 * Incrementally rebuilds only the portions of a note's local completion index
 * whose inputs actually changed (in particular avoiding rebuilding the 40k-word
 * dictionary unless `englishWords` or personal word counts >= 2 changed).
 */
export function createNoteLocalIndexCache(): NoteLocalIndexCache {
  let lastNoteText: string | null = null;
  let lastIndexNotes: readonly VaultIndexNoteItem[] | undefined = undefined;
  let lastAliasesByPath: ReadonlyMap<string, readonly string[]> | undefined = undefined;
  let lastEnglishWords: readonly string[] | null = null;
  let lastPersonalCounts: Map<string, number> | null = null;
  let vocabulary: CompletionVocabulary | null = null;
  let ngramTable: NgramTable | null = null;
  let wordDictionary: WordDictionary | null = null;

  return {
    update({ noteText, indexNotes, aliasesByPath, englishWords }) {
      const noteChanged = noteText !== lastNoteText;
      const vaultChanged = indexNotes !== lastIndexNotes || aliasesByPath !== lastAliasesByPath;
      const dictListChanged = englishWords !== lastEnglishWords;

      if (noteChanged || vaultChanged || vocabulary === null) {
        vocabulary = buildNoteVocabulary(noteText, {
          ...(indexNotes ? { indexNotes } : {}),
          ...(aliasesByPath ? { aliasesByPath } : {}),
        });
      }

      if (noteChanged || ngramTable === null) {
        ngramTable = buildNoteNgramTable(noteText);
      }

      if (englishWords === null) {
        wordDictionary = null;
        if (noteChanged) {
          lastPersonalCounts = null;
        }
      } else {
        const nextPersonal = noteChanged || lastPersonalCounts === null
          ? countNotePersonalWords(noteText)
          : lastPersonalCounts;
        if (dictListChanged || wordDictionary === null || !areWordCountMapsEqual(lastPersonalCounts, nextPersonal)) {
          wordDictionary = buildWordDictionary(englishWords, nextPersonal);
          lastPersonalCounts = nextPersonal;
        }
      }

      lastNoteText = noteText;
      lastIndexNotes = indexNotes;
      lastAliasesByPath = aliasesByPath;
      lastEnglishWords = englishWords;

      return { vocabulary, ngramTable, wordDictionary };
    },
    clear() {
      lastNoteText = null;
      lastIndexNotes = undefined;
      lastAliasesByPath = undefined;
      lastEnglishWords = null;
      lastPersonalCounts = null;
      vocabulary = null;
      ngramTable = null;
      wordDictionary = null;
    },
  };
}

// ---- Completion resolution --------------------------------------------------

function buildCompletion(
  pos: number,
  prefix: string,
  remainder: string,
  source: NoteInlineCompletionSource,
  meta?: NotePendingModelCompletion | null,
): NoteInlineCompletion {
  const newlineIndex = remainder.search(/\r?\n/);
  const multiline = newlineIndex !== -1;
  const displayRemainder = multiline ? `${remainder.slice(0, newlineIndex)}…` : remainder;
  return {
    pos,
    prefix,
    fullText: prefix + remainder,
    remainder,
    displayRemainder,
    source,
    multiline,
    ...(meta?.requestId !== undefined ? { requestId: meta.requestId } : {}),
    ...(meta?.modelId !== undefined ? { modelId: meta.modelId } : {}),
    ...(meta?.wireMode !== undefined ? { wireMode: meta.wireMode } : {}),
    ...(meta?.latencyMs !== undefined ? { latencyMs: meta.latencyMs } : {}),
    ...(meta?.contextLevel !== undefined ? { contextLevel: meta.contextLevel } : {}),
  };
}

/**
 * Strips leading Markdown emphasis punctuation (`*`, `_`, `~`) from the trailing
 * token so typing `**refact` or `**Kube` still resolves `refact` / `Kube`
 * without altering mid-identifier underscores like `foo_bar`.
 */
function stripLeadingEmphasisForTailToken(contentBeforeCursor: string): string {
  return contentBeforeCursor.replace(/(^|[\s("'`])[*_~]+([A-Za-z]+)$/, '$1$2');
}

function extractNoteVocabularyToken(contentBeforeCursor: string): string {
  const raw = extractTrailingToken(contentBeforeCursor);
  if (!raw) return '';
  const stripped = raw.replace(/^[*_~]+/, '');
  if (!stripped) return '';
  // Never match slash commands, `#tags`, or `@mentions` from note inline completion.
  const first = stripped[0];
  if (first === '/' || first === '#' || first === '@') return '';
  return stripped;
}

function extractNoteDictionaryToken(contentBeforeCursor: string): string {
  const direct = extractDictionaryToken(contentBeforeCursor);
  if (direct) return direct;
  const stripped = stripLeadingEmphasisForTailToken(contentBeforeCursor);
  return stripped === contentBeforeCursor ? '' : extractDictionaryToken(stripped);
}

interface ResolveOutcome {
  active: NoteInlineCompletion | null;
  suppressed: boolean;
  wantsDictionary: boolean;
}

function resolveNoteInlineCompletion(
  doc: Text,
  selection: EditorState['selection'],
  opts: {
    enabled: boolean;
    composing: boolean;
    dismissed: boolean;
    completionOpen: boolean;
    dictating: boolean;
    sources: NoteInlineCompletionSources;
    modelCompletion: NotePendingModelCompletion | null;
  },
): ResolveOutcome {
  if (!opts.enabled || opts.composing || opts.dismissed || opts.completionOpen || opts.dictating) {
    return { active: null, suppressed: true, wantsDictionary: false };
  }

  if (selection.ranges.length !== 1 || !selection.main.empty) {
    return { active: null, suppressed: true, wantsDictionary: false };
  }

  const pos = selection.main.head;
  if (isNoteCursorSuppressed(doc, pos)) {
    return { active: null, suppressed: true, wantsDictionary: false };
  }

  const line = doc.lineAt(pos);
  const beforeCursor = line.text.slice(0, pos - line.from);
  const contentBeforeCursor = stripLineMarkerPrefix(beforeCursor);
  const lastCode = contentBeforeCursor.charCodeAt(contentBeforeCursor.length - 1);
  const endsWithHorizontalSpace = lastCode === 32 || lastCode === 9;
  const wantsDictionary =
    !endsWithHorizontalSpace && extractNoteDictionaryToken(contentBeforeCursor) !== '';

  const vocabulary = opts.sources.vocabulary ?? null;
  const ngramTable = opts.sources.ngramTable ?? null;
  const wordDictionary = opts.sources.wordDictionary ?? null;

  if (endsWithHorizontalSpace) {
    if (ngramTable) {
      const words = trailingLineWords(contentBeforeCursor);
      const predicted = predictNextWords(ngramTable, words);
      if (predicted !== null) {
        return {
          active: buildCompletion(pos, beforeCursor, predicted.join(' '), 'ngram'),
          suppressed: false,
          wantsDictionary: false,
        };
      }
    }
  } else {
    // Priority 1: Mid-word vocabulary (current-note identifiers/acronyms/Jira keys/headings + vault titles/aliases).
    const vocabToken = extractNoteVocabularyToken(contentBeforeCursor);
    if (vocabToken && vocabulary) {
      const hit = matchVocabularyToken(vocabToken, vocabulary);
      if (hit !== null) {
        return {
          active: buildCompletion(pos, beforeCursor, hit.value.slice(vocabToken.length), 'vocabulary'),
          suppressed: false,
          wantsDictionary,
        };
      }
    }

    // Priority 2: Current-note n-gram continuation (mid-word prefix or trailing next-word with leading space).
    if (ngramTable) {
      const words = trailingLineWords(contentBeforeCursor);
      if (words.length >= 3) {
        const partial = words[words.length - 1]!;
        const preceding = words.slice(0, -1);
        const midWord = predictNextWords(ngramTable, preceding, { prefixFilter: partial });
        if (midWord !== null) {
          const phrase = midWord.join(' ');
          if (phrase.length > partial.length) {
            return {
              active: buildCompletion(pos, beforeCursor, phrase.slice(partial.length), 'ngram'),
              suppressed: false,
              wantsDictionary,
            };
          }
        }
      }

      if (words.length >= 2) {
        const nextWords = predictNextWords(ngramTable, words);
        if (nextWords !== null) {
          return {
            active: buildCompletion(pos, beforeCursor, ` ${nextWords.join(' ')}`, 'ngram'),
            suppressed: false,
            wantsDictionary,
          };
        }
      }
    }

    // Priority 3: English word dictionary (lowest local priority, ASCII only).
    if (wordDictionary && wantsDictionary) {
      const wordToken = extractNoteDictionaryToken(contentBeforeCursor);
      if (wordToken) {
        const word = matchDictionaryWord(wordToken, wordDictionary);
        if (word !== null) {
          return {
            active: buildCompletion(pos, beforeCursor, word.slice(wordToken.length), 'dictionary'),
            suppressed: false,
            wantsDictionary,
          };
        }
      }
    }
  }

  // Priority 4 (Phase 2 hook): Async model continuation — strictly fills an empty ghost.
  const model = opts.modelCompletion;
  if (model) {
    const sameLine =
      model.basePos === undefined ||
      doc.lineAt(Math.max(0, Math.min(model.basePos, doc.length))).number === line.number;
    if (sameLine) {
      const suffix = resolveStillContinuingModelSuffix(beforeCursor, model);
      if (suffix !== null) {
        return {
          active: buildCompletion(pos, beforeCursor, suffix, 'model', model),
          suppressed: false,
          wantsDictionary,
        };
      }
    }
  }

  return { active: null, suppressed: false, wantsDictionary };
}

function isSameActiveCompletion(
  a: NoteInlineCompletion | null,
  b: NoteInlineCompletion | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pos === b.pos &&
    a.prefix === b.prefix &&
    a.remainder === b.remainder &&
    a.source === b.source &&
    a.requestId === b.requestId &&
    a.modelId === b.modelId &&
    a.wireMode === b.wireMode &&
    a.contextLevel === b.contextLevel
  );
}

// ---- CM6 Widget & StateField ------------------------------------------------

class InlineCompletionGhostWidget extends WidgetType {
  constructor(
    private readonly text: string,
    private readonly source: NoteInlineCompletionSource,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof InlineCompletionGhostWidget &&
      other.text === this.text &&
      other.source === this.source
    );
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-note-inline-completion-ghost';
    span.setAttribute('aria-hidden', 'true');
    span.setAttribute('data-testid', 'note-inline-completion-ghost');
    span.setAttribute('data-source', this.source);
    span.textContent = this.text;
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildInlineCompletionDecorations(state: NoteInlineCompletionState): DecorationSet {
  const active = state.active;
  if (!active || active.displayRemainder.length === 0) return Decoration.none;
  return Decoration.set([
    Decoration.widget({
      widget: new InlineCompletionGhostWidget(active.displayRemainder, active.source),
      side: 1,
    }).range(active.pos),
  ]);
}

function createInitialState(
  editorState: EditorState,
  enabled: boolean,
  sources: NoteInlineCompletionSources,
): NoteInlineCompletionState {
  const completionOpen = completionStatus(editorState) !== null;
  const dictating = isNoteDictationActive(editorState);
  const resolved = resolveNoteInlineCompletion(editorState.doc, editorState.selection, {
    enabled,
    composing: false,
    dismissed: false,
    completionOpen,
    dictating,
    sources,
    modelCompletion: null,
  });
  return {
    enabled,
    composing: false,
    dismissed: false,
    completionOpen,
    dictating,
    sources,
    modelCompletion: null,
    active: resolved.active,
    suppressed: resolved.suppressed,
    wantsDictionary: resolved.wantsDictionary,
  };
}

function mapModelCompletion(
  model: NotePendingModelCompletion | null,
  tr: Transaction,
): NotePendingModelCompletion | null {
  if (!model) return null;
  if (!tr.docChanged && !tr.selection) return model;

  const selection = tr.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return null;

  const pos = selection.main.head;
  const line = tr.state.doc.lineAt(pos);
  let nextBasePos = model.basePos;
  if (nextBasePos !== undefined && tr.docChanged) {
    nextBasePos = tr.changes.mapPos(nextBasePos, -1);
  }
  if (nextBasePos !== undefined) {
    const baseLine = tr.state.doc.lineAt(Math.max(0, Math.min(nextBasePos, tr.state.doc.length)));
    if (baseLine.number !== line.number) return null;
  } else if (tr.selection && !tr.docChanged) {
    return null;
  }

  const beforeCursor = line.text.slice(0, pos - line.from);
  if (resolveStillContinuingModelSuffix(beforeCursor, model) === null) {
    return null;
  }
  if (nextBasePos !== model.basePos) {
    return { ...model, ...(nextBasePos !== undefined ? { basePos: nextBasePos } : {}) };
  }
  return model;
}

export const noteInlineCompletionStateField = StateField.define<NoteInlineCompletionState>({
  create(state) {
    return createInitialState(state, true, {});
  },
  update(value, tr) {
    let enabled = value.enabled;
    let composing = value.composing;
    const selectionMoved =
      tr.selection !== undefined && !tr.startState.selection.eq(tr.newSelection);
    let dismissed = tr.docChanged || selectionMoved ? false : value.dismissed;
    let sources = value.sources;
    let modelCompletion = mapModelCompletion(value.modelCompletion, tr);
    let effectApplied = false;

    for (const effect of tr.effects) {
      if (effect.is(setNoteInlineCompletionEnabledEffect)) {
        enabled = effect.value;
        if (!enabled) {
          modelCompletion = null;
          dismissed = false;
        }
        effectApplied = true;
      } else if (effect.is(setNoteInlineCompletionSourcesEffect)) {
        sources = effect.value;
        effectApplied = true;
      } else if (effect.is(setNoteInlineCompletionComposingEffect)) {
        composing = effect.value;
        effectApplied = true;
      } else if (effect.is(setNoteModelCompletionEffect)) {
        modelCompletion = effect.value;
        if (effect.value !== null) {
          dismissed = false;
        }
        effectApplied = true;
      } else if (effect.is(dismissNoteInlineCompletionEffect)) {
        dismissed = true;
        modelCompletion = null;
        effectApplied = true;
      }
    }

    const completionOpen = completionStatus(tr.state) !== null;
    const completionStatusChanged = completionOpen !== value.completionOpen;
    const dictating = isNoteDictationActive(tr.state);
    const dictatingChanged = dictating !== value.dictating;
    if (dictating && modelCompletion !== null) {
      modelCompletion = null;
    }

    if (
      !tr.docChanged &&
      !selectionMoved &&
      !effectApplied &&
      !completionStatusChanged &&
      !dictatingChanged
    ) {
      return value;
    }

    const resolved = resolveNoteInlineCompletion(tr.state.doc, tr.state.selection, {
      enabled,
      composing,
      dismissed,
      completionOpen,
      dictating,
      sources,
      modelCompletion,
    });

    const nextActive = isSameActiveCompletion(value.active, resolved.active)
      ? value.active
      : resolved.active;

    if (
      enabled === value.enabled &&
      composing === value.composing &&
      dismissed === value.dismissed &&
      completionOpen === value.completionOpen &&
      dictating === value.dictating &&
      sources === value.sources &&
      modelCompletion === value.modelCompletion &&
      nextActive === value.active &&
      resolved.suppressed === value.suppressed &&
      resolved.wantsDictionary === value.wantsDictionary
    ) {
      return value;
    }

    return {
      enabled,
      composing,
      dismissed,
      completionOpen,
      dictating,
      sources,
      modelCompletion,
      active: nextActive,
      suppressed: resolved.suppressed,
      wantsDictionary: resolved.wantsDictionary,
    };
  },
  provide: (field) => EditorView.decorations.from(field, buildInlineCompletionDecorations),
});

// ---- Commands & keymap ------------------------------------------------------

function getActionableCompletion(view: EditorView): NoteInlineCompletion | null {
  if (view.composing) return null;
  const field = view.state.field(noteInlineCompletionStateField, false);
  if (!field || !field.active || field.composing || field.dismissed || field.dictating) return null;
  if (completionStatus(view.state) !== null) return null;
  const sel = view.state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return null;
  if (field.active.pos !== sel.main.head) return null;
  return field.active;
}

function insertCompletionChunk(
  view: EditorView,
  completion: NoteInlineCompletion,
  chunk: string,
  partial: boolean,
): boolean {
  if (!chunk) return false;
  const observers = view.state.facet(noteInlineCompletionObserverFacet);
  for (let i = 0; i < observers.length; i++) {
    observers[i]?.onAccept?.({ completion, acceptedChunk: chunk, partial });
  }
  const insert =
    chunk.includes('\n') || chunk.includes('\r') ? Text.of(chunk.split(/\r\n?|\n/)) : chunk;
  view.dispatch({
    changes: { from: completion.pos, to: completion.pos, insert },
    selection: EditorSelection.cursor(completion.pos + insert.length),
    userEvent: 'input.complete',
  });
  return true;
}

/** Accepts the entire active inline ghost completion (`Tab`). */
export const acceptNoteInlineCompletion: Command = (view) => {
  const completion = getActionableCompletion(view);
  if (!completion) return false;
  return insertCompletionChunk(view, completion, completion.remainder, false);
};

/** Accepts the next word chunk of the active inline ghost completion (`Ctrl/Alt+ArrowRight`). */
export const acceptNoteInlineCompletionWord: Command = (view) => {
  const completion = getActionableCompletion(view);
  if (!completion) return false;
  const chunk = extractNextWord(completion.remainder);
  if (!chunk) return false;
  return insertCompletionChunk(view, completion, chunk, chunk.length < completion.remainder.length);
};

/** Dismisses the active inline ghost completion until the next edit or cursor move (`Escape`). */
export const dismissNoteInlineCompletion: Command = (view) => {
  const completion = getActionableCompletion(view);
  if (!completion) return false;
  const observers = view.state.facet(noteInlineCompletionObserverFacet);
  for (let i = 0; i < observers.length; i++) {
    observers[i]?.onDismiss?.({ completion });
  }
  view.dispatch({
    effects: dismissNoteInlineCompletionEffect.of(undefined),
  });
  return true;
};

const ACTIVE_INLINE_COMPLETION_KEYMAP: readonly KeyBinding[] = [
  { key: 'Tab', run: acceptNoteInlineCompletion },
  { key: 'Ctrl-ArrowRight', run: acceptNoteInlineCompletionWord },
  { key: 'Alt-ArrowRight', run: acceptNoteInlineCompletionWord },
  { key: 'Escape', run: dismissNoteInlineCompletion },
];

const EMPTY_KEYMAP: readonly KeyBinding[] = [];

// ---- ViewPlugin for IME sync & observer notifications -----------------------

const inlineCompletionLifecyclePlugin = ViewPlugin.fromClass(
  class {
    private destroyed = false;
    private composingSyncQueued = false;

    constructor(private readonly view: EditorView) {
      this.notifyDictionaryIfNeeded(view.state);
    }

    update(update: ViewUpdate): void {
      const prev = update.startState.field(noteInlineCompletionStateField, false);
      const next = update.state.field(noteInlineCompletionStateField, false);
      if (!next) return;

      const viewComposing = Boolean(update.view.composing);
      if (viewComposing !== next.composing && !this.composingSyncQueued) {
        this.composingSyncQueued = true;
        queueMicrotask(() => {
          this.composingSyncQueued = false;
          if (this.destroyed) return;
          const cur = this.view.state.field(noteInlineCompletionStateField, false);
          const nowComposing = Boolean(this.view.composing);
          if (cur && cur.composing !== nowComposing) {
            this.view.dispatch({
              effects: setNoteInlineCompletionComposingEffect.of(nowComposing),
            });
          }
        });
      }

      if (
        !prev ||
        prev.active !== next.active ||
        prev.suppressed !== next.suppressed ||
        prev.enabled !== next.enabled ||
        update.docChanged ||
        update.selectionSet
      ) {
        this.notifyDictionaryIfNeeded(update.state);
        const observers = update.state.facet(noteInlineCompletionObserverFacet);
        if (observers.length > 0) {
          const pos = update.state.selection.main.head;
          const line = update.state.doc.lineAt(pos);
          const linePrefix = line.text.slice(0, pos - line.from);
          const snapshot: NoteInlineCompletionChangeSnapshot = {
            active: next.active,
            linePrefix,
            pos,
            suppressed: next.suppressed,
            enabled: next.enabled,
            state: update.state,
          };
          for (let i = 0; i < observers.length; i++) {
            observers[i]?.onChange?.(snapshot);
          }
        }
      }
    }

    destroy(): void {
      this.destroyed = true;
    }

    private notifyDictionaryIfNeeded(state: EditorState): void {
      const field = state.field(noteInlineCompletionStateField, false);
      if (!field || !field.enabled || !field.wantsDictionary || field.sources.wordDictionary) {
        return;
      }
      const observers = state.facet(noteInlineCompletionObserverFacet);
      for (let i = 0; i < observers.length; i++) {
        observers[i]?.onNeedDictionary?.();
      }
    }
  },
);

const composingDomHandlers = EditorView.domEventHandlers({
  compositionstart(_event, view) {
    const cur = view.state.field(noteInlineCompletionStateField, false);
    if (cur && !cur.composing) {
      view.dispatch({ effects: setNoteInlineCompletionComposingEffect.of(true) });
    }
    return false;
  },
  compositionend(_event, view) {
    const cur = view.state.field(noteInlineCompletionStateField, false);
    if (!cur || !cur.composing) return false;
    if (!view.composing) {
      view.dispatch({ effects: setNoteInlineCompletionComposingEffect.of(false) });
    } else {
      // CM6 may flip `view.composing` to false right after DOM `compositionend`.
      queueMicrotask(() => {
        if (view.composing) return;
        const latest = view.state.field(noteInlineCompletionStateField, false);
        if (latest && latest.composing) {
          view.dispatch({ effects: setNoteInlineCompletionComposingEffect.of(false) });
        }
      });
    }
    return false;
  },
});

/**
 * Creates the CodeMirror 6 inline ghost-text completion extension bundle.
 *
 * Mount after `noteAutocompleteExtension` so `[[` / `#` popup status and its
 * `Prec.highest` keymap always take precedence over ghost text.
 */
export function noteInlineCompletionExtension(
  options: NoteInlineCompletionExtensionOptions = {},
): Extension {
  const initialEnabled = options.enabled ?? true;
  const initialSources = options.sources ?? {};
  return [
    noteInlineCompletionStateField.init((state) =>
      createInitialState(state, initialEnabled, initialSources),
    ),
    ...(options.observer ? [noteInlineCompletionObserverFacet.of(options.observer)] : []),
    // High-priority keymap is registered strictly while an active ghost exists so
    // `Tab` always falls through to `indentWithTab` on empty/bullet/code lines.
    Prec.high(
      keymap.compute([noteInlineCompletionStateField], (state) => {
        const field = state.field(noteInlineCompletionStateField, false);
        return field && field.active !== null ? ACTIVE_INLINE_COMPLETION_KEYMAP : EMPTY_KEYMAP;
      }),
    ),
    composingDomHandlers,
    inlineCompletionLifecyclePlugin,
  ];
}

// ---- PA-313: Metrics observer & CM6 extension (surface: 'note') -------------

export interface NoteInlineCompletionMetricsOptions {
  collector: Pick<AutocompleteMetricsCollector, 'enqueue' | 'registerTracker' | 'unregisterTracker'>;
  device?: AutocompleteDevice;
  now?: () => number;
  getIncludeText?: () => boolean;
}

export interface NoteInlineCompletionMetricsHandle {
  tracker: AutocompleteImpressionTracker;
  observer: NoteInlineCompletionObserver;
  /** Snapshots any active `>= 300 ms` ghost and unregisters the tracker. */
  dispose: () => void;
}

function completionContextLevel(completion: NoteInlineCompletion | null): AutocompleteContextLevel {
  return completion?.source === 'model' ? (completion.contextLevel ?? 'basic') : 'basic';
}

/**
 * PA-313: Bridges `noteInlineCompletionObserverFacet` callbacks into an
 * `AutocompleteImpressionTracker` configured with `surface: 'note'`.
 *
 * Moving the caret to a different line finalizes the previous impression with
 * empty text first so jumping onto an unrelated line sharing a prefix is never
 * falsely credited as `typed_through`.
 */
export function createNoteInlineCompletionMetricsObserver(
  options: NoteInlineCompletionMetricsOptions,
): NoteInlineCompletionMetricsHandle {
  const device: AutocompleteDevice = options.device ?? 'desktop';
  const tracker = new AutocompleteImpressionTracker({
    collector: options.collector,
    surface: 'note',
    ...(options.now ? { now: options.now } : {}),
    ...(options.getIncludeText ? { getIncludeText: options.getIncludeText } : {}),
  });
  let activeLineNumber: number | null = null;

  const observer: NoteInlineCompletionObserver = {
    onChange(snapshot) {
      const lineNumber = snapshot.state.doc.lineAt(snapshot.pos).number;
      if (activeLineNumber !== null && lineNumber !== activeLineNumber) {
        tracker.observe({
          text: '',
          completion: null,
          device,
          contextLevel: 'basic',
        });
        activeLineNumber = null;
      }
      tracker.observe({
        text: snapshot.linePrefix,
        completion: snapshot.active,
        device,
        contextLevel: completionContextLevel(snapshot.active),
      });
      activeLineNumber = snapshot.active !== null ? lineNumber : null;
    },
    onAccept({ completion, acceptedChunk, partial }) {
      tracker.recordAccept({
        completion,
        text: completion.prefix,
        acceptedChunk,
        partial,
        device,
        contextLevel: completionContextLevel(completion),
      });
      activeLineNumber = null;
    },
    onDismiss({ completion }) {
      tracker.recordDismiss({
        completion,
        text: completion.prefix,
        device,
        contextLevel: completionContextLevel(completion),
      });
      activeLineNumber = null;
    },
  };

  return {
    tracker,
    observer,
    dispose() {
      options.collector.unregisterTracker(tracker);
      activeLineNumber = null;
    },
  };
}

/**
 * PA-313: CM6 extension attaching `AutocompleteImpressionTracker` (`surface: 'note'`)
 * via `noteInlineCompletionObserverFacet` and managing `registerTracker` /
 * `unregisterTracker` across mounts, `view.setState` note switches, and unmounts.
 */
export function noteInlineCompletionMetricsExtension(
  options: NoteInlineCompletionMetricsOptions,
): Extension {
  const handle = createNoteInlineCompletionMetricsObserver(options);
  const plugin = ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        options.collector.registerTracker(handle.tracker);
        const field = view.state.field(noteInlineCompletionStateField, false);
        if (field?.active) {
          const pos = view.state.selection.main.head;
          const line = view.state.doc.lineAt(pos);
          handle.observer.onChange?.({
            active: field.active,
            linePrefix: line.text.slice(0, pos - line.from),
            pos,
            suppressed: field.suppressed,
            enabled: field.enabled,
            state: view.state,
          });
        }
      }

      destroy(): void {
        handle.dispose();
      }
    },
  );
  return [noteInlineCompletionObserverFacet.of(handle.observer), plugin];
}
