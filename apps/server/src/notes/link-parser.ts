import type { NoteBacklinkSyntax, ObsidianLinkStyle } from '@pocketagent/protocol';
import type { ObsidianNewLinkFormat } from './obsidian-config.js';
import { normalizeNoteTag } from './tags.js';

/**
 * PA-193 (Notes 6): Pure Obsidian-compatible Markdown parser, target resolver,
 * unlinked-mention scanner, and link rewriter.
 *
 * Designed to match Obsidian's link/tag/alias/backlink semantics accurately:
 * - YAML frontmatter: `tags`/`tag`, `aliases`/`alias`, and frontmatter `[[wikilinks]]`.
 * - Body exclusions: fenced code blocks (` ``` ` / `~~~`), inline backtick spans,
 *   HTML comments (`<!-- ... -->`), fenced math blocks (`$$ ... $$`), and escaped tokens.
 * - Links: `[[wikilinks]]`, `![[embeds]]` (including escaped table pipes `\|`),
 *   Markdown links `[text](dest)` and embeds `![alt](dest)` (angle-bracket and
 *   balanced-parenthesis destinations, percent-decoded, ignoring external URLs).
 * - Refs: `#Heading` (including nested `#A#B`) and `#^block-id`, plus block ID
 *   definitions `^block-id` and ATX headings with deterministic slugs.
 * - Resolution: same-note `#heading`/`#^block`, exact path, path suffix, shortest
 *   unique basename (preferring Markdown over non-Markdown, same folder, nearest
 *   shared ancestor, shallowest depth, exact case), and frontmatter `aliases:` fallback.
 * - Rewriting: respects `.obsidian/app.json` `useMarkdownLinks` (`linkStyle`) and
 *   `newLinkFormat` (`shortest` | `relative` | `absolute`).
 */

const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const MAX_FRONTMATTER_CHARS = 65_536;
/** CommonMark caps link labels at 999 characters; bounding prevents O(n²) scans on unclosed `[`. */
const MAX_MD_LINK_LABEL_CHARS = 999;
const MAX_MD_LINK_DEST_CHARS = 2_048;
const MAX_MD_LINK_TITLE_CHARS = 512;
const MAX_MD_LINK_BRACKET_DEPTH = 16;
const MAX_MD_LINK_PAREN_DEPTH = 16;
const MAX_WIKILINK_CHARS = 1_024;

export interface ParsedHeading {
  heading: string;
  level: number;
  slug: string;
  line: number;
}

export interface ParsedBlock {
  blockId: string;
  line: number;
}

export interface ParsedTagOccurrence {
  tag: string;
  source: 'frontmatter' | 'inline';
  line: number;
}

export interface ParsedRawLink {
  syntax: NoteBacklinkSyntax;
  isEmbed: boolean;
  rawText: string;
  rawTarget: string;
  heading: string | null;
  blockRef: string | null;
  displayText: string | null;
  line: number;
  startOffset: number;
  endOffset: number;
  context: string;
  inFrontmatter: boolean;
  /** True when a wikilink used `\|` (e.g. inside a Markdown table cell). */
  escapedPipe: boolean;
  /** Optional title preserved on Markdown links `[text](dest "title")`. */
  markdownTitle: string | null;
  /** Original quote delimiter (`"` or `'`) for `markdownTitle` so single-quoted titles containing `"` stay valid. */
  markdownTitleQuote?: '"' | "'" | null;
  /** True when a Markdown link destination used angle brackets `[text](<path with spaces.md>)`. */
  markdownAngleBrackets?: boolean;
}

export interface ParsedKnowledgeMeta {
  docType: string | null;
  track: string | null;
  trackTitle: string | null;
  trackOrder: number | null;
  mastery: number | null;
  lastReviewed: string | null;
  nextReview: string | null;
  lastVerified: string | null;
  ingested: boolean | null;
  sourceUrl: string | null;
  sourceTier: string | null;
  prereqs: string[];
}

export function createEmptyParsedKnowledgeMeta(): ParsedKnowledgeMeta {
  return {
    docType: null,
    track: null,
    trackTitle: null,
    trackOrder: null,
    mastery: null,
    lastReviewed: null,
    nextReview: null,
    lastVerified: null,
    ingested: null,
    sourceUrl: null,
    sourceTier: null,
    prereqs: [],
  };
}

export interface ParsedNoteContent {
  aliases: string[];
  tags: ParsedTagOccurrence[];
  headings: ParsedHeading[];
  blocks: ParsedBlock[];
  links: ParsedRawLink[];
  /** PA-205: Top-level YAML frontmatter scalar values keyed by lowercased key (bounded). */
  frontmatterScalars?: Record<string, string>;
  /** PA-329: Extracted wiki & learning YAML frontmatter fields for `note_knowledge_meta`. */
  knowledgeMeta?: ParsedKnowledgeMeta;
}

export interface TextRange {
  start: number;
  end: number;
}

export interface VaultResolutionIndex {
  files: readonly string[];
  /** Map from vault-relative path -> frontmatter aliases. */
  aliasesByPath: ReadonlyMap<string, readonly string[]>;
}

export interface ResolvedLinkTarget {
  targetPath: string;
  matchedByAlias: boolean;
}

export interface UnlinkedMentionRaw {
  line: number;
  context: string;
  matchStart: number;
  matchEnd: number;
  matchedText: string;
  matchedTerm: string;
  startOffset: number;
  endOffset: number;
}

export function isMarkdownPath(relPath: string): boolean {
  return MARKDOWN_EXT_RE.test(relPath);
}

export function stripMarkdownExt(relPath: string): string {
  return relPath.replace(MARKDOWN_EXT_RE, '');
}

export function baseNameOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

export function parentDirOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(0, idx) : '';
}

export function noteTitleFromPath(relPath: string): string {
  const base = baseNameOf(relPath);
  return isMarkdownPath(base) ? stripMarkdownExt(base) : base;
}

export function fileExtension(relPath: string): string {
  const base = baseNameOf(relPath);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/**
 * Returns `true` when a raw link target uses explicit relative navigation (`./` or `../`).
 */
export function isExplicitRelativeLinkTarget(rawTarget: string): boolean {
  const normalized = rawTarget.trim().replace(/\\/g, '/');
  return normalized.startsWith('./') || normalized.startsWith('../');
}

/**
 * Computes the normalized lookup key for a link's `rawTarget` (its final path
 * segment, stripped of `.md`/`.markdown`, lowercased). Used to index `note_links`
 * in SQLite so file creations/renames only re-resolve links that could possibly
 * match the changed file's basename or aliases.
 */
export function targetNameKey(rawTarget: string): string {
  const cleaned = rawTarget
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  const seg = baseNameOf(cleaned);
  if (!seg || seg === '.' || seg === '..') return '';
  return (isMarkdownPath(seg) ? stripMarkdownExt(seg) : seg).toLowerCase();
}

/**
 * Returns all `targetNameKey` values that could match `relPath` or any of its
 * frontmatter `aliases`.
 */
export function fileTargetKeys(relPath: string, aliases?: readonly string[]): string[] {
  const keys = new Set<string>();
  const base = baseNameOf(relPath.replace(/\\/g, '/'));
  if (base) {
    const baseLower = base.toLowerCase();
    keys.add(baseLower);
    if (isMarkdownPath(base)) {
      keys.add(stripMarkdownExt(base).toLowerCase());
    }
  }
  if (aliases) {
    for (const alias of aliases) {
      const k = targetNameKey(alias);
      if (k) keys.add(k);
    }
  }
  return [...keys];
}

export function headingSlug(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  );
}

function buildLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10 /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineIndex(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

function getLineBounds(
  source: string,
  lineStarts: readonly number[],
  lineIdx: number,
): { start: number; end: number } {
  const start = lineStarts[lineIdx] ?? 0;
  const nextStart = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! : source.length;
  let end = nextStart;
  if (end > start && source.charCodeAt(end - 1) === 10 /* \n */) end--;
  if (end > start && source.charCodeAt(end - 1) === 13 /* \r */) end--;
  return { start, end };
}

/**
 * Extracts a bounded, trimmed single-line context snippet around `[matchStart, matchEnd)`
 * and returns the exact character offsets of the match within `context`.
 */
export function buildLineContext(
  source: string,
  lineStarts: readonly number[],
  matchAbsStart: number,
  matchAbsEnd: number,
  maxChars = 240,
): { line: number; context: string; matchStart: number; matchEnd: number } {
  const lineIdx = offsetToLineIndex(lineStarts, matchAbsStart);
  const { start: lineStart, end: lineEnd } = getLineBounds(source, lineStarts, lineIdx);
  const rawLine = source.slice(lineStart, lineEnd);

  // Trim leading/trailing whitespace while keeping the match inside bounds.
  let trimLeft = 0;
  while (trimLeft < rawLine.length && (rawLine[trimLeft] === ' ' || rawLine[trimLeft] === '\t')) {
    trimLeft++;
  }
  let trimRight = rawLine.length;
  while (trimRight > trimLeft && (rawLine[trimRight - 1] === ' ' || rawLine[trimRight - 1] === '\t')) {
    trimRight--;
  }

  const trimmed = rawLine.slice(trimLeft, trimRight);
  const relStart = Math.max(0, Math.min(trimmed.length, matchAbsStart - lineStart - trimLeft));
  const relEnd = Math.max(relStart, Math.min(trimmed.length, matchAbsEnd - lineStart - trimLeft));

  if (trimmed.length <= maxChars) {
    return {
      line: lineIdx + 1,
      context: trimmed,
      matchStart: relStart,
      matchEnd: relEnd,
    };
  }

  const matchLen = relEnd - relStart;
  const budget = Math.max(20, maxChars - matchLen);
  const leftPad = Math.floor(budget * 0.4);
  let sliceStart = Math.max(0, relStart - leftPad);
  let sliceEnd = Math.min(trimmed.length, sliceStart + maxChars);
  if (sliceEnd - sliceStart < maxChars && sliceStart > 0) {
    sliceStart = Math.max(0, sliceEnd - maxChars);
  }
  if (relEnd > sliceEnd) {
    sliceEnd = Math.min(trimmed.length, relEnd);
  }

  const prefix = sliceStart > 0 ? '…' : '';
  const suffix = sliceEnd < trimmed.length ? '…' : '';
  const context = `${prefix}${trimmed.slice(sliceStart, sliceEnd)}${suffix}`;
  const shift = prefix.length - sliceStart;
  return {
    line: lineIdx + 1,
    context,
    matchStart: Math.max(0, relStart + shift),
    matchEnd: Math.min(context.length, relEnd + shift),
  };
}

function unquoteYamlScalar(raw: string): { value: string; wasQuoted: boolean } {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    const unescaped =
      trimmed.startsWith('"')
        ? inner.replace(/\\(["\\])/g, '$1')
        : inner.replace(/''/g, "'");
    return { value: unescaped.trim(), wasQuoted: true };
  }
  return { value: trimmed, wasQuoted: false };
}

function splitFlowList(inner: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        cur += ch + inner[i + 1]!;
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseFrontmatterSpan(source: string): {
  frontmatterStart: number;
  frontmatterInnerStart: number;
  frontmatterInnerEnd: number;
  bodyStart: number;
} | null {
  const bomOffset = source.startsWith('\uFEFF') ? 1 : 0;
  const len = source.length;
  // Opening line must be `---` followed by optional spaces/tabs and a newline.
  if (!source.startsWith('---', bomOffset)) return null;
  let pos = bomOffset + 3;
  while (pos < len && (source[pos] === ' ' || source[pos] === '\t')) pos++;
  if (pos < len && source[pos] === '\r') pos++;
  if (pos >= len || source[pos] !== '\n') return null;

  const innerStart = pos + 1;
  const searchLimit = Math.min(len, innerStart + MAX_FRONTMATTER_CHARS);
  let lineStart = innerStart;

  while (lineStart <= searchLimit) {
    const nl = source.indexOf('\n', lineStart);
    const lineEndNoNl = nl === -1 ? len : nl > lineStart && source[nl - 1] === '\r' ? nl - 1 : nl;
    const afterLine = nl === -1 ? len : nl + 1;

    // Closing delimiter line is `---` or `...` followed only by spaces/tabs.
    if (
      lineEndNoNl - lineStart >= 3 &&
      (source.startsWith('---', lineStart) || source.startsWith('...', lineStart))
    ) {
      let k = lineStart + 3;
      while (k < lineEndNoNl && (source[k] === ' ' || source[k] === '\t')) k++;
      if (k === lineEndNoNl) {
        let innerEnd = lineStart;
        if (innerEnd > innerStart && source[innerEnd - 1] === '\n') innerEnd--;
        if (innerEnd > innerStart && source[innerEnd - 1] === '\r') innerEnd--;
        return {
          frontmatterStart: bomOffset,
          frontmatterInnerStart: innerStart,
          frontmatterInnerEnd: innerEnd,
          bodyStart: afterLine,
        };
      }
    }

    if (nl === -1) break;
    lineStart = afterLine;
  }
  return null;
}

function addAliasIfValid(raw: string, out: string[], seenLower: Set<string>, splitUnquotedCommas: boolean): void {
  const { value, wasQuoted } = unquoteYamlScalar(raw);
  if (!value || value === 'null' || value === '~') return;
  const parts = !wasQuoted && splitUnquotedCommas ? value.split(',') : [value];
  for (const part of parts) {
    const cleaned = part.trim();
    if (!cleaned || cleaned === 'null' || cleaned === '~') continue;
    const lower = cleaned.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      out.push(cleaned);
    }
  }
}

function addFrontmatterTagsFromRaw(
  raw: string,
  line: number,
  tags: ParsedTagOccurrence[],
  seen: Set<string>,
): void {
  const { value } = unquoteYamlScalar(raw);
  if (!value || value === 'null' || value === '~') return;
  for (const part of value.split(/[,\s]+/)) {
    const norm = normalizeNoteTag(part);
    if (!norm) continue;
    const key = `${norm}:${line}`;
    if (!seen.has(key)) {
      seen.add(key);
      tags.push({ tag: norm, source: 'frontmatter', line });
    }
  }
}

const MAX_KNOWLEDGE_PREREQS = 100;

/**
 * Validates a `YYYY-MM-DD` string as a real calendar date (rejecting e.g. `2026-02-30`).
 */
export function parseIsoCalendarDate(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Linear-time YAML scalar extractor for Knowledge Studio frontmatter fields.
 * Preserves `#` inside URLs and quoted strings while stripping unquoted YAML
 * inline comments (` # ...`).
 */
function parseYamlKnowledgeScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const { value } = unquoteYamlScalar(trimmed);
    return value.length > 0 ? value : null;
  }
  let clean = trimmed;
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === '#' && (i === 0 || clean[i - 1] === ' ' || clean[i - 1] === '\t')) {
      clean = clean.slice(0, i).trim();
      break;
    }
  }
  if (!clean || clean === 'null' || clean === '~') return null;
  return clean;
}

function addKnowledgePrereqIfValid(
  raw: string,
  out: string[],
  seenLower: Set<string>,
): void {
  if (out.length >= MAX_KNOWLEDGE_PREREQS) return;
  const val = parseYamlKnowledgeScalar(raw);
  if (!val) return;
  let target = val;
  if (target.startsWith('![[') && target.endsWith(']]') && target.length > 5) {
    target = parseWikilinkInterior(target.slice(3, -2)).rawTarget;
  } else if (target.startsWith('[[') && target.endsWith(']]') && target.length > 4) {
    target = parseWikilinkInterior(target.slice(2, -2)).rawTarget;
  }
  target = target.trim();
  if (!target || target.length > 512) return;
  const lower = target.toLowerCase();
  if (!seenLower.has(lower)) {
    seenLower.add(lower);
    out.push(target);
  }
}

function extractFlowListInner(rest: string): string | null {
  if (!rest.startsWith('[')) return null;
  let quote: '"' | "'" | null = null;
  for (let i = 1; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < rest.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ']') {
      const after = rest.slice(i + 1).trim();
      if (after === '' || after.startsWith('#')) {
        return rest.slice(1, i).trim();
      }
      return null;
    }
  }
  return null;
}

function applyKnowledgeScalarField(
  meta: ParsedKnowledgeMeta,
  key: string,
  rawRest: string,
): void {
  const val = parseYamlKnowledgeScalar(rawRest);
  if (val === null) return;
  switch (key) {
    case 'type':
      if (val.length <= 64) meta.docType = val.toLowerCase();
      break;
    case 'track':
      if (val.length <= 160) meta.track = val;
      break;
    case 'track_title':
      if (val.length <= 200) meta.trackTitle = val;
      break;
    case 'tracktitle':
      if (meta.trackTitle === null && val.length <= 200) meta.trackTitle = val;
      break;
    case 'order':
    case 'track_order': {
      if (key === 'track_order' && meta.trackOrder !== null) break;
      if (/^-?\d+$/.test(val)) {
        const n = Number(val);
        if (Number.isSafeInteger(n) && n >= -100_000 && n <= 100_000) {
          meta.trackOrder = n;
        }
      }
      break;
    }
    case 'mastery': {
      if (/^\d+$/.test(val)) {
        const n = Number(val);
        if (Number.isInteger(n) && n >= 0 && n <= 4) {
          meta.mastery = n;
        }
      }
      break;
    }
    case 'last_reviewed': {
      const d = parseIsoCalendarDate(val);
      if (d) meta.lastReviewed = d;
      break;
    }
    case 'next_review': {
      const d = parseIsoCalendarDate(val);
      if (d) meta.nextReview = d;
      break;
    }
    case 'last_verified': {
      const d = parseIsoCalendarDate(val);
      if (d) meta.lastVerified = d;
      break;
    }
    case 'ingested': {
      const lower = val.toLowerCase();
      if (lower === 'true') meta.ingested = true;
      else if (lower === 'false') meta.ingested = false;
      break;
    }
    case 'source_url':
      if (val.length <= 2048) meta.sourceUrl = val;
      break;
    case 'source_tier':
      if (val.length <= 64) meta.sourceTier = val.toLowerCase();
      break;
    default:
      break;
  }
}

/**
 * Splits a wikilink's interior (between `[[` and `]]`) handling both plain `|`
 * and table-escaped `\|` alias separators, `#Heading`, and `#^block`.
 */
export function parseWikilinkInterior(inner: string): {
  rawTarget: string;
  heading: string | null;
  blockRef: string | null;
  displayText: string | null;
  escapedPipe: boolean;
} {
  let pipeIdx = -1;
  let escapedPipe = false;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '|') {
      if (i > 0 && inner[i - 1] === '\\') {
        pipeIdx = i - 1;
        escapedPipe = true;
      } else {
        pipeIdx = i;
        escapedPipe = false;
      }
      break;
    }
  }

  const rawBeforePipe = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
  const displayRaw =
    pipeIdx >= 0 ? inner.slice(pipeIdx + (escapedPipe ? 2 : 1)).trim() : '';
  const displayText = displayRaw.length > 0 ? displayRaw : null;

  const hashIdx = rawBeforePipe.indexOf('#');
  const rawTarget = (hashIdx >= 0 ? rawBeforePipe.slice(0, hashIdx) : rawBeforePipe).trim();
  const fragment = hashIdx >= 0 ? rawBeforePipe.slice(hashIdx + 1).trim() : '';

  let heading: string | null = null;
  let blockRef: string | null = null;
  if (fragment) {
    if (fragment.startsWith('^')) {
      blockRef = fragment.slice(1).trim() || null;
    } else {
      heading = fragment;
    }
  }

  return { rawTarget, heading, blockRef, displayText, escapedPipe };
}

function decodeUriSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isEscapedAt(source: string, idx: number): boolean {
  let backslashes = 0;
  for (let i = idx - 1; i >= 0 && source[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 1;
}

/**
 * Computes non-overlapping excluded character spans in the Markdown body:
 * fenced code blocks (` ``` ` / `~~~`), fenced math blocks (`$$`), HTML
 * comments (`<!-- ... -->`), and inline backtick code spans.
 */
function findBodyExcludedRanges(source: string, bodyStart: number): TextRange[] {
  const ranges: TextRange[] = [];
  const len = source.length;
  let i = bodyStart;
  let atLineStart = true;

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  let fenceStart = -1;

  let mathBlockStart = -1;
  // Memoizes the furthest position reached without finding a matching closing
  // backtick run of a given length, keeping unclosed inline backticks O(n).
  const unmatchedTickStop = new Map<number, number>();

  while (i < len) {
    // Handle active fenced code block
    if (fenceChar !== null) {
      if (atLineStart) {
        let j = i;
        let spaces = 0;
        while (j < len && source[j] === ' ' && spaces < 3) {
          j++;
          spaces++;
        }
        let count = 0;
        while (j < len && source[j] === fenceChar) {
          j++;
          count++;
        }
        if (count >= fenceLen) {
          while (j < len && (source[j] === ' ' || source[j] === '\t')) j++;
          if (j >= len || source[j] === '\n' || source[j] === '\r') {
            const lineEnd = j < len && source[j] === '\r' && source[j + 1] === '\n' ? j + 2 : j < len ? j + 1 : j;
            ranges.push({ start: fenceStart, end: lineEnd });
            fenceChar = null;
            fenceLen = 0;
            fenceStart = -1;
            i = lineEnd;
            atLineStart = true;
            continue;
          }
        }
      }
      const nl = source.indexOf('\n', i);
      if (nl === -1) {
        ranges.push({ start: fenceStart, end: len });
        return ranges;
      }
      i = nl + 1;
      atLineStart = true;
      continue;
    }

    // Handle active fenced math block (`$$ ... $$`)
    if (mathBlockStart !== -1) {
      if (atLineStart) {
        let j = i;
        while (j < len && (source[j] === ' ' || source[j] === '\t')) j++;
        if (source[j] === '$' && source[j + 1] === '$') {
          j += 2;
          while (j < len && (source[j] === ' ' || source[j] === '\t')) j++;
          if (j >= len || source[j] === '\n' || source[j] === '\r') {
            const lineEnd = j < len && source[j] === '\r' && source[j + 1] === '\n' ? j + 2 : j < len ? j + 1 : j;
            ranges.push({ start: mathBlockStart, end: lineEnd });
            mathBlockStart = -1;
            i = lineEnd;
            atLineStart = true;
            continue;
          }
        }
      }
      const nl = source.indexOf('\n', i);
      if (nl === -1) {
        ranges.push({ start: mathBlockStart, end: len });
        return ranges;
      }
      i = nl + 1;
      atLineStart = true;
      continue;
    }

    // At start of line, check for opening code fence or math fence
    if (atLineStart) {
      let j = i;
      let spaces = 0;
      while (j < len && source[j] === ' ' && spaces < 3) {
        j++;
        spaces++;
      }
      const ch = source[j];
      if (ch === '`' || ch === '~') {
        let count = 0;
        let k = j;
        while (k < len && source[k] === ch) {
          k++;
          count++;
        }
        if (count >= 3) {
          // Backtick fence info string cannot contain backticks (CommonMark rule).
          const nl = source.indexOf('\n', k);
          const infoEnd = nl === -1 ? len : nl;
          const infoBacktick = ch === '`' ? source.indexOf('`', k) : -1;
          if (ch === '~' || infoBacktick === -1 || infoBacktick >= infoEnd) {
            fenceChar = ch;
            fenceLen = count;
            fenceStart = i;
            if (nl === -1) {
              ranges.push({ start: fenceStart, end: len });
              return ranges;
            }
            i = nl + 1;
            atLineStart = true;
            continue;
          }
        }
      } else if (ch === '$' && source[j + 1] === '$') {
        let k = j + 2;
        while (k < len && (source[k] === ' ' || source[k] === '\t')) k++;
        if (k < len && (source[k] === '\n' || source[k] === '\r')) {
          const nl = source.indexOf('\n', k);
          if (nl !== -1) {
            mathBlockStart = i;
            i = nl + 1;
            atLineStart = true;
            continue;
          }
        }
      }
    }

    // HTML comment `<!-- ... -->`
    if (source[i] === '<' && source.startsWith('<!--', i) && !isEscapedAt(source, i)) {
      const close = source.indexOf('-->', i + 4);
      const end = close >= 0 ? close + 3 : len;
      ranges.push({ start: i, end });
      const nlIdx = source.indexOf('\n', i);
      const hadNewline = nlIdx !== -1 && nlIdx < end;
      i = end;
      atLineStart = hadNewline && i > 0 && source[i - 1] === '\n';
      continue;
    }

    // Inline backtick code span (`` `...` ``, `` ``...`` ``)
    if (source[i] === '`' && !isEscapedAt(source, i)) {
      let tickLen = 0;
      let j = i;
      while (j < len && source[j] === '`') {
        j++;
        tickLen++;
      }
      const prevFailStop = unmatchedTickStop.get(tickLen);
      if (prevFailStop !== undefined && j < prevFailStop) {
        i = j;
        atLineStart = false;
        continue;
      }
      // Search for matching exact-length closing backtick run (stopping on blank line).
      let foundClose = -1;
      let stopPos = len;
      let k = j;
      while (k < len) {
        if (source[k] === '\n') {
          let next = k + 1;
          while (next < len && (source[next] === ' ' || source[next] === '\t' || source[next] === '\r')) {
            next++;
          }
          if (next < len && source[next] === '\n') {
            stopPos = next;
            break; // Blank line terminates paragraph; unclosed backticks are literal.
          }
        }
        if (source[k] === '`') {
          let closeLen = 0;
          let m = k;
          while (m < len && source[m] === '`') {
            m++;
            closeLen++;
          }
          if (closeLen === tickLen) {
            foundClose = m;
            break;
          }
          k = m;
          continue;
        }
        k++;
      }
      if (foundClose !== -1) {
        ranges.push({ start: i, end: foundClose });
        i = foundClose;
        atLineStart = i > 0 && source[i - 1] === '\n';
        continue;
      }
      unmatchedTickStop.set(tickLen, stopPos);
      // Unclosed backtick run — skip past it literally.
      i = j;
      atLineStart = false;
      continue;
    }

    atLineStart = source[i] === '\n';
    i++;
  }

  return ranges;
}

function makeRangeLookup(ranges: readonly TextRange[]): (offset: number) => TextRange | null {
  return (offset: number): TextRange | null => {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const r = ranges[mid]!;
      if (offset < r.start) {
        hi = mid - 1;
      } else if (offset >= r.end) {
        lo = mid + 1;
      } else {
        return r;
      }
    }
    return null;
  };
}

function overlapsAnyRange(ranges: readonly TextRange[], start: number, end: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid]!;
    if (end <= r.start) {
      hi = mid - 1;
    } else if (start >= r.end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function mergeRanges(ranges: TextRange[]): TextRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const cur = ranges[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

interface MarkdownScanState {
  nextCloseBracket: number;
  nextCloseParen: number;
  hasExcluded: boolean;
}

/**
 * Returns `true` when the line starting at `lineStart` begins a new Markdown
 * block (blank line, list item, ATX heading, blockquote) that cannot appear
 * inside an inline link label.
 */
function startsNewBlockAt(source: string, lineStart: number): boolean {
  const len = source.length;
  let k = lineStart;
  while (k < len && (source[k] === ' ' || source[k] === '\t' || source[k] === '\r')) k++;
  if (k >= len || source[k] === '\n') return true; // blank line
  const ch = source[k]!;
  if (ch === '#' || ch === '>') return true;
  if ((ch === '-' || ch === '*' || ch === '+') && (source[k + 1] === ' ' || source[k + 1] === '\t')) {
    return true;
  }
  return false;
}

/**
 * Attempts to parse a Markdown link `[label](dest)` or embed `![alt](dest)`
 * starting at `startIdx`. Returns `null` if not a valid vault-local Markdown link.
 *
 * Strictly bounded (CommonMark 999-char label cap, bounded destination/title/depth,
 * and O(1) lookahead caches for `]` and `)`) so adversarial inputs like `'[ '.repeat(40_000)`,
 * `'[a]('.repeat(40_000)`, or huge task lists stay linear time.
 */
function parseMarkdownLinkAt(
  source: string,
  startIdx: number,
  excludedAt: (offset: number) => TextRange | null,
  scanState: MarkdownScanState,
): {
  isEmbed: boolean;
  displayText: string;
  rawTarget: string;
  heading: string | null;
  blockRef: string | null;
  markdownTitle: string | null;
  markdownTitleQuote: '"' | "'" | null;
  markdownAngleBrackets: boolean;
  endOffset: number;
} | null {
  const len = source.length;
  const isEmbed = source[startIdx] === '!';
  const openBracket = isEmbed ? startIdx + 1 : startIdx;
  if (source[openBracket] !== '[') return null;
  // Do not misparse wikilinks `[[...]]` or `![[...]]`.
  if (source[openBracket + 1] === '[') return null;

  const labelStart = openBracket + 1;
  const labelLimit = Math.min(len, labelStart + MAX_MD_LINK_LABEL_CHARS);

  // O(1) reject when no `]` exists within the label scan window.
  if (scanState.nextCloseBracket !== -1 && scanState.nextCloseBracket < labelStart) {
    scanState.nextCloseBracket = source.indexOf(']', labelStart);
  }
  if (scanState.nextCloseBracket === -1 || scanState.nextCloseBracket >= labelLimit) {
    return null;
  }

  // Find matching `]` for link text (support bounded nested brackets and escaped chars).
  let depth = 1;
  let i = labelStart;
  let closeBracket = -1;
  while (i < labelLimit) {
    if (scanState.hasExcluded) {
      const ex = excludedAt(i);
      if (ex) {
        i = ex.end;
        continue;
      }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '\n') {
      if (startsNewBlockAt(source, i + 1)) return null;
    }
    if (ch === '[') {
      depth++;
      if (depth > MAX_MD_LINK_BRACKET_DEPTH) return null;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        closeBracket = i;
        break;
      }
    }
    i++;
  }
  if (closeBracket === -1) return null;
  if (source[closeBracket + 1] !== '(') return null;

  const displayText = source.slice(labelStart, closeBracket);

  // Parse destination inside `(...)`.
  const destSearchStart = closeBracket + 2;
  const maxClosingParen = Math.min(
    len,
    destSearchStart + MAX_MD_LINK_DEST_CHARS + MAX_MD_LINK_TITLE_CHARS + 32,
  );
  if (scanState.nextCloseParen !== -1 && scanState.nextCloseParen < destSearchStart) {
    scanState.nextCloseParen = source.indexOf(')', destSearchStart);
  }
  if (scanState.nextCloseParen === -1 || scanState.nextCloseParen >= maxClosingParen) {
    return null;
  }

  let j = destSearchStart;
  while (j < maxClosingParen && (source[j] === ' ' || source[j] === '\t')) j++;
  if (j >= maxClosingParen) return null;

  const destLimit = Math.min(len, j + MAX_MD_LINK_DEST_CHARS);
  let rawDest = '';
  let markdownAngleBrackets = false;
  if (source[j] === '<') {
    markdownAngleBrackets = true;
    j++;
    const destStart = j;
    while (j < destLimit && source[j] !== '>' && source[j] !== '\n' && source[j] !== '\r') {
      if (source[j] === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      j++;
    }
    if (j >= destLimit || source[j] !== '>') return null;
    rawDest = source.slice(destStart, j);
    j++; // skip `>`
  } else {
    const destStart = j;
    let parenDepth = 0;
    while (j < destLimit) {
      const ch = source[j]!;
      if (ch === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (ch === '(') {
        parenDepth++;
        if (parenDepth > MAX_MD_LINK_PAREN_DEPTH) return null;
      } else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      j++;
    }
    if (parenDepth !== 0) return null;
    rawDest = source.slice(destStart, j);
  }

  // Optional title `"..."` or `'...'`
  while (j < maxClosingParen && (source[j] === ' ' || source[j] === '\t')) j++;
  let markdownTitle: string | null = null;
  let markdownTitleQuote: '"' | "'" | null = null;
  if (j < maxClosingParen && (source[j] === '"' || source[j] === "'")) {
    const q = source[j] as '"' | "'";
    j++;
    const titleStart = j;
    const titleLimit = Math.min(len, titleStart + MAX_MD_LINK_TITLE_CHARS);
    while (j < titleLimit && source[j] !== q && source[j] !== '\n') {
      if (source[j] === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      j++;
    }
    if (j >= titleLimit || source[j] !== q) return null;
    markdownTitle = source.slice(titleStart, j);
    markdownTitleQuote = q;
    j++;
    while (j < maxClosingParen && (source[j] === ' ' || source[j] === '\t')) j++;
  }

  if (j >= len || source[j] !== ')') return null;
  const endOffset = j + 1;

  const trimmedDest = rawDest.trim();
  if (!trimmedDest) return null;
  // Ignore external URLs (`http:`, `https:`, `mailto:`, `obsidian:`, `data:`, `//host`).
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmedDest) || trimmedDest.startsWith('//')) {
    return null;
  }

  const hashIdx = trimmedDest.indexOf('#');
  const rawPathPart = hashIdx >= 0 ? trimmedDest.slice(0, hashIdx) : trimmedDest;
  const rawFragPart = hashIdx >= 0 ? trimmedDest.slice(hashIdx + 1) : '';
  const decodedTarget = decodeUriSafe(rawPathPart).trim();
  const decodedFrag = decodeUriSafe(rawFragPart).trim();

  let heading: string | null = null;
  let blockRef: string | null = null;
  if (decodedFrag) {
    if (decodedFrag.startsWith('^')) {
      blockRef = decodedFrag.slice(1).trim() || null;
    } else {
      heading = decodedFrag;
    }
  }

  return {
    isEmbed,
    displayText,
    rawTarget: decodedTarget,
    heading,
    blockRef,
    markdownTitle,
    markdownTitleQuote,
    markdownAngleBrackets,
    endOffset,
  };
}

/**
 * Parses a Markdown note into structured frontmatter metadata (aliases, tags,
 * frontmatter wikilinks), body headings, block IDs, inline `#tags`, wikilinks,
 * embeds, and Markdown links — all with exact UTF-16 character offsets and
 * line numbers.
 */
export function parseNoteContent(source: string): ParsedNoteContent {
  const lineStarts = buildLineStarts(source);
  const aliases: string[] = [];
  const seenAliasesLower = new Set<string>();
  const tags: ParsedTagOccurrence[] = [];
  const seenFmTagLine = new Set<string>();
  const headings: ParsedHeading[] = [];
  const blocks: ParsedBlock[] = [];
  const links: ParsedRawLink[] = [];
  const frontmatterScalars: Record<string, string> = {};
  let frontmatterScalarCount = 0;
  const knowledgeMeta = createEmptyParsedKnowledgeMeta();
  const seenPrereqsLower = new Set<string>();

  const fm = parseFrontmatterSpan(source);
  const bodyStart = fm ? fm.bodyStart : 0;

  // 1. Parse YAML frontmatter (tags, aliases, knowledge fields, and frontmatter wikilinks).
  if (fm && fm.frontmatterInnerEnd > fm.frontmatterInnerStart) {
    const fmStartLineIdx = offsetToLineIndex(lineStarts, fm.frontmatterInnerStart);
    const fmEndLineIdx = offsetToLineIndex(lineStarts, Math.max(fm.frontmatterInnerStart, fm.frontmatterInnerEnd - 1));

    let currentListKey: 'tags' | 'aliases' | 'prereqs' | 'other' | null = null;

    for (let li = fmStartLineIdx; li <= fmEndLineIdx; li++) {
      const { start: lStart, end: lEnd } = getLineBounds(source, lineStarts, li);
      const line = source.slice(lStart, lEnd);
      const lineNo = li + 1;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      const keyMatch = /^([A-Za-z0-9_.\- ]+?):(?:[ \t]+(.*))?$/.exec(line);
      if (keyMatch && !/^[ \t]/.test(line)) {
        const key = keyMatch[1]!.trim().toLowerCase();
        const rest = (keyMatch[2] ?? '').trim();

        if (key === 'tags' || key === 'tag') {
          if (rest.length > 0) {
            currentListKey = null;
            if (rest.startsWith('[') && rest.endsWith(']')) {
              const inner = rest.slice(1, -1).trim();
              if (inner) {
                for (const item of splitFlowList(inner)) {
                  addFrontmatterTagsFromRaw(item, lineNo, tags, seenFmTagLine);
                }
              }
            } else {
              addFrontmatterTagsFromRaw(rest, lineNo, tags, seenFmTagLine);
            }
          } else {
            currentListKey = 'tags';
          }
          continue;
        }

        if (key === 'aliases' || key === 'alias') {
          if (rest.length > 0) {
            currentListKey = null;
            if (rest.startsWith('[') && rest.endsWith(']')) {
              const inner = rest.slice(1, -1).trim();
              if (inner) {
                for (const item of splitFlowList(inner)) {
                  addAliasIfValid(item, aliases, seenAliasesLower, false);
                }
              }
            } else {
              addAliasIfValid(rest, aliases, seenAliasesLower, true);
            }
          } else {
            currentListKey = 'aliases';
          }
          continue;
        }

        if (key === 'prereqs') {
          if (rest.length > 0) {
            currentListKey = null;
            const flowInner = extractFlowListInner(rest);
            if (flowInner !== null) {
              if (flowInner.length > 0) {
                for (const item of splitFlowList(flowInner)) {
                  addKnowledgePrereqIfValid(item, knowledgeMeta.prereqs, seenPrereqsLower);
                }
              }
            } else {
              addKnowledgePrereqIfValid(rest, knowledgeMeta.prereqs, seenPrereqsLower);
            }
            // Preserve frontmatter `[[wikilinks]]` indexing so backlinks, rename rewrites,
            // and unresolved-link diagnostics include prerequisite links.
            scanFrontmatterWikilinksOnLine(source, lineStarts, lStart, lEnd, links);
          } else {
            currentListKey = 'prereqs';
          }
          continue;
        }

        currentListKey = rest.length === 0 ? 'other' : null;
        if (rest.length > 0) {
          applyKnowledgeScalarField(knowledgeMeta, key, rest);
        }
        // PA-205: Capture bounded top-level scalar string frontmatter values (e.g. `icon`, `iconColor`)
        // so icon resolution requires zero extra disk reads.
        if (rest.length > 0 && frontmatterScalarCount < 40 && key.length <= 64 && !(key in frontmatterScalars)) {
          if (!rest.startsWith('[') && !rest.startsWith('{')) {
            const { value } = unquoteYamlScalar(rest);
            if (value.length > 0 && value.length <= 200 && value !== 'null' && value !== '~') {
              frontmatterScalars[key] = value;
              frontmatterScalarCount++;
            }
          }
        }
        // Scan non-tag/non-alias property values for frontmatter `[[wikilinks]]`.
        if (rest.length > 0) {
          scanFrontmatterWikilinksOnLine(source, lineStarts, lStart, lEnd, links);
        }
        continue;
      }

      // Indented continuation or block list item
      const listMatch = /^[ \t]*-[ \t]+(.*)$/.exec(line);
      if (currentListKey === 'tags') {
        if (listMatch) {
          addFrontmatterTagsFromRaw(listMatch[1]!, lineNo, tags, seenFmTagLine);
        } else if (/^[ \t]+/.test(line)) {
          addFrontmatterTagsFromRaw(trimmed, lineNo, tags, seenFmTagLine);
        } else {
          currentListKey = null;
        }
        continue;
      }
      if (currentListKey === 'aliases') {
        if (listMatch) {
          addAliasIfValid(listMatch[1]!, aliases, seenAliasesLower, false);
        } else if (/^[ \t]+/.test(line)) {
          addAliasIfValid(trimmed, aliases, seenAliasesLower, false);
        } else {
          currentListKey = null;
        }
        continue;
      }
      if (currentListKey === 'prereqs') {
        if (listMatch) {
          addKnowledgePrereqIfValid(listMatch[1]!, knowledgeMeta.prereqs, seenPrereqsLower);
        } else if (/^[ \t]+/.test(line)) {
          addKnowledgePrereqIfValid(trimmed, knowledgeMeta.prereqs, seenPrereqsLower);
        } else {
          currentListKey = null;
        }
        scanFrontmatterWikilinksOnLine(source, lineStarts, lStart, lEnd, links);
        continue;
      }
      // Any other frontmatter property list/value may carry `[[wikilinks]]`.
      scanFrontmatterWikilinksOnLine(source, lineStarts, lStart, lEnd, links);
    }
  }

  // 2. Scan Markdown body excluding code blocks, inline code, HTML comments, math blocks.
  const excludedRanges = findBodyExcludedRanges(source, bodyStart);
  const excludedAt = makeRangeLookup(excludedRanges);
  const scanState: MarkdownScanState = {
    nextCloseBracket: -2,
    nextCloseParen: -2,
    hasExcluded: excludedRanges.length > 0,
  };
  const linkSpans: TextRange[] = [];

  // 2a. Extract wikilinks, embeds, and Markdown links with exact offsets.
  const len = source.length;
  let i = bodyStart;
  let exIdx = 0;
  while (i < len) {
    while (exIdx < excludedRanges.length && excludedRanges[exIdx]!.end <= i) {
      exIdx++;
    }
    const activeEx = exIdx < excludedRanges.length ? excludedRanges[exIdx]! : null;
    if (activeEx && i >= activeEx.start && i < activeEx.end) {
      i = activeEx.end;
      continue;
    }

    const ch = source[i]!;

    // Embed `![[...]]` or Markdown image `![alt](dest)`
    if (ch === '!' && !isEscapedAt(source, i)) {
      if (source[i + 1] === '[' && source[i + 2] === '[') {
        const parsed = scanWikilinkAt(source, i, true);
        if (parsed) {
          const ctx = buildLineContext(source, lineStarts, i, parsed.endOffset);
          links.push({
            syntax: 'wikilink',
            isEmbed: true,
            rawText: source.slice(i, parsed.endOffset),
            rawTarget: parsed.rawTarget,
            heading: parsed.heading,
            blockRef: parsed.blockRef,
            displayText: parsed.displayText,
            line: ctx.line,
            startOffset: i,
            endOffset: parsed.endOffset,
            context: ctx.context,
            inFrontmatter: false,
            escapedPipe: parsed.escapedPipe,
            markdownTitle: null,
            markdownTitleQuote: null,
          });
          linkSpans.push({ start: i, end: parsed.endOffset });
          i = parsed.endOffset;
          continue;
        }
      } else if (source[i + 1] === '[') {
        const mdLink = parseMarkdownLinkAt(source, i, excludedAt, scanState);
        if (mdLink) {
          const ctx = buildLineContext(source, lineStarts, i, mdLink.endOffset);
          links.push({
            syntax: 'markdown',
            isEmbed: true,
            rawText: source.slice(i, mdLink.endOffset),
            rawTarget: mdLink.rawTarget,
            heading: mdLink.heading,
            blockRef: mdLink.blockRef,
            displayText: mdLink.displayText || null,
            line: ctx.line,
            startOffset: i,
            endOffset: mdLink.endOffset,
            context: ctx.context,
            inFrontmatter: false,
            escapedPipe: false,
            markdownTitle: mdLink.markdownTitle,
            markdownTitleQuote: mdLink.markdownTitleQuote,
            markdownAngleBrackets: mdLink.markdownAngleBrackets,
          });
          linkSpans.push({ start: i, end: mdLink.endOffset });
          i = mdLink.endOffset;
          continue;
        }
      }
    }

    // Wikilink `[[...]]` or Markdown link `[text](dest)`
    if (ch === '[' && !isEscapedAt(source, i)) {
      if (source[i + 1] === '[') {
        const parsed = scanWikilinkAt(source, i, false);
        if (parsed) {
          const ctx = buildLineContext(source, lineStarts, i, parsed.endOffset);
          links.push({
            syntax: 'wikilink',
            isEmbed: false,
            rawText: source.slice(i, parsed.endOffset),
            rawTarget: parsed.rawTarget,
            heading: parsed.heading,
            blockRef: parsed.blockRef,
            displayText: parsed.displayText,
            line: ctx.line,
            startOffset: i,
            endOffset: parsed.endOffset,
            context: ctx.context,
            inFrontmatter: false,
            escapedPipe: parsed.escapedPipe,
            markdownTitle: null,
            markdownTitleQuote: null,
          });
          linkSpans.push({ start: i, end: parsed.endOffset });
          i = parsed.endOffset;
          continue;
        }
      } else {
        const mdLink = parseMarkdownLinkAt(source, i, excludedAt, scanState);
        if (mdLink) {
          const ctx = buildLineContext(source, lineStarts, i, mdLink.endOffset);
          links.push({
            syntax: 'markdown',
            isEmbed: false,
            rawText: source.slice(i, mdLink.endOffset),
            rawTarget: mdLink.rawTarget,
            heading: mdLink.heading,
            blockRef: mdLink.blockRef,
            displayText: mdLink.displayText || null,
            line: ctx.line,
            startOffset: i,
            endOffset: mdLink.endOffset,
            context: ctx.context,
            inFrontmatter: false,
            escapedPipe: false,
            markdownTitle: mdLink.markdownTitle,
            markdownTitleQuote: mdLink.markdownTitleQuote,
            markdownAngleBrackets: mdLink.markdownAngleBrackets,
          });
          linkSpans.push({ start: i, end: mdLink.endOffset });
          i = mdLink.endOffset;
          continue;
        }
      }
    }

    i++;
  }

  // 2b. Extract ATX headings, block IDs (`^block-id`), and inline `#tags` per body line.
  const bodyStartLineIdx = offsetToLineIndex(lineStarts, bodyStart);
  const nonTagRanges = mergeRanges([...excludedRanges, ...linkSpans]);
  const urlRe = /https?:\/\/[^\s<>()]+/gi;
  const inlineTagRe = /(?:^|[\s([{"'])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gu;
  const seenInlineTagLine = new Set<string>();

  for (let li = bodyStartLineIdx; li < lineStarts.length; li++) {
    const { start: lStart, end: lEnd } = getLineBounds(source, lineStarts, li);
    if (lEnd <= lStart) continue;
    // Skip lines completely inside a fenced code/comment/math block.
    if (
      excludedRanges.length > 0 &&
      overlapsAnyRange(excludedRanges, lStart, lStart + 1) &&
      overlapsAnyRange(excludedRanges, lEnd - 1, lEnd)
    ) {
      const ex = excludedAt(lStart);
      if (ex && ex.end >= lEnd) continue;
    }

    const line = source.slice(lStart, lEnd);
    const lineNo = li + 1;
    const trimmedRight = line.trimEnd();

    // ATX heading (0-3 leading spaces) — trim trailing whitespace first to avoid backtracking.
    const headingMatch = /^[ ]{0,3}(#{1,6})[ \t]+(.+)$/.exec(trimmedRight);
    if (headingMatch && !excludedAt(lStart)) {
      const level = headingMatch[1]!.length;
      const rawHeading = headingMatch[2]!
        .replace(/[ \t]+\^[A-Za-z0-9-]+$/, '')
        .replace(/[ \t]+#+$/, '')
        .trim();
      if (rawHeading) {
        headings.push({
          heading: rawHeading,
          level,
          slug: headingSlug(rawHeading),
          line: lineNo,
        });
      }
    }

    // Trailing Obsidian block ID (`^block-id`) — scan backwards from trimmed end in O(id length).
    const blockEnd = trimmedRight.length;
    if (blockEnd >= 2) {
      let bPos = blockEnd - 1;
      while (bPos >= 0 && /[A-Za-z0-9-]/.test(trimmedRight[bPos]!)) {
        bPos--;
      }
      if (
        bPos >= 0 &&
        bPos < blockEnd - 1 &&
        trimmedRight[bPos] === '^' &&
        (bPos === 0 || trimmedRight[bPos - 1] === ' ' || trimmedRight[bPos - 1] === '\t')
      ) {
        const blockId = trimmedRight.slice(bPos + 1, blockEnd);
        const blockAbsStart = lStart + bPos;
        if (!overlapsAnyRange(nonTagRanges, blockAbsStart, blockAbsStart + blockId.length + 1)) {
          blocks.push({ blockId, line: lineNo });
        }
      }
    }

    // Fast skip: only scan URLs and inline tags if `#` appears on the line.
    if (line.indexOf('#') === -1) continue;

    // Collect URL spans on this line so URL fragments (`https://a.b#c`) aren't misparsed.
    const urlSpans: TextRange[] = [];
    if (line.includes('://')) {
      urlRe.lastIndex = 0;
      let urlM: RegExpExecArray | null;
      while ((urlM = urlRe.exec(line)) !== null) {
        urlSpans.push({ start: lStart + urlM.index, end: lStart + urlM.index + urlM[0].length });
      }
    }

    // Inline `#tag` / `#nested/tag`
    inlineTagRe.lastIndex = 0;
    let tagM: RegExpExecArray | null;
    while ((tagM = inlineTagRe.exec(line)) !== null) {
      const rawTag = tagM[1];
      if (!rawTag) continue;
      const hashPosInLine = tagM.index + tagM[0].indexOf('#');
      const hashAbs = lStart + hashPosInLine;
      if (isEscapedAt(source, hashAbs)) continue;
      const tagEndAbs = hashAbs + 1 + rawTag.length;
      if (overlapsAnyRange(nonTagRanges, hashAbs, tagEndAbs)) continue;
      if (urlSpans.length > 0 && overlapsAnyRange(urlSpans, hashAbs, hashAbs + 1)) continue;

      const norm = normalizeNoteTag(rawTag);
      if (!norm) continue;
      const key = `${norm}:${lineNo}`;
      if (!seenInlineTagLine.has(key)) {
        seenInlineTagLine.add(key);
        tags.push({ tag: norm, source: 'inline', line: lineNo });
      }
    }
  }

  return { aliases, tags, headings, blocks, links, frontmatterScalars, knowledgeMeta };
}

function scanWikilinkAt(
  source: string,
  startIdx: number,
  isEmbed: boolean,
): {
  rawTarget: string;
  heading: string | null;
  blockRef: string | null;
  displayText: string | null;
  escapedPipe: boolean;
  endOffset: number;
} | null {
  const openEnd = startIdx + (isEmbed ? 3 : 2);
  const limit = Math.min(source.length, openEnd + MAX_WIKILINK_CHARS);
  let i = openEnd;
  while (i < limit) {
    const ch = source[i]!;
    if (ch === '\n' || ch === '\r' || ch === '[') return null;
    if (ch === ']' && source[i + 1] === ']') {
      const inner = source.slice(openEnd, i);
      if (!inner.trim()) return null;
      const parsed = parseWikilinkInterior(inner);
      return { ...parsed, endOffset: i + 2 };
    }
    i++;
  }
  return null;
}

function scanFrontmatterWikilinksOnLine(
  source: string,
  lineStarts: readonly number[],
  lineStart: number,
  lineEnd: number,
  links: ParsedRawLink[],
): void {
  let i = lineStart;
  while (i + 3 < lineEnd) {
    if (source[i] === '[' && source[i + 1] === '[' && !isEscapedAt(source, i)) {
      const parsed = scanWikilinkAt(source, i, false);
      if (parsed && parsed.endOffset <= lineEnd) {
        const ctx = buildLineContext(source, lineStarts, i, parsed.endOffset);
        links.push({
          syntax: 'wikilink',
          isEmbed: false,
          rawText: source.slice(i, parsed.endOffset),
          rawTarget: parsed.rawTarget,
          heading: parsed.heading,
          blockRef: parsed.blockRef,
          displayText: parsed.displayText,
          line: ctx.line,
          startOffset: i,
          endOffset: parsed.endOffset,
          context: ctx.context,
          inFrontmatter: true,
          escapedPipe: parsed.escapedPipe,
          markdownTitle: null,
        });
        i = parsed.endOffset;
        continue;
      }
    }
    i++;
  }
}

// ---- Obsidian Target Resolution (O(1) Indexed) -----------------------------

interface BucketCaseMatch {
  path: string;
  /** Index in the pre-sorted `(depth ASC, localeCompare ASC)` candidate array. */
  rank: number;
}

interface BucketSlot {
  depth: number;
  bestPath: string;
  /** First (lexicographically smallest) path at `depth` for each distinct exact-case key. */
  byCaseKey: Map<string, BucketCaseMatch>;
}

interface CompiledBucketGroup {
  /** Exact `parentDirOf(filePath).toLowerCase()` -> winning slot for `sameFolder` hits. */
  byDirLower: Map<string, BucketSlot>;
  /** Ancestor directory prefix (including `""` for vault root) -> shallowest winning slot. */
  byPrefixLower: Map<string, BucketSlot>;
}

interface CompiledCandidateBucket {
  md: CompiledBucketGroup | null;
  nonMd: CompiledBucketGroup | null;
}

interface CompiledVaultIndex {
  byExactPathLower: Map<string, string[]>;
  byNoExtPathLower: Map<string, string[]>;
  bySuffixPathLower: Map<string, string[]>;
  bySuffixNoExtPathLower: Map<string, string[]>;
  byBaseNameLower: Map<string, string[]>;
  byBaseNoExtLower: Map<string, string[]>;
  byAliasLower: Map<string, Array<{ path: string; alias: string }>>;
  /** Count of files matching each lowercased display suffix (for O(1) shortest-unique-path). */
  displaySuffixCountLower: Map<string, number>;
  /**
   * Lazily compiled O(sourceDepth) ancestor-prefix buckets for keys with >1
   * colliding candidate (e.g. 5,000 `index.md` folder notes). Pre-sorted once
   * per key so every lookup avoids O(k log k) `localeCompare` sorting.
   */
  bucketCache: Map<string, CompiledCandidateBucket>;
}

const compiledIndexCache = new WeakMap<VaultResolutionIndex, CompiledVaultIndex>();

function pushMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(value);
}

function recordBucketSlot(
  map: Map<string, BucketSlot>,
  key: string,
  depth: number,
  filePath: string,
  rank: number,
  caseKeys: readonly string[],
): void {
  const slot = map.get(key);
  if (!slot) {
    const byCaseKey = new Map<string, BucketCaseMatch>();
    const match: BucketCaseMatch = { path: filePath, rank };
    for (const ck of caseKeys) {
      byCaseKey.set(ck, match);
    }
    map.set(key, { depth, bestPath: filePath, byCaseKey });
    return;
  }
  // Entries arrive pre-sorted by `(depth ASC, path ASC)`, so deeper entries can never win.
  if (depth !== slot.depth) return;
  const match: BucketCaseMatch = { path: filePath, rank };
  for (const ck of caseKeys) {
    if (!slot.byCaseKey.has(ck)) {
      slot.byCaseKey.set(ck, match);
    }
  }
}

function buildBucketGroup(
  items: Array<{ path: string; caseKeys: string[] }>,
): CompiledBucketGroup | null {
  if (items.length === 0) return null;

  // Deduplicate by path (combining caseKeys if same path matched via multiple entries, e.g. aliases).
  const byPath = new Map<string, string[]>();
  for (const it of items) {
    const existing = byPath.get(it.path);
    if (!existing) {
      byPath.set(it.path, [...it.caseKeys]);
    } else {
      for (const ck of it.caseKeys) {
        if (!existing.includes(ck)) existing.push(ck);
      }
    }
  }

  const sorted = [...byPath.entries()].map(([filePath, caseKeys]) => {
    let slashes = 0;
    for (let i = 0; i < filePath.length; i++) {
      if (filePath.charCodeAt(i) === 47 /* / */) slashes++;
    }
    return {
      path: filePath,
      depth: slashes + 1,
      dirLower: parentDirOf(filePath).toLowerCase(),
      caseKeys,
    };
  });

  // Pre-sort ONCE by static order `(depth ASC, localeCompare ASC)`.
  sorted.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));

  const byDirLower = new Map<string, BucketSlot>();
  const byPrefixLower = new Map<string, BucketSlot>();

  for (let rank = 0; rank < sorted.length; rank++) {
    const entry = sorted[rank]!;
    recordBucketSlot(byDirLower, entry.dirLower, entry.depth, entry.path, rank, entry.caseKeys);
    recordBucketSlot(byPrefixLower, '', entry.depth, entry.path, rank, entry.caseKeys);

    // Record every non-empty ancestor prefix of `entry.dirLower` (`a`, `a/b`, `a/b/c`).
    if (entry.dirLower) {
      let slash = entry.dirLower.indexOf('/');
      while (slash >= 0) {
        recordBucketSlot(
          byPrefixLower,
          entry.dirLower.slice(0, slash),
          entry.depth,
          entry.path,
          rank,
          entry.caseKeys,
        );
        slash = entry.dirLower.indexOf('/', slash + 1);
      }
      recordBucketSlot(byPrefixLower, entry.dirLower, entry.depth, entry.path, rank, entry.caseKeys);
    }
  }

  return { byDirLower, byPrefixLower };
}

function buildCandidateBucket(
  items: Array<{ path: string; caseKeys: string[] }>,
): CompiledCandidateBucket {
  const mdItems: Array<{ path: string; caseKeys: string[] }> = [];
  const nonMdItems: Array<{ path: string; caseKeys: string[] }> = [];
  for (const it of items) {
    if (isMarkdownPath(it.path)) {
      mdItems.push(it);
    } else {
      nonMdItems.push(it);
    }
  }
  return {
    md: buildBucketGroup(mdItems),
    nonMd: buildBucketGroup(nonMdItems),
  };
}

function pickSlotWinner(slot: BucketSlot, wantCaseKeys: readonly string[]): string {
  // Choose the earliest candidate in pre-sorted `(depth ASC, localeCompare ASC)` order
  // that matches ANY exact-case key (e.g. for `[[index.md]]`, both `a/index.MD` via
  // stem `'index'` and `b/index.md` via basename `'index.md'` are exact-case hits,
  // so the lexicographically earlier `a/index.MD` must win).
  let best: BucketCaseMatch | undefined;
  for (const want of wantCaseKeys) {
    const exact = slot.byCaseKey.get(want);
    if (exact !== undefined && (best === undefined || exact.rank < best.rank)) {
      best = exact;
    }
  }
  return best !== undefined ? best.path : slot.bestPath;
}

function pickFromBucketGroup(
  group: CompiledBucketGroup,
  sourceDirLower: string,
  wantCaseKeys: readonly string[],
): string | null {
  // 1. Exact same folder (`sameFolder === true`, maximal `sharedAncestor`).
  const sameDirSlot = group.byDirLower.get(sourceDirLower);
  if (sameDirSlot) {
    return pickSlotWinner(sameDirSlot, wantCaseKeys);
  }

  // 2. Deepest shared ancestor prefix (`sourceDirLower` -> parent -> ... -> root).
  //    Starting at `sourceDirLower` captures descendants inside `sourceDirLower/...`
  //    (sharedAncestor = depth(sourceDir)) before checking siblings under parent folders.
  if (sourceDirLower) {
    let prefix = sourceDirLower;
    while (prefix) {
      const slot = group.byPrefixLower.get(prefix);
      if (slot) {
        return pickSlotWinner(slot, wantCaseKeys);
      }
      const lastSlash = prefix.lastIndexOf('/');
      prefix = lastSlash >= 0 ? prefix.slice(0, lastSlash) : '';
    }
  }

  // 3. No shared ancestor (`sharedAncestor === 0`): shallowest lexicographically-first file.
  const rootSlot = group.byPrefixLower.get('');
  return rootSlot ? pickSlotWinner(rootSlot, wantCaseKeys) : null;
}

function pickFromCandidateBucket(
  bucket: CompiledCandidateBucket,
  sourceDirLower: string,
  wantCaseKeys: readonly string[],
): string | null {
  if (bucket.md) {
    const hit = pickFromBucketGroup(bucket.md, sourceDirLower, wantCaseKeys);
    if (hit !== null) return hit;
  }
  if (bucket.nonMd) {
    return pickFromBucketGroup(bucket.nonMd, sourceDirLower, wantCaseKeys);
  }
  return null;
}

function buildCompiledIndex(index: VaultResolutionIndex): CompiledVaultIndex {
  const byExactPathLower = new Map<string, string[]>();
  const byNoExtPathLower = new Map<string, string[]>();
  const bySuffixPathLower = new Map<string, string[]>();
  const bySuffixNoExtPathLower = new Map<string, string[]>();
  const byBaseNameLower = new Map<string, string[]>();
  const byBaseNoExtLower = new Map<string, string[]>();
  const byAliasLower = new Map<string, Array<{ path: string; alias: string }>>();
  const displaySuffixCountLower = new Map<string, number>();

  for (const filePath of index.files) {
    const entryLower = filePath.toLowerCase();
    const entryMd = isMarkdownPath(filePath);
    const entryNoExt = entryMd ? stripMarkdownExt(filePath) : filePath;
    const entryNoExtLower = entryNoExt.toLowerCase();

    pushMapArray(byExactPathLower, entryLower, filePath);
    if (entryMd) {
      pushMapArray(byNoExtPathLower, entryNoExtLower, filePath);
    }

    const base = baseNameOf(filePath);
    const baseLower = base.toLowerCase();
    pushMapArray(byBaseNameLower, baseLower, filePath);
    if (entryMd) {
      pushMapArray(byBaseNoExtLower, stripMarkdownExt(base).toLowerCase(), filePath);
    }

    // Index every proper path suffix containing `/` (e.g. `a/b/c.md` -> `b/c.md`, `b/c`).
    let slash = entryLower.indexOf('/');
    while (slash >= 0) {
      const suffixFull = entryLower.slice(slash + 1);
      if (suffixFull.includes('/')) {
        pushMapArray(bySuffixPathLower, suffixFull, filePath);
        if (entryMd) {
          pushMapArray(bySuffixNoExtPathLower, stripMarkdownExt(suffixFull), filePath);
        }
      }
      slash = entryLower.indexOf('/', slash + 1);
    }

    // Display-path suffix counts (for O(1) `computeShortestUniqueTarget`).
    const dispParts = entryNoExtLower.split('/');
    for (let take = 1; take <= dispParts.length; take++) {
      const suffix = dispParts.slice(dispParts.length - take).join('/');
      displaySuffixCountLower.set(suffix, (displaySuffixCountLower.get(suffix) ?? 0) + 1);
    }
  }

  for (const [filePath, noteAliases] of index.aliasesByPath.entries()) {
    if (!noteAliases || noteAliases.length === 0) continue;
    const seenForFile = new Set<string>();
    for (const alias of noteAliases) {
      const lower = alias.toLowerCase();
      if (!lower || seenForFile.has(lower)) continue;
      seenForFile.add(lower);
      pushMapArray(byAliasLower, lower, { path: filePath, alias });
    }
  }

  return {
    byExactPathLower,
    byNoExtPathLower,
    bySuffixPathLower,
    bySuffixNoExtPathLower,
    byBaseNameLower,
    byBaseNoExtLower,
    byAliasLower,
    displaySuffixCountLower,
    bucketCache: new Map(),
  };
}

function getCompiledIndex(index: VaultResolutionIndex): CompiledVaultIndex {
  let compiled = compiledIndexCache.get(index);
  if (!compiled) {
    compiled = buildCompiledIndex(index);
    compiledIndexCache.set(index, compiled);
  }
  return compiled;
}

/**
 * Builds a `VaultResolutionIndex` with precomputed O(1) basename, path-suffix,
 * and frontmatter alias lookup maps attached so resolving thousands of links
 * never scans `files`.
 */
export function compileVaultResolutionIndex(
  files: readonly string[],
  aliasesByPath: ReadonlyMap<string, readonly string[]>,
): VaultResolutionIndex {
  const index: VaultResolutionIndex = { files, aliasesByPath };
  compiledIndexCache.set(index, buildCompiledIndex(index));
  return index;
}

function normalizeTargetPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function resolveRelativePosixPath(sourceDir: string, relHref: string): string | null {
  const normalized = relHref.replace(/\\/g, '/');
  const isRootRelative = normalized.startsWith('/');
  const baseParts = !isRootRelative && sourceDir ? sourceDir.split('/').filter(Boolean) : [];
  const segs = normalized.split('/');
  const out = [...baseParts];
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.length > 0 ? out.join('/') : null;
}

function findExactPathMatchIndexed(candidate: string, compiled: CompiledVaultIndex): string | null {
  const lower = candidate.toLowerCase();
  const hasExplicitNonMd = Boolean(fileExtension(candidate)) && !isMarkdownPath(candidate);
  const exactHits = compiled.byExactPathLower.get(lower);
  if (exactHits && exactHits.length > 0) {
    for (const p of exactHits) {
      if (p === candidate) return p;
    }
    return exactHits[0]!;
  }
  if (!hasExplicitNonMd) {
    const candNoExt = stripMarkdownExt(candidate);
    const noExtHits = compiled.byNoExtPathLower.get(candNoExt.toLowerCase());
    if (noExtHits && noExtHits.length > 0) {
      for (const p of noExtHits) {
        if (stripMarkdownExt(p) === candNoExt) return p;
      }
      return noExtHits[0]!;
    }
  }
  return null;
}

/**
 * Resolves an Obsidian wikilink or Markdown link against a vault's file list
 * and frontmatter aliases, following Obsidian's shortest-unique-path, relative
 * (`[[./x]]` / `[[../x]]`), and alias rules in O(sourceDepth) amortized time
 * even when thousands of files share the same basename (e.g. `index.md`).
 */
export function resolveObsidianLinkTarget(
  link: { syntax: NoteBacklinkSyntax; rawTarget: string; heading: string | null; blockRef: string | null },
  sourcePath: string,
  index: VaultResolutionIndex,
): ResolvedLinkTarget | null {
  // Same-note heading/block ref: `[[#Heading]]`, `[[#^block]]`, `[top](#Heading)`
  if (!link.rawTarget && (link.heading || link.blockRef)) {
    return { targetPath: sourcePath, matchedByAlias: false };
  }

  const rawTrimmed = link.rawTarget.trim();
  if (!rawTrimmed) return null;

  const compiled = getCompiledIndex(index);
  const sourceDir = parentDirOf(sourcePath);
  const sourceDirLower = sourceDir.toLowerCase();
  const normalizedRaw = rawTrimmed.replace(/\\/g, '/');
  const isExplicitRelative = normalizedRaw.startsWith('./') || normalizedRaw.startsWith('../');

  // Markdown links and explicit-relative wikilinks (`[[./x]]`, `[[../x]]`)
  // resolve relative to `sourcePath`'s folder first.
  if (link.syntax === 'markdown' || isExplicitRelative) {
    const relCandidate = resolveRelativePosixPath(sourceDir, normalizedRaw);
    if (relCandidate) {
      const exactHit = findExactPathMatchIndexed(relCandidate, compiled);
      if (exactHit) {
        return { targetPath: exactHit, matchedByAlias: false };
      }
    }
    if (isExplicitRelative) {
      // Explicit `./missing` or `../missing` never falls back to unrelated folders.
      return null;
    }
    // Non-explicit markdown href (e.g. `folder/note.md` or `note.md`): try vault-wide resolution.
  }

  const target = normalizeTargetPath(rawTrimmed);
  if (!target) return null;

  const targetLower = target.toLowerCase();
  const targetHasExplicitNonMdExt = Boolean(fileExtension(target)) && !isMarkdownPath(target);
  const targetNoExt = targetHasExplicitNonMdExt ? target : stripMarkdownExt(target);
  const targetNoExtLower = targetNoExt.toLowerCase();
  const targetHasSlash = target.includes('/');
  const wantCaseKeys = targetNoExt !== target ? [target, targetNoExt] : [target];

  const resolveFromCachedBucket = (
    cacheKey: string,
    buildItems: () => Array<{ path: string; caseKeys: string[] }>,
    matchedByAlias: boolean,
  ): ResolvedLinkTarget | null => {
    let bucket = compiled.bucketCache.get(cacheKey);
    if (!bucket) {
      bucket = buildCandidateBucket(buildItems());
      compiled.bucketCache.set(cacheKey, bucket);
    }
    const winner = pickFromCandidateBucket(bucket, sourceDirLower, wantCaseKeys);
    return winner ? { targetPath: winner, matchedByAlias } : null;
  };

  // Tier 0: exact vault-relative path match
  const exactFull = compiled.byExactPathLower.get(targetLower);
  const exactNoExt = !targetHasExplicitNonMdExt ? compiled.byNoExtPathLower.get(targetNoExtLower) : undefined;
  const exactCount = (exactFull?.length ?? 0) + (exactNoExt?.length ?? 0);
  if (exactCount === 1) {
    return { targetPath: (exactFull?.[0] ?? exactNoExt?.[0])!, matchedByAlias: false };
  }
  if (exactCount > 1) {
    const cacheKey = targetHasExplicitNonMdExt ? `0e:${targetLower}` : `0:${targetLower}\0${targetNoExtLower}`;
    return resolveFromCachedBucket(
      cacheKey,
      () => {
        const items: Array<{ path: string; caseKeys: string[] }> = [];
        if (exactFull) {
          for (const p of exactFull) {
            items.push({ path: p, caseKeys: isMarkdownPath(p) ? [p, stripMarkdownExt(p)] : [p] });
          }
        }
        if (exactNoExt) {
          for (const p of exactNoExt) {
            items.push({ path: p, caseKeys: [p, stripMarkdownExt(p)] });
          }
        }
        return items;
      },
      false,
    );
  }

  // Tier 1: path suffix match (when target contains `/`)
  if (targetHasSlash) {
    const suffixFull = compiled.bySuffixPathLower.get(targetLower);
    const suffixNoExt = !targetHasExplicitNonMdExt ? compiled.bySuffixNoExtPathLower.get(targetNoExtLower) : undefined;
    const suffixCount = (suffixFull?.length ?? 0) + (suffixNoExt?.length ?? 0);
    if (suffixCount === 1) {
      return { targetPath: (suffixFull?.[0] ?? suffixNoExt?.[0])!, matchedByAlias: false };
    }
    if (suffixCount > 1) {
      const cacheKey = targetHasExplicitNonMdExt ? `1e:${targetLower}` : `1:${targetLower}\0${targetNoExtLower}`;
      const suffixFullLen = targetLower.length;
      const suffixNoExtLen = targetNoExtLower.length;
      return resolveFromCachedBucket(
        cacheKey,
        () => {
          const items: Array<{ path: string; caseKeys: string[] }> = [];
          if (suffixFull) {
            for (const p of suffixFull) {
              const keys = [p.slice(p.length - suffixFullLen)];
              if (isMarkdownPath(p)) {
                const ne = stripMarkdownExt(p);
                if (ne.length >= suffixNoExtLen) keys.push(ne.slice(ne.length - suffixNoExtLen));
              }
              items.push({ path: p, caseKeys: keys });
            }
          }
          if (suffixNoExt) {
            for (const p of suffixNoExt) {
              const ne = stripMarkdownExt(p);
              const keys: string[] = [];
              if (p.length >= suffixFullLen) keys.push(p.slice(p.length - suffixFullLen));
              if (ne.length >= suffixNoExtLen) keys.push(ne.slice(ne.length - suffixNoExtLen));
              items.push({ path: p, caseKeys: keys });
            }
          }
          return items;
        },
        false,
      );
    }
    return null;
  }

  // Tier 2: basename match (when target has no `/`)
  const baseFull = compiled.byBaseNameLower.get(targetLower);
  const baseNoExt = !targetHasExplicitNonMdExt ? compiled.byBaseNoExtLower.get(targetNoExtLower) : undefined;
  const baseCount = (baseFull?.length ?? 0) + (baseNoExt?.length ?? 0);
  if (baseCount === 1) {
    return { targetPath: (baseFull?.[0] ?? baseNoExt?.[0])!, matchedByAlias: false };
  }
  if (baseCount > 1) {
    const cacheKey = targetHasExplicitNonMdExt ? `2e:${targetLower}` : `2:${targetLower}\0${targetNoExtLower}`;
    return resolveFromCachedBucket(
      cacheKey,
      () => {
        const items: Array<{ path: string; caseKeys: string[] }> = [];
        if (baseFull) {
          for (const p of baseFull) {
            const b = baseNameOf(p);
            items.push({ path: p, caseKeys: isMarkdownPath(p) ? [b, stripMarkdownExt(b)] : [b] });
          }
        }
        if (baseNoExt) {
          for (const p of baseNoExt) {
            const b = baseNameOf(p);
            items.push({ path: p, caseKeys: [b, stripMarkdownExt(b)] });
          }
        }
        return items;
      },
      false,
    );
  }

  // Tier 3 fallback: frontmatter `aliases:` when no file path/basename matched.
  if (!targetHasExplicitNonMdExt) {
    const a1 = compiled.byAliasLower.get(targetLower);
    const a2 = targetNoExtLower !== targetLower ? compiled.byAliasLower.get(targetNoExtLower) : undefined;
    const aliasCount = (a1?.length ?? 0) + (a2?.length ?? 0);
    if (aliasCount === 1) {
      return { targetPath: (a1?.[0] ?? a2?.[0])!.path, matchedByAlias: true };
    }
    if (aliasCount > 1) {
      const cacheKey = `3:${targetLower}\0${targetNoExtLower}`;
      return resolveFromCachedBucket(
        cacheKey,
        () => {
          const items: Array<{ path: string; caseKeys: string[] }> = [];
          if (a1) {
            for (const hit of a1) items.push({ path: hit.path, caseKeys: [hit.alias] });
          }
          if (a2) {
            for (const hit of a2) items.push({ path: hit.path, caseKeys: [hit.alias] });
          }
          return items;
        },
        true,
      );
    }
  }

  return null;
}

// ---- Unlinked Mentions -----------------------------------------------------

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Finds unlinked mentions of a target note's title and frontmatter aliases
 * inside `sourceContent`, skipping frontmatter, code blocks, inline code,
 * HTML comments, existing wikilinks/markdown links, bare URLs, and `#tags`.
 */
export function findUnlinkedMentions(
  sourceContent: string,
  targetTerms: readonly string[],
  parsedSource?: ParsedNoteContent,
  maxMatches = 200,
): UnlinkedMentionRaw[] {
  // Deduplicate terms case-insensitively and match longest first so overlapping
  // terms prefer the most specific alias/title.
  const uniqueTerms: string[] = [];
  const seen = new Set<string>();
  for (const raw of targetTerms) {
    const t = raw.trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    uniqueTerms.push(t);
  }
  if (uniqueTerms.length === 0) return [];
  uniqueTerms.sort((a, b) => b.length - a.length);

  const termByLower = new Map(uniqueTerms.map((t) => [t.toLowerCase(), t]));
  const combinedRe = new RegExp(uniqueTerms.map(escapeRegex).join('|'), 'giu');

  // Fast reject: skip parsing and exclusion masking when no candidate term appears anywhere.
  if (!combinedRe.test(sourceContent)) {
    return [];
  }

  const parsed = parsedSource ?? parseNoteContent(sourceContent);
  const lineStarts = buildLineStarts(sourceContent);
  const fm = parseFrontmatterSpan(sourceContent);
  const bodyStart = fm ? fm.bodyStart : 0;

  // Mask out frontmatter, code blocks, inline code, HTML comments, math, links, URLs, and tags.
  const excluded: TextRange[] = [];
  if (fm) {
    excluded.push({ start: 0, end: fm.bodyStart });
  }
  for (const r of findBodyExcludedRanges(sourceContent, bodyStart)) {
    excluded.push(r);
  }
  for (const l of parsed.links) {
    if (!l.inFrontmatter) {
      excluded.push({ start: l.startOffset, end: l.endOffset });
    }
  }

  // Mask bare URLs and inline `#tags` in the body.
  const bodySlice = sourceContent.slice(bodyStart);
  const urlRe = /https?:\/\/[^\s<>()]+/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(bodySlice)) !== null) {
    excluded.push({ start: bodyStart + m.index, end: bodyStart + m.index + m[0].length });
  }
  const tagRe = /(?:^|[\s([{"'])(#(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gmu;
  while ((m = tagRe.exec(bodySlice)) !== null) {
    const hashIdx = m.index + m[0].indexOf('#');
    excluded.push({ start: bodyStart + hashIdx, end: bodyStart + hashIdx + m[1]!.length });
  }

  const mergedExcluded = mergeRanges(excluded);

  combinedRe.lastIndex = bodyStart;

  const out: UnlinkedMentionRaw[] = [];
  let match: RegExpExecArray | null;
  while ((match = combinedRe.exec(sourceContent)) !== null) {
    if (out.length >= maxMatches) break;
    const matchedText = match[0];
    const start = match.index;
    const end = start + matchedText.length;

    if (overlapsAnyRange(mergedExcluded, start, end)) continue;

    // Enforce Unicode word boundaries on sides that start/end with a word char.
    const firstChar = matchedText[0] ?? '';
    const lastChar = matchedText[matchedText.length - 1] ?? '';
    if (WORD_CHAR_RE.test(firstChar) && start > 0 && WORD_CHAR_RE.test(sourceContent[start - 1]!)) {
      continue;
    }
    if (WORD_CHAR_RE.test(lastChar) && end < sourceContent.length && WORD_CHAR_RE.test(sourceContent[end]!)) {
      continue;
    }

    const ctx = buildLineContext(sourceContent, lineStarts, start, end);
    out.push({
      line: ctx.line,
      context: ctx.context,
      matchStart: ctx.matchStart,
      matchEnd: ctx.matchEnd,
      matchedText,
      matchedTerm: termByLower.get(matchedText.toLowerCase()) ?? matchedText,
      startOffset: start,
      endOffset: end,
    });
  }

  return out;
}

// ---- Link Rewriting (for Link-Updating Rename / Move) ----------------------

/**
 * Computes the shortest unique path for `targetPath` in `allFiles` matching
 * Obsidian's default `newLinkFormat: 'shortest'` rule. Strips `.md`/`.markdown`
 * for Markdown notes and preserves extensions for attachments.
 */
export function computeShortestUniqueTarget(
  targetPath: string,
  allFiles: readonly string[],
  postIndex?: VaultResolutionIndex,
): string {
  const targetMd = isMarkdownPath(targetPath);
  const displayFull = targetMd ? stripMarkdownExt(targetPath) : targetPath;
  const parts = displayFull.split('/');

  if (postIndex) {
    const compiled = getCompiledIndex(postIndex);
    for (let take = 1; take <= parts.length; take++) {
      const candidate = parts.slice(parts.length - take).join('/');
      if ((compiled.displaySuffixCountLower.get(candidate.toLowerCase()) ?? 0) <= 1) {
        return candidate;
      }
    }
    return displayFull;
  }

  for (let take = 1; take <= parts.length; take++) {
    const candidate = parts.slice(parts.length - take).join('/');
    const candidateLower = candidate.toLowerCase();
    let conflict = false;

    for (const other of allFiles) {
      if (other === targetPath) continue;
      const otherMd = isMarkdownPath(other);
      const otherDisplay = otherMd ? stripMarkdownExt(other) : other;
      const otherLower = otherDisplay.toLowerCase();
      if (take === 1) {
        if (baseNameOf(otherLower) === candidateLower) {
          conflict = true;
          break;
        }
      } else if (otherLower === candidateLower || otherLower.endsWith(`/${candidateLower}`)) {
        conflict = true;
        break;
      }
    }

    if (!conflict) {
      return candidate;
    }
  }
  return displayFull;
}

function computeRelativePosixPath(fromFile: string, toFile: string): string {
  const fromDir = parentDirOf(fromFile);
  const fromParts = fromDir ? fromDir.split('/') : [];
  const toParts = toFile.split('/');

  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length - 1 &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }

  const ups = Array.from({ length: fromParts.length - common }, () => '..');
  const rest = toParts.slice(common);
  return [...ups, ...rest].join('/');
}

function encodeMarkdownPath(relPath: string): string {
  return relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29')))
    .join('/');
}

function encodeMarkdownFragment(fragment: string): string {
  return fragment
    .replace(/%/g, '%25')
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/#/g, '%23');
}

function escapeMarkdownTitleForQuote(title: string, quote: '"' | "'"): string {
  let out = '';
  for (let i = 0; i < title.length; i++) {
    const ch = title[i]!;
    if (ch === '\\' && i + 1 < title.length) {
      out += ch + title[i + 1]!;
      i++;
      continue;
    }
    if (ch === quote) {
      out += `\\${quote}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export interface LinkRewriteOptions {
  link: ParsedRawLink;
  oldTargetPath: string;
  newTargetPath: string;
  /** The source file's vault-relative path AFTER the rename/move. */
  newSourcePath: string;
  postRenameFiles: readonly string[];
  /** Optional precompiled post-rename index for O(1) shortest-unique-path lookups. */
  postRenameIndex?: VaultResolutionIndex;
  /** Informational vault default link style; rewrites always preserve `link.syntax` (Obsidian behavior). */
  linkStyle?: ObsidianLinkStyle;
  newLinkFormat: ObsidianNewLinkFormat;
  matchedByAlias: boolean;
}

/**
 * Computes the exact replacement string for a single link when its target (or
 * containing source file) is renamed or moved.
 *
 * Matches Obsidian's behavior:
 * - Always preserves each link's original syntax (`[[wikilink]]` stays a wikilink,
 *   `[text](path.md)` stays a Markdown link; `useMarkdownLinks` applies only to newly created links).
 * - Respects `.obsidian/app.json` `newLinkFormat` (`shortest` | `relative` | `absolute`)
 *   and preserves explicit relative wikilinks (`[[./x]]` / `[[../x]]`).
 * - Preserves single-quoted and double-quoted Markdown link titles with valid escaping.
 */
export function computeRewrittenLink(opts: LinkRewriteOptions): string {
  const {
    link,
    oldTargetPath,
    newTargetPath,
    newSourcePath,
    postRenameFiles,
    postRenameIndex,
    newLinkFormat,
    matchedByAlias,
  } = opts;

  // Same-note `#heading` or `#^block` links never embed the filename and stay untouched.
  if (!link.rawTarget && (link.heading || link.blockRef)) {
    return link.rawText;
  }

  const embedPrefix = link.isEmbed ? '!' : '';
  const subpath = link.blockRef ? `#^${link.blockRef}` : link.heading ? `#${link.heading}` : '';
  const newTitle = noteTitleFromPath(newTargetPath);
  const originalNormalized = link.rawTarget.trim().replace(/\\/g, '/');
  const originalHadDotSlash = originalNormalized.startsWith('./');
  const isExplicitRelative = originalHadDotSlash || originalNormalized.startsWith('../');

  // Preserve the link's own syntax (and keep frontmatter links as wikilinks).
  const emitWikilink = link.inFrontmatter || link.syntax === 'wikilink';

  if (emitWikilink) {
    const effectiveFormat: ObsidianNewLinkFormat = isExplicitRelative ? 'relative' : newLinkFormat;
    let targetStr: string;
    if (effectiveFormat === 'absolute') {
      targetStr = isMarkdownPath(newTargetPath) ? stripMarkdownExt(newTargetPath) : newTargetPath;
    } else if (effectiveFormat === 'relative') {
      let rel = computeRelativePosixPath(newSourcePath, newTargetPath);
      if (originalHadDotSlash && !rel.startsWith('..') && !rel.includes('/')) {
        rel = `./${rel}`;
      }
      targetStr = isMarkdownPath(newTargetPath) ? stripMarkdownExt(rel) : rel;
    } else {
      targetStr = computeShortestUniqueTarget(newTargetPath, postRenameFiles, postRenameIndex);
    }

    let alias: string | null = null;
    if (link.displayText !== null) {
      alias = link.displayText;
    } else if (matchedByAlias && link.rawTarget && link.rawTarget.toLowerCase() !== targetStr.toLowerCase()) {
      // Only reached when a frontmatter alias no longer resolves unambiguously to the renamed note.
      alias = link.rawTarget;
    }

    const pipe = link.escapedPipe ? '\\|' : '|';
    return alias
      ? `${embedPrefix}[[${targetStr}${subpath}${pipe}${alias}]]`
      : `${embedPrefix}[[${targetStr}${subpath}]]`;
  }

  // Markdown link (`[label](href)` / `![alt](href)`) — preserved in Markdown syntax.
  let hrefPath: string;
  if (newLinkFormat === 'absolute' && !isExplicitRelative) {
    hrefPath = newTargetPath;
  } else if (newLinkFormat === 'relative' || isExplicitRelative) {
    hrefPath = computeRelativePosixPath(newSourcePath, newTargetPath);
    if (originalHadDotSlash && !hrefPath.startsWith('..') && !hrefPath.includes('/')) {
      hrefPath = `./${hrefPath}`;
    }
  } else {
    // `shortest` with markdown links: use bare filename if unique & in same folder, else relative path.
    const sameFolder = parentDirOf(newSourcePath).toLowerCase() === parentDirOf(newTargetPath).toLowerCase();
    const shortest = computeShortestUniqueTarget(newTargetPath, postRenameFiles, postRenameIndex);
    if (sameFolder && !shortest.includes('/')) {
      hrefPath = baseNameOf(newTargetPath);
    } else {
      hrefPath = computeRelativePosixPath(newSourcePath, newTargetPath);
    }
  }

  // Preserve extensionless Markdown hrefs (`[x](T)` stays `[x](Renamed)` instead of gaining `.md`).
  if (isMarkdownPath(oldTargetPath) && isMarkdownPath(newTargetPath) && !isMarkdownPath(originalNormalized)) {
    hrefPath = stripMarkdownExt(hrefPath);
  }

  let destExpr: string;
  if (link.markdownAngleBrackets) {
    // Preserve `<...>` angle brackets (CommonMark allows literal spaces inside `<...>`).
    const safeHref = hrefPath.replace(/[<>]/g, (ch) => encodeURIComponent(ch));
    const safeSubpath = link.blockRef ? `#^${link.blockRef}` : link.heading ? `#${link.heading}` : '';
    destExpr = `<${safeHref}${safeSubpath}>`;
  } else {
    const encodedPath = encodeMarkdownPath(hrefPath);
    const encodedSubpath = link.blockRef
      ? `#^${encodeMarkdownFragment(link.blockRef)}`
      : link.heading
        ? `#${encodeMarkdownFragment(link.heading)}`
        : '';
    destExpr = `${encodedPath}${encodedSubpath}`;
  }

  // Preserve the user's visible Markdown link text verbatim (matching Obsidian).
  let label: string;
  if (link.displayText !== null) {
    label = link.displayText;
  } else if (matchedByAlias && link.rawTarget) {
    label = link.rawTarget;
  } else if (link.isEmbed && !isMarkdownPath(newTargetPath)) {
    label = '';
  } else {
    label = newTitle;
  }

  let titleSuffix = '';
  if (link.markdownTitle !== null) {
    const q = link.markdownTitleQuote ?? '"';
    titleSuffix = ` ${q}${escapeMarkdownTitleForQuote(link.markdownTitle, q)}${q}`;
  }
  return `${embedPrefix}[${label}](${destExpr}${titleSuffix})`;
}

export interface TextEdit {
  startOffset: number;
  endOffset: number;
  replacement: string;
  line: number;
  before: string;
}

/**
 * Applies a set of non-overlapping text edits in reverse offset order so all
 * UTF-16 offsets stay valid across multiple links on the same line.
 */
export function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => b.startOffset - a.startOffset);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.startOffset) + edit.replacement + out.slice(edit.endOffset);
  }
  return out;
}

export interface MasteryFrontmatterPatch {
  mastery: number;
  lastReviewed?: string | null | undefined;
  nextReview?: string | null | undefined;
}

function formatMasteryDateYaml(value: string | null): string {
  return value === null ? 'null' : value;
}

/**
 * PA-329: Surgically updates ONLY `mastery`, `last_reviewed` (when supplied),
 * and `next_review` (when supplied) inside a Markdown note's YAML frontmatter.
 *
 * Strictly linear-time and byte-preserving:
 * - Preserves UTF-8 BOM, LF vs CRLF line endings, closing fence (`---` / `...`),
 *   every untouched frontmatter key/list/comment, and the entire Markdown body
 *   byte-for-byte.
 * - Prepends a minimal YAML frontmatter block when the note has none.
 * - Returns `source` identically when the target lines already match.
 */
export function spliceFrontmatterMastery(
  source: string,
  patch: MasteryFrontmatterPatch,
): string {
  const hasBom = source.startsWith('\uFEFF');
  const bomPrefix = hasBom ? '\uFEFF' : '';
  const content = hasBom ? source.slice(1) : source;
  const defaultEol = content.includes('\r\n') ? '\r\n' : '\n';

  const fm = parseFrontmatterSpan(source);
  if (!fm) {
    const fmLines = ['---', `mastery: ${patch.mastery}`];
    if (patch.lastReviewed !== undefined) {
      fmLines.push(`last_reviewed: ${formatMasteryDateYaml(patch.lastReviewed)}`);
    }
    if (patch.nextReview !== undefined) {
      fmLines.push(`next_review: ${formatMasteryDateYaml(patch.nextReview)}`);
    }
    fmLines.push('---');
    return `${bomPrefix}${fmLines.join(defaultEol)}${defaultEol}${content}`;
  }

  // Exact slice before inner frontmatter (opening `---` + its exact EOL)
  const beforeInner = source.slice(0, fm.frontmatterInnerStart);
  const openEol = beforeInner.endsWith('\r\n') ? '\r\n' : '\n';
  const body = source.slice(fm.bodyStart);

  // Locate closing fence line verbatim (preserving exact `---`/`...`, trailing spaces, and EOL).
  const isEmptyInner = fm.frontmatterInnerEnd <= fm.frontmatterInnerStart;
  const closeLineStart = isEmptyInner
    ? fm.frontmatterInnerStart
    : (() => {
        // `fm.frontmatterInnerEnd` stops before the EOL preceding the closing fence.
        let p = fm.frontmatterInnerEnd;
        if (source[p] === '\r' && source[p + 1] === '\n') p += 2;
        else if (source[p] === '\n') p += 1;
        return p;
      })();
  const closeEol = isEmptyInner ? openEol : source.slice(fm.frontmatterInnerEnd, closeLineStart) || openEol;
  const closingFenceWithTrail = source.slice(closeLineStart, fm.bodyStart);

  if (isEmptyInner) {
    const addedLines = [`mastery: ${patch.mastery}`];
    if (patch.lastReviewed !== undefined) {
      addedLines.push(`last_reviewed: ${formatMasteryDateYaml(patch.lastReviewed)}`);
    }
    if (patch.nextReview !== undefined) {
      addedLines.push(`next_review: ${formatMasteryDateYaml(patch.nextReview)}`);
    }
    return `${beforeInner}${addedLines.join(openEol)}${openEol}${closingFenceWithTrail}${body}`;
  }

  // Split inner frontmatter preserving each line's exact original line ending.
  const innerRaw = source.slice(fm.frontmatterInnerStart, fm.frontmatterInnerEnd);
  const segments: Array<{ text: string; eol: string }> = [];
  let cursor = 0;
  while (cursor <= innerRaw.length) {
    const nl = innerRaw.indexOf('\n', cursor);
    if (nl === -1) {
      segments.push({ text: innerRaw.slice(cursor), eol: '' });
      break;
    }
    const isCrLf = nl > cursor && innerRaw[nl - 1] === '\r';
    const textEnd = isCrLf ? nl - 1 : nl;
    segments.push({
      text: innerRaw.slice(cursor, textEnd),
      eol: isCrLf ? '\r\n' : '\n',
    });
    cursor = nl + 1;
  }

  let masteryIdx = -1;
  let lastReviewedIdx = -1;
  let nextReviewIdx = -1;
  for (let i = 0; i < segments.length; i++) {
    const text = segments[i]!.text;
    const km = /^([A-Za-z0-9_.-]+)[ \t]*:/.exec(text);
    if (!km) continue;
    const keyLower = km[1]!.toLowerCase();
    if (keyLower === 'mastery' && masteryIdx === -1) masteryIdx = i;
    else if (keyLower === 'last_reviewed' && lastReviewedIdx === -1) lastReviewedIdx = i;
    else if (keyLower === 'next_review' && nextReviewIdx === -1) nextReviewIdx = i;
  }

  const nextSegments = segments.map((s) => ({ ...s }));
  const insertLineAfter = (anchorIdx: number, lineText: string): number => {
    if (anchorIdx < 0 || anchorIdx >= nextSegments.length) {
      if (nextSegments.length > 0 && nextSegments[nextSegments.length - 1]!.eol === '') {
        nextSegments[nextSegments.length - 1]!.eol = openEol;
      }
      nextSegments.push({ text: lineText, eol: '' });
      return nextSegments.length - 1;
    }
    const anchor = nextSegments[anchorIdx]!;
    const inheritedEol = anchor.eol || openEol;
    const newTrailingEol = anchor.eol;
    anchor.eol = inheritedEol;
    nextSegments.splice(anchorIdx + 1, 0, { text: lineText, eol: newTrailingEol });
    if (masteryIdx > anchorIdx) masteryIdx++;
    if (lastReviewedIdx > anchorIdx) lastReviewedIdx++;
    if (nextReviewIdx > anchorIdx) nextReviewIdx++;
    return anchorIdx + 1;
  };

  const masteryLine = `mastery: ${patch.mastery}`;
  if (masteryIdx >= 0) {
    nextSegments[masteryIdx]!.text = masteryLine;
  } else {
    masteryIdx = insertLineAfter(-1, masteryLine);
  }

  if (patch.lastReviewed !== undefined) {
    const lrLine = `last_reviewed: ${formatMasteryDateYaml(patch.lastReviewed)}`;
    if (lastReviewedIdx >= 0) {
      nextSegments[lastReviewedIdx]!.text = lrLine;
    } else {
      lastReviewedIdx = insertLineAfter(masteryIdx, lrLine);
    }
  }

  if (patch.nextReview !== undefined) {
    const nrLine = `next_review: ${formatMasteryDateYaml(patch.nextReview)}`;
    if (nextReviewIdx >= 0) {
      nextSegments[nextReviewIdx]!.text = nrLine;
    } else {
      const anchor = lastReviewedIdx >= 0 ? lastReviewedIdx : masteryIdx;
      nextReviewIdx = insertLineAfter(anchor, nrLine);
    }
  }

  const nextInner = nextSegments.map((s) => `${s.text}${s.eol}`).join('');
  if (nextInner === innerRaw) {
    return source;
  }
  return `${beforeInner}${nextInner}${closeEol}${closingFenceWithTrail}${body}`;
}
