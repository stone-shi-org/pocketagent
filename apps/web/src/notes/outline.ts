import type { OutlineHeadingLevel, OutlineLevelPref } from './outline-panel-pref.js';
import { headingSlug } from './wikilink-resolver.js';

/**
 * PA-204 (Notes v2): Heading extraction, tree hierarchy, level collapse/expand,
 * and scroll-tracking helpers for the Note Outline panel.
 *
 * Pure and DOM-free so ATX + setext parsing, frontmatter/code-fence skipping,
 * hierarchy nesting, and scroll-active selection are directly unit-testable.
 */

export interface OutlineHeading {
  /** Stable unique ID for this heading occurrence (`${slug}` or `${slug}-${slugIndex}`). */
  id: string;
  /** Heading depth 1..6. */
  level: number;
  /** Cleaned display text with inline markdown syntax stripped. */
  text: string;
  /** Raw heading text before inline markdown stripping (matches `marked` heading token.text). */
  rawText: string;
  /** Deterministic anchor slug (`headingSlug(rawText)`). */
  slug: string;
  /** 0-based occurrence index among headings sharing the same slug in this document. */
  slugIndex: number;
  /** 1-based line number in the full source document (including frontmatter lines). */
  lineNumber: number;
  /** 0-based character offset in the full source document. */
  from: number;
  /** Markdown heading syntax kind. */
  style: 'atx' | 'setext';
  /** True when at least one following heading nests underneath this heading. */
  hasChildren: boolean;
  /** Index of the immediate parent heading in the flat list, or null for top-level headings. */
  parentIndex: number | null;
}

interface SourceLine {
  number: number;
  from: number;
  text: string;
}

/**
 * Splits a markdown string into 1-based lines while preserving exact character
 * offsets (`from`) for both LF (`\n`) and CRLF (`\r\n`) documents.
 */
function splitLinesWithOffsets(source: string): SourceLine[] {
  if (source.length === 0) return [];
  const lines: SourceLine[] = [];
  let lineStart = 0;
  let lineNum = 1;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      const end = i > lineStart && source.charCodeAt(i - 1) === 13 ? i - 1 : i;
      lines.push({
        number: lineNum++,
        from: lineStart,
        text: source.slice(lineStart, end),
      });
      lineStart = i + 1;
    }
  }
  if (lineStart <= source.length) {
    const end =
      source.length > lineStart && source.charCodeAt(source.length - 1) === 13
        ? source.length - 1
        : source.length;
    lines.push({
      number: lineNum,
      from: lineStart,
      text: source.slice(lineStart, end),
    });
  }
  return lines;
}

/**
 * Strips inline markdown formatting for clean display in the outline panel
 * while keeping words and code readable.
 */
export function stripHeadingMarkdown(raw: string): string {
  let out = raw.trim();
  // Images: ![alt](url) -> alt
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  // Markdown links: [label](url) -> label
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Obsidian wikilinks: [[target|alias]] -> alias, [[target]] -> target
  out = out.replace(/!?\[\[([^[\]]+)\]\]/g, (_match, inner: string) => {
    const pipe = inner.indexOf('|');
    return (pipe >= 0 ? inner.slice(pipe + 1) : inner).trim();
  });
  // Inline code spans: `code` -> code
  out = out.replace(/`+([^`]+)`+/g, '$1');
  // Strikethrough: ~~text~~ -> text
  out = out.replace(/~~([^~]+)~~/g, '$1');
  // Bold / italic with asterisks: ***x***, **x**, *x*
  out = out.replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1');
  // Bold / italic with underscores only at word boundaries so snake_case stays intact
  out = out.replace(/(^|[\s([{"'])_{1,3}([^_\s][^_]*?[^_\s]|[^_\s])_{1,3}(?=$|[\s)\]}"'.,!?;:])/g, '$1$2');
  // Simple inline HTML tags
  out = out.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  // Unescape backslash-escaped ASCII punctuation
  out = out.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
  out = out.replace(/\s+/g, ' ').trim();
  return out || raw.trim();
}

const ATX_HEADING_RE = /^[ ]{0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(=+|-+)[ \t]*$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-*+][ \t]+|\d{1,9}[.)][ \t]+)/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;

/**
 * Strips optional closing `#` sequence from an ATX heading per CommonMark:
 * closing `#` characters must be preceded by space/tab (or constitute the
 * entire heading content). So `## C#` stays `C#`, while `## Title ##` becomes `Title`.
 */
function cleanAtxHeadingText(rawTail: string): string {
  const trimmed = rawTail.trim();
  if (!trimmed) return '';
  if (/^#+$/.test(trimmed)) return '';
  return trimmed.replace(/[ \t]+#+$/, '').trim();
}

function findFrontmatterEndIndex(lines: readonly SourceLine[]): number {
  if (lines.length < 2) return -1;
  if (!/^\uFEFF?---[ \t]*$/.test(lines[0]!.text)) return -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts all ATX (`#`..`######`) and Setext (`===` / `---`) headings from a
 * Markdown document, skipping leading YAML frontmatter and fenced code blocks.
 */
export function extractOutlineHeadings(source: string): OutlineHeading[] {
  const lines = splitLinesWithOffsets(source);
  if (lines.length === 0) return [];

  const fmEndIdx = findFrontmatterEndIndex(lines);
  const startIdx = fmEndIdx >= 0 ? fmEndIdx + 1 : 0;

  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let paragraphLines: SourceLine[] = [];

  const rawHeadings: Array<{
    level: number;
    rawText: string;
    lineNumber: number;
    from: number;
    style: 'atx' | 'setext';
  }> = [];

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const text = line.text;

    if (activeFence) {
      const closeRe =
        activeFence.char === '`'
          ? new RegExp(`^[ ]{0,3}\`{${activeFence.len},}[ \\t]*$`)
          : new RegExp(`^[ ]{0,3}~{${activeFence.len},}[ \\t]*$`);
      if (closeRe.test(text)) {
        activeFence = null;
      }
      continue;
    }

    // Blank line ends any candidate paragraph for setext headings.
    if (/^[ \t]*$/.test(text)) {
      paragraphLines = [];
      continue;
    }

    // Check setext underline before thematic break / list when immediately following a paragraph.
    if (paragraphLines.length > 0) {
      const setextMatch = SETEXT_UNDERLINE_RE.exec(text);
      if (setextMatch) {
        const level = setextMatch[1]![0] === '=' ? 1 : 2;
        const firstLine = paragraphLines[0]!;
        const rawText = paragraphLines
          .map((l) => l.text.trim())
          .join(' ')
          .trim();
        if (rawText) {
          rawHeadings.push({
            level,
            rawText,
            lineNumber: firstLine.number,
            from: firstLine.from,
            style: 'setext',
          });
        }
        paragraphLines = [];
        continue;
      }
    }

    // Fenced code opener
    const fenceMatch = FENCE_OPEN_RE.exec(text);
    if (fenceMatch) {
      const fenceSeq = fenceMatch[1]!;
      const fenceChar = fenceSeq[0] as '`' | '~';
      const info = fenceMatch[2] ?? '';
      // CommonMark: backtick info strings cannot contain backticks.
      if (!(fenceChar === '`' && info.includes('`'))) {
        activeFence = { char: fenceChar, len: fenceSeq.length };
        paragraphLines = [];
        continue;
      }
    }

    // ATX heading
    const atxMatch = ATX_HEADING_RE.exec(text);
    if (atxMatch) {
      const level = atxMatch[1]!.length;
      const rawText = cleanAtxHeadingText(atxMatch[2] ?? '');
      if (rawText) {
        rawHeadings.push({
          level,
          rawText,
          lineNumber: line.number,
          from: line.from,
          style: 'atx',
        });
      }
      paragraphLines = [];
      continue;
    }

    // Non-paragraph block constructs break setext paragraph accumulation.
    if (
      INDENTED_CODE_RE.test(text) ||
      THEMATIC_BREAK_RE.test(text) ||
      BLOCKQUOTE_RE.test(text) ||
      LIST_ITEM_RE.test(text)
    ) {
      paragraphLines = [];
      continue;
    }

    paragraphLines.push(line);
  }

  // Assign deterministic slugs + unique occurrence IDs and build parent/child links.
  const slugCounts = new Map<string, number>();
  const headings: OutlineHeading[] = rawHeadings.map((item) => {
    const slug = headingSlug(item.rawText);
    const slugIndex = slugCounts.get(slug) ?? 0;
    slugCounts.set(slug, slugIndex + 1);
    const id = slugIndex === 0 ? slug : `${slug}-${slugIndex}`;
    return {
      id,
      level: item.level,
      text: stripHeadingMarkdown(item.rawText),
      rawText: item.rawText,
      slug,
      slugIndex,
      lineNumber: item.lineNumber,
      from: item.from,
      style: item.style,
      hasChildren: false,
      parentIndex: null,
    };
  });

  const stack: Array<{ index: number; level: number }> = [];
  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i]!;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= cur.level) {
      stack.pop();
    }
    if (stack.length > 0) {
      const parentIdx = stack[stack.length - 1]!.index;
      cur.parentIndex = parentIdx;
      headings[parentIdx]!.hasChildren = true;
    }
    stack.push({ index: i, level: cur.level });
  }

  return headings;
}

/**
 * Returns sorted distinct heading levels present in `headings` (e.g. `[1, 2, 3]`).
 */
export function getOutlineLevels(headings: readonly OutlineHeading[]): number[] {
  const levels = new Set<number>();
  for (const h of headings) levels.add(h.level);
  return Array.from(levels).sort((a, b) => a - b);
}

/**
 * Filters `headings` to the shallowest `maxLevels` distinct heading levels
 * present in the note (e.g. `maxLevels = 2` -> H1 & H2 when present, or H2 & H3
 * when a note has no H1; `maxLevels = 3` -> top 3 levels present).
 */
export function filterTopOutlineLevels(
  headings: readonly OutlineHeading[],
  maxLevels: number,
): OutlineHeading[] {
  if (headings.length === 0 || maxLevels <= 0) return [];
  const topLevels = new Set(getOutlineLevels(headings).slice(0, maxLevels));
  return headings.filter((h) => topLevels.has(h.level));
}

/**
 * Filters `headings` to the top two heading levels present in the note
 * (H1 & H2 when present, or the two shallowest levels such as H2 & H3 when
 * a note has no H1).
 */
export function filterTopTwoOutlineLevels(headings: readonly OutlineHeading[]): OutlineHeading[] {
  return filterTopOutlineLevels(headings, 2);
}

/**
 * Resolves `activeHeadingId` (which may point to a deeper heading such as H3)
 * onto the corresponding heading ID inside `filteredHeadings`, walking up
 * ancestors first and then falling back to the nearest preceding included heading.
 */
export function resolveActiveFilteredHeadingId(
  allHeadings: readonly OutlineHeading[],
  filteredHeadings: readonly OutlineHeading[],
  activeHeadingId: string | null,
): string | null {
  if (filteredHeadings.length === 0 || !activeHeadingId) return null;
  const filteredIds = new Set(filteredHeadings.map((h) => h.id));
  if (filteredIds.has(activeHeadingId)) return activeHeadingId;
  const idx = allHeadings.findIndex((h) => h.id === activeHeadingId);
  if (idx === -1) return null;
  let cursor = allHeadings[idx]!.parentIndex;
  while (cursor !== null) {
    const ancestor = allHeadings[cursor];
    if (!ancestor) break;
    if (filteredIds.has(ancestor.id)) return ancestor.id;
    cursor = ancestor.parentIndex;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const candidate = allHeadings[i]!;
    if (filteredIds.has(candidate.id)) return candidate.id;
  }
  return null;
}

/**
 * Returns true if the heading at `index` is visible (none of its ancestors are collapsed).
 */
export function isOutlineHeadingVisible(
  headings: readonly OutlineHeading[],
  index: number,
  collapsedIds: ReadonlySet<string>,
): boolean {
  let cursor = headings[index]?.parentIndex ?? null;
  while (cursor !== null) {
    const ancestor = headings[cursor];
    if (!ancestor) break;
    if (collapsedIds.has(ancestor.id)) return false;
    cursor = ancestor.parentIndex;
  }
  return true;
}

/**
 * Builds the set of collapsed heading IDs so only headings up to `maxLevel`
 * remain expanded (e.g. `maxLevel = 1` shows only H1s; `maxLevel = 2` shows H1 & H2;
 * `maxLevel >= 6` expands all headings).
 */
export function collapseOutlineToLevel(
  headings: readonly OutlineHeading[],
  maxLevel: number,
): Set<string> {
  const next = new Set<string>();
  for (const h of headings) {
    if (h.hasChildren && h.level >= maxLevel) {
      next.add(h.id);
    }
  }
  return next;
}

/**
 * PA-256: Resolves the effective display collapse level for `headings` given a
 * saved preference (`'all'` or `1..6`) without mutating the saved choice.
 *
 * - `'all'` always resolves to `'all'`.
 * - If the note contains at least one heading at `savedLevel`, resolves to `savedLevel`.
 * - Otherwise picks the nearest shallower heading level present in the note
 *   (largest level `< savedLevel`), or `'all'` when no shallower heading exists.
 */
export function resolveEffectiveOutlineLevel(
  headings: readonly OutlineHeading[],
  savedLevel: OutlineLevelPref,
): OutlineLevelPref {
  if (savedLevel === 'all' || headings.length === 0) return 'all';
  const levels = getOutlineLevels(headings);
  let nearestShallower: number | null = null;
  for (const lvl of levels) {
    if (lvl === savedLevel) return savedLevel;
    if (lvl < savedLevel) {
      nearestShallower = lvl;
    } else {
      break;
    }
  }
  return nearestShallower === null ? 'all' : (nearestShallower as OutlineHeadingLevel);
}

/**
 * PA-256: Computes the initial collapsed heading IDs for a note from the user's
 * persisted Outline heading-level preference.
 */
export function collapseOutlineForPref(
  headings: readonly OutlineHeading[],
  savedLevel: OutlineLevelPref,
): Set<string> {
  const effective = resolveEffectiveOutlineLevel(headings, savedLevel);
  if (effective === 'all') return new Set();
  return collapseOutlineToLevel(headings, effective);
}

/**
 * If the currently active heading is hidden inside a collapsed ancestor, walks up
 * to the nearest visible ancestor so scroll-tracking still highlights the section.
 */
export function resolveVisibleActiveHeadingId(
  headings: readonly OutlineHeading[],
  activeId: string | null,
  collapsedIds: ReadonlySet<string>,
): string | null {
  if (!activeId) return null;
  const idx = headings.findIndex((h) => h.id === activeId);
  if (idx === -1) return null;
  let visibleIdx = idx;
  let cursor = headings[idx]!.parentIndex;
  while (cursor !== null) {
    const ancestor = headings[cursor];
    if (!ancestor) break;
    if (collapsedIds.has(ancestor.id)) {
      visibleIdx = cursor;
    }
    cursor = ancestor.parentIndex;
  }
  return headings[visibleIdx]?.id ?? activeId;
}

/**
 * Given each heading's top offset relative to the scroll container viewport top
 * (`headingRect.top - containerRect.top`), returns the index of the heading
 * currently in view (the last heading at or above `threshold`, or `0` if all
 * headings are below `threshold`). Returns `-1` when `relativeTops` is empty.
 */
export function findActiveHeadingIndexByOffsets(
  relativeTops: readonly number[],
  threshold = 48,
): number {
  if (relativeTops.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < relativeTops.length; i++) {
    if (relativeTops[i]! <= threshold) {
      active = i;
    } else {
      break;
    }
  }
  return active === -1 ? 0 : active;
}

/**
 * Given the 1-based top visible line number in an editor (CodeMirror 6 or plain
 * textarea), returns the index of the heading currently in view (the last heading
 * whose `lineNumber <= topLine`, or `0` if scrolled above the first heading).
 * Returns `-1` when `headings` is empty.
 */
export function findActiveHeadingIndexByLine(
  headings: readonly OutlineHeading[],
  topLine: number,
): number {
  if (headings.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i]!.lineNumber <= topLine) {
      active = i;
    } else {
      break;
    }
  }
  return active === -1 ? 0 : active;
}
