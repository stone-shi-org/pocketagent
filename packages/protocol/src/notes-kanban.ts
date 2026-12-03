import { z } from 'zod';
import { compareJsonKeys, scanJsonObjectMembers } from './notes-config.js';
import {
  isValidIsoDate,
  parseTaskLine,
  type ParsedNoteTask,
  type TaskPriority,
} from './notes-tasks.js';

/**
 * PA-206 (Notes v2 4): Obsidian Kanban (mgmeyers/obsidian-kanban v2.0.51)
 * Markdown parser, minimal line-splicer, settings JSON splicer, new-board
 * template generator, and quick-task checklist line formatter.
 *
 * Borrowed plugin format: carries NO PocketAgent format-version stamp.
 * Every mutation operates directly on the original line array and splices ONLY
 * the affected lines, leaving frontmatter, untouched lanes/cards, archive,
 * unknown settings keys, and line endings byte-identical.
 */

export const KANBAN_FRONTMATTER_KEY = 'kanban-plugin';

export const KanbanLaneSummary = z.object({
  index: z.number().int().nonnegative(),
  title: z.string(),
  maxItems: z.number().int().nonnegative(),
  shouldMarkItemsComplete: z.boolean(),
  cardCount: z.number().int().nonnegative(),
});
export type KanbanLaneSummary = z.infer<typeof KanbanLaneSummary>;

export const VaultKanbanBoardSummary = z.object({
  path: z.string(),
  title: z.string(),
  lanes: z.array(KanbanLaneSummary),
});
export type VaultKanbanBoardSummary = z.infer<typeof VaultKanbanBoardSummary>;

export const VaultKanbanBoardsResponse = z.object({
  vaultId: z.string(),
  boards: z.array(VaultKanbanBoardSummary),
});
export type VaultKanbanBoardsResponse = z.infer<typeof VaultKanbanBoardsResponse>;

export interface KanbanCard {
  /** 0-based index within the owning lane (or archive). */
  index: number;
  /** 0-based inclusive start line index in the document. */
  startLine: number;
  /** 0-based exclusive end line index in the document. */
  endLine: number;
  /** Exact raw source lines (without line endings). */
  rawLines: string[];
  /** List bullet character (`-`, `*`, or `+`). */
  bullet: string;
  /** Single checkbox status character inside `[...]`. */
  checkChar: string;
  /** True when `checkChar` is `'x'` or `'X'`. */
  checked: boolean;
  /** Dedented multi-line card content (without `- [ ] ` prefix or trailing `^block-id`). */
  body: string;
  /** Optional Obsidian block ID without leading `^`. */
  blockId: string | null;
  /** Parsed task metadata from line 1 via PA-203's task parser. */
  task: ParsedNoteTask | null;
  /** Kanban plugin native date (`@{YYYY-MM-DD}` or `@[[YYYY-MM-DD]]`), if present. */
  kanbanDate: string | null;
  /** Effective due date: Dataview/Tasks `due` first, falling back to `kanbanDate`. */
  effectiveDue: string | null;
  /** Effective priority from Dataview/Tasks metadata. */
  priority: TaskPriority | null;
  /** Tags extracted from the card body (normalized lowercase without `#`). */
  tags: string[];
}

export interface KanbanLane {
  /** 0-based lane index on the board. */
  index: number;
  /** 0-based line index of the `## ...` heading. */
  headingLine: number;
  /** Exact text after `## `. */
  rawHeading: string;
  /** Parsed lane title (with `<br>` normalized to `\n` and trailing `(N)` maxItems removed). */
  title: string;
  /** WIP item limit parsed from trailing `(N)`, or `0` if unset. */
  maxItems: number;
  /** 0-based line index of `**Complete**`, or `null` if absent. */
  completeMarkerLine: number | null;
  /** True when this lane carries the `**Complete**` marker. */
  shouldMarkItemsComplete: boolean;
  /** Collapsed flag from `settings['list-collapse'][index]`, defaulting to `false`. */
  collapsed: boolean;
  /** 0-based inclusive start line of the entire lane section. */
  sectionStartLine: number;
  /** 0-based exclusive end line of the entire lane section. */
  sectionEndLine: number;
  cards: KanbanCard[];
}

export interface KanbanArchiveSection {
  /** 0-based line index of the horizontal rule (`***`). */
  separatorLine: number;
  /** 0-based line index of `## Archive`. */
  headingLine: number;
  /** 0-based exclusive end line of the archive section. */
  endLine: number;
  cards: KanbanCard[];
}

export interface KanbanSettingsBlock {
  /** 0-based inclusive start line of `%% kanban:settings`. */
  blockStartLine: number;
  /** 0-based exclusive end line after closing `%%`. */
  blockEndLine: number;
  /** 0-based inclusive start line of the JSON payload inside the fence. */
  jsonStartLine: number;
  /** 0-based exclusive end line of the JSON payload inside the fence. */
  jsonEndLine: number;
  /** Exact raw JSON text inside the code fence. */
  rawJson: string;
  /** Parsed settings object (empty when malformed). */
  settings: Record<string, unknown>;
  /** True if the settings comment exists but its JSON could not be parsed. */
  malformed: boolean;
}

export interface ParsedKanbanBoard {
  /** Value of `kanban-plugin` in YAML frontmatter (e.g. `'board'` or `'basic'`), or `null`. */
  kanbanPluginValue: string | null;
  /** True when the note has a truthy `kanban-plugin` frontmatter property. */
  isKanban: boolean;
  /** 0-based inclusive end line of frontmatter (`---`), or `-1` if absent. */
  frontmatterEndLine: number;
  /** Dominant EOL in the file (`'\n'` or `'\r\n'`). */
  eol: '\n' | '\r\n';
  /** Detected continuation indent (`'\t'` or `'    '`). */
  continuationIndent: string;
  lanes: KanbanLane[];
  archive: KanbanArchiveSection | null;
  settingsBlock: KanbanSettingsBlock | null;
  /** Merged settings from `%% kanban:settings` (and `kanban-plugin` frontmatter). */
  settings: Record<string, unknown>;
}

export interface KanbanSpliceResult {
  content: string;
  changed: boolean;
}

interface SourceLine {
  text: string;
  eol: string;
}

function splitLinesPreservingEol(source: string): SourceLine[] {
  const out: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 13 /* \r */ && source.charCodeAt(i + 1) === 10 /* \n */) {
      out.push({ text: source.slice(start, i), eol: '\r\n' });
      i++;
      start = i + 1;
    } else if (ch === 10 /* \n */) {
      out.push({ text: source.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  if (start < source.length || out.length === 0) {
    out.push({ text: source.slice(start), eol: '' });
  }
  return out;
}

function joinSourceLines(lines: readonly SourceLine[]): string {
  let out = '';
  for (const line of lines) {
    out += line.text + line.eol;
  }
  return out;
}

function detectDominantEol(lines: readonly SourceLine[]): '\n' | '\r\n' {
  for (const l of lines) {
    if (l.eol === '\r\n') return '\r\n';
    if (l.eol === '\n') return '\n';
  }
  return '\n';
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseKanbanFrontmatterFromLines(lines: readonly SourceLine[]): {
  endLine: number;
  kanbanPluginValue: string | null;
} {
  if (lines.length === 0) return { endLine: -1, kanbanPluginValue: null };
  const first = lines[0]!.text.startsWith('\uFEFF') ? lines[0]!.text.slice(1) : lines[0]!.text;
  if (!/^---[ \t]*$/.test(first)) return { endLine: -1, kanbanPluginValue: null };

  let endLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) {
      endLine = i;
      break;
    }
  }
  if (endLine < 0) return { endLine: -1, kanbanPluginValue: null };

  let kanbanPluginValue: string | null = null;
  for (let i = 1; i < endLine; i++) {
    const line = lines[i]!.text;
    const m = /^[ \t]*kanban-plugin[ \t]*:(?:[ \t]*(.*))?$/i.exec(line);
    if (m) {
      const val = unquoteScalar(m[1] ?? '');
      if (val && val !== 'false' && val !== 'null' && val !== '~') {
        kanbanPluginValue = val;
      }
      break;
    }
  }
  return { endLine, kanbanPluginValue };
}

/**
 * Fast frontmatter check matching Obsidian Kanban v2.0.51's `hasFrontmatterKey`:
 * returns `true` when the note starts with YAML frontmatter containing a truthy
 * `kanban-plugin` property (e.g. `kanban-plugin: board` or `kanban-plugin: basic`).
 */
export function hasKanbanFrontmatter(markdown: string): boolean {
  const lines = splitLinesPreservingEol(markdown);
  return parseKanbanFrontmatterFromLines(lines).kanbanPluginValue !== null;
}

/**
 * Generates a new Kanban board in Obsidian Kanban v2.0.51's exact template
 * shape (`kanban-plugin: board`, level-2 lanes, `**Complete**` marker on Done,
 * and trailing `%% kanban:settings` JSON code block). Carries NO PA stamp.
 */
export function createNewKanbanBoardMarkdown(options?: {
  lanes?: ReadonlyArray<{ title: string; complete?: boolean }>;
  pluginFormat?: 'board' | 'basic';
}): string {
  const format = options?.pluginFormat ?? 'board';
  const lanes =
    options?.lanes && options.lanes.length > 0
      ? options.lanes
      : [
          { title: 'Todo', complete: false },
          { title: 'Doing', complete: false },
          { title: 'Done', complete: true },
        ];

  const lines: string[] = ['---', '', `${KANBAN_FRONTMATTER_KEY}: ${format}`, '', '---', ''];

  for (const lane of lanes) {
    lines.push(`## ${replaceNewLinesWithBr(lane.title)}`);
    lines.push('');
    if (lane.complete) {
      lines.push('**Complete**');
    }
    lines.push('');
    lines.push('');
  }

  const settings = {
    [KANBAN_FRONTMATTER_KEY]: format,
    'list-collapse': lanes.map(() => false),
  };

  lines.push('%% kanban:settings');
  lines.push('```');
  lines.push(JSON.stringify(settings));
  lines.push('```');
  lines.push('%%');
  lines.push('');

  return lines.join('\n');
}

function replaceNewLinesWithBr(str: string): string {
  return str.trim().replace(/(?:\r\n|\n)/g, '<br>');
}

function replaceBrWithNewLines(str: string): string {
  return str.replace(/<br\s*\/?>/gi, '\n').trim();
}

/** Matches Obsidian Kanban v2.0.51 `parseLaneTitle` (`Title (5)` -> `{ title, maxItems: 5 }`). */
export function parseKanbanLaneTitle(rawHeading: string): { title: string; maxItems: number } {
  const normalized = replaceBrWithNewLines(rawHeading);
  const match = /^(.*?)\s*\((\d+)\)$/.exec(normalized);
  if (!match) return { title: normalized, maxItems: 0 };
  const maxItems = Number(match[2]);
  return {
    title: match[1]!.trim(),
    maxItems: Number.isFinite(maxItems) && maxItems > 0 ? maxItems : 0,
  };
}

export function formatKanbanLaneHeading(title: string, maxItems?: number): string {
  const clean = replaceNewLinesWithBr(title);
  if (maxItems && Number.isInteger(maxItems) && maxItems > 0) {
    return `${clean} (${maxItems})`;
  }
  return clean;
}

const SETTINGS_OPEN_RE = /^[ \t]*%%[ \t]*kanban:settings[ \t]*$/i;
const SETTINGS_CLOSE_RE = /^[ \t]*%%[ \t]*$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,})[ \t]*(?:json)?[ \t]*$/i;
const THEMATIC_BREAK_RE = /^[ \t]*(?:\*[ \t]*\*[ \t]*\*[ \t*]*|-[ \t]*-[ \t]*-[ \t-]*|_[ \t]*_[ \t]*_[ \t_]*)$/;
const HEADING_L2_RE = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const CARD_LINE_RE = /^([-*+])[ \t]+\[(.)\](?:([ \t]+)(.*)|[ \t]*)$/;
const CONTINUATION_LINE_RE = /^(?:\t| {2,})/;
const COMPLETE_LINE_RE = /^[ \t]*(?:\*\*Complete\*\*|Complete)[ \t]*$/;

function parseSettingsBlock(
  lines: readonly SourceLine[],
  startSearchLine: number,
): KanbanSettingsBlock | null {
  for (let i = lines.length - 1; i >= startSearchLine; i--) {
    if (!SETTINGS_OPEN_RE.test(lines[i]!.text)) continue;

    // Locate closing `%%`
    let closeLine = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (SETTINGS_CLOSE_RE.test(lines[j]!.text)) {
        closeLine = j;
        break;
      }
    }
    if (closeLine < 0) continue;

    // Locate fenced code block inside `%% kanban:settings ... %%`
    let fenceOpenLine = -1;
    let fenceLen = 3;
    let fenceCloseLine = -1;
    for (let j = i + 1; j < closeLine; j++) {
      const m = FENCE_OPEN_RE.exec(lines[j]!.text);
      if (m) {
        fenceOpenLine = j;
        fenceLen = m[1]!.length;
        break;
      }
    }
    if (fenceOpenLine >= 0) {
      const closeFenceRe = new RegExp(`^[ \\t]*\`{${fenceLen},}[ \\t]*$`);
      for (let j = fenceOpenLine + 1; j < closeLine; j++) {
        if (closeFenceRe.test(lines[j]!.text)) {
          fenceCloseLine = j;
          break;
        }
      }
    }

    const jsonStartLine = fenceOpenLine >= 0 ? fenceOpenLine + 1 : i + 1;
    const jsonEndLine = fenceCloseLine >= 0 ? fenceCloseLine : closeLine;
    const rawJson = lines
      .slice(jsonStartLine, jsonEndLine)
      .map((l) => l.text)
      .join('\n');

    let settings: Record<string, unknown> = {};
    let malformed = false;
    const trimmedJson = rawJson.trim();
    if (trimmedJson.length > 0) {
      try {
        const parsed: unknown = JSON.parse(trimmedJson);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          settings = parsed as Record<string, unknown>;
        } else {
          malformed = true;
        }
      } catch {
        malformed = true;
      }
    }

    return {
      blockStartLine: i,
      blockEndLine: closeLine + 1,
      jsonStartLine,
      jsonEndLine,
      rawJson,
      settings,
      malformed,
    };
  }
  return null;
}

function extractKanbanDateFromText(text: string): string | null {
  // Strip inline code spans so `@ {2026-01-01}` inside backticks is ignored.
  const cleaned = text.replace(/(`+)[^`\n]*?\1/g, ' ');
  const m = /@(?:\{(\d{4}-\d{2}-\d{2})\}|\[\[(\d{4}-\d{2}-\d{2})(?:\|[^\]]+)?\]\])/.exec(cleaned);
  const candidate = m?.[1] ?? m?.[2] ?? null;
  return candidate && isValidIsoDate(candidate) ? candidate : null;
}

function dedentContinuationLine(line: string): string {
  if (line.startsWith('\t')) return line.slice(1);
  if (line.startsWith('    ')) return line.slice(4);
  if (line.startsWith('   ')) return line.slice(3);
  if (line.startsWith('  ')) return line.slice(2);
  return line;
}

function extractBlockIdFromLine(line: string): { text: string; blockId: string | null } {
  const m = /(?:^|[ \t]+)\^([A-Za-z0-9-]+)[ \t]*$/.exec(line);
  if (!m?.[1]) return { text: line, blockId: null };
  return {
    text: line.slice(0, m.index),
    blockId: m[1],
  };
}

function extractCardTags(body: string, taskTags: readonly string[]): string[] {
  const seen = new Set<string>(taskTags);
  const out = [...taskTags];
  const withoutCode = body.replace(/(`+)[^`\n]*?\1/g, ' ');
  const tagRe = /(?:^|[\s([{"'])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gu;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(withoutCode)) !== null) {
    const raw = tm[1]!.toLowerCase();
    if (!/[^\d]/.test(raw)) continue;
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function parseCardsInRange(
  lines: readonly SourceLine[],
  startLine: number,
  endLine: number,
): KanbanCard[] {
  const cards: KanbanCard[] = [];
  let i = startLine;
  while (i < endLine) {
    const m = CARD_LINE_RE.exec(lines[i]!.text);
    if (!m) {
      i++;
      continue;
    }

    const bullet = m[1]!;
    const checkChar = m[2]!;
    const firstRest = m[4] ?? '';

    let j = i + 1;
    while (j < endLine) {
      const nextText = lines[j]!.text;
      if (CONTINUATION_LINE_RE.test(nextText)) {
        j++;
        continue;
      }
      // Blank line is part of this card only if followed by another indented continuation line
      // before any non-indented non-blank line.
      if (nextText.trim().length === 0) {
        let k = j + 1;
        while (k < endLine && lines[k]!.text.trim().length === 0) k++;
        if (k < endLine && CONTINUATION_LINE_RE.test(lines[k]!.text)) {
          j = k + 1;
          continue;
        }
      }
      break;
    }

    const rawLines = lines.slice(i, j).map((l) => l.text);
    const { text: firstWithoutBlockId, blockId } = extractBlockIdFromLine(firstRest);
    const bodyLines = [
      replaceBrWithNewLines(firstWithoutBlockId),
      ...rawLines.slice(1).map((l) => (l.trim().length === 0 ? '' : dedentContinuationLine(l))),
    ];
    const body = bodyLines.join('\n').trimEnd();
    const task = parseTaskLine(lines[i]!.text, i + 1);
    const kanbanDate = extractKanbanDateFromText(body);
    const effectiveDue = task?.due ?? kanbanDate;
    const priority = task?.priority ?? null;
    const tags = extractCardTags(body, task?.tags ?? []);

    cards.push({
      index: cards.length,
      startLine: i,
      endLine: j,
      rawLines,
      bullet,
      checkChar,
      checked: checkChar === 'x' || checkChar === 'X',
      body,
      blockId,
      task,
      kanbanDate,
      effectiveDue,
      priority,
      tags,
    });

    i = j;
  }
  return cards;
}

function detectContinuationIndent(lines: readonly SourceLine[], startLine: number, endLine: number): string {
  for (let i = startLine; i < endLine; i++) {
    const t = lines[i]!.text;
    if (t.startsWith('\t')) return '\t';
    if (t.startsWith('    ')) return '    ';
  }
  return '    ';
}

/**
 * Parses an Obsidian Kanban Markdown file into lanes, cards (with multi-line
 * continuations and task metadata), archive section, and trailing settings block
 * while tracking exact 0-based line spans for minimal-splice edits.
 */
export function parseKanbanBoard(markdown: string): ParsedKanbanBoard {
  const lines = splitLinesPreservingEol(markdown);
  const eol = detectDominantEol(lines);
  const { endLine: frontmatterEndLine, kanbanPluginValue } = parseKanbanFrontmatterFromLines(lines);
  const contentStart = frontmatterEndLine >= 0 ? frontmatterEndLine + 1 : 0;

  const settingsBlock = parseSettingsBlock(lines, contentStart);
  const contentEnd = settingsBlock ? settingsBlock.blockStartLine : lines.length;

  // Locate archive section (`***` followed by optional blank lines and `## Archive`).
  let archiveSeparatorLine = -1;
  let archiveHeadingLine = -1;
  for (let i = contentStart; i < contentEnd; i++) {
    if (!THEMATIC_BREAK_RE.test(lines[i]!.text)) continue;
    let k = i + 1;
    while (k < contentEnd && lines[k]!.text.trim().length === 0) k++;
    if (k < contentEnd) {
      const hm = HEADING_L2_RE.exec(lines[k]!.text);
      if (hm && hm[1]!.trim().toLowerCase() === 'archive') {
        archiveSeparatorLine = i;
        archiveHeadingLine = k;
        break;
      }
    }
  }

  const lanesEnd = archiveSeparatorLine >= 0 ? archiveSeparatorLine : contentEnd;

  // Locate all level-2 lane headings before archive/settings.
  const headingLines: Array<{ line: number; rawHeading: string }> = [];
  for (let i = contentStart; i < lanesEnd; i++) {
    const hm = HEADING_L2_RE.exec(lines[i]!.text);
    if (hm) {
      headingLines.push({ line: i, rawHeading: hm[1]!.trim() });
    }
  }

  const mergedSettings: Record<string, unknown> = {
    ...(settingsBlock?.settings ?? {}),
    ...(kanbanPluginValue && !settingsBlock?.settings?.[KANBAN_FRONTMATTER_KEY]
      ? { [KANBAN_FRONTMATTER_KEY]: kanbanPluginValue }
      : {}),
  };

  const listCollapse = Array.isArray(mergedSettings['list-collapse'])
    ? (mergedSettings['list-collapse'] as unknown[])
    : [];

  const lanes: KanbanLane[] = headingLines.map((h, idx) => {
    const nextHeadingLine = idx + 1 < headingLines.length ? headingLines[idx + 1]!.line : lanesEnd;
    const { title, maxItems } = parseKanbanLaneTitle(h.rawHeading);

    // Check for `**Complete**` marker between heading and first card.
    let completeMarkerLine: number | null = null;
    for (let i = h.line + 1; i < nextHeadingLine; i++) {
      const text = lines[i]!.text;
      if (CARD_LINE_RE.test(text)) break;
      if (COMPLETE_LINE_RE.test(text)) {
        completeMarkerLine = i;
        break;
      }
    }

    const cardsStart = completeMarkerLine !== null ? completeMarkerLine + 1 : h.line + 1;
    const cards = parseCardsInRange(lines, cardsStart, nextHeadingLine);

    return {
      index: idx,
      headingLine: h.line,
      rawHeading: h.rawHeading,
      title,
      maxItems,
      completeMarkerLine,
      shouldMarkItemsComplete: completeMarkerLine !== null,
      collapsed: listCollapse[idx] === true,
      sectionStartLine: h.line,
      sectionEndLine: nextHeadingLine,
      cards,
    };
  });

  const archive: KanbanArchiveSection | null =
    archiveSeparatorLine >= 0 && archiveHeadingLine >= 0
      ? {
          separatorLine: archiveSeparatorLine,
          headingLine: archiveHeadingLine,
          endLine: contentEnd,
          cards: parseCardsInRange(lines, archiveHeadingLine + 1, contentEnd),
        }
      : null;

  const continuationIndent = detectContinuationIndent(lines, contentStart, contentEnd);

  return {
    kanbanPluginValue,
    isKanban: kanbanPluginValue !== null,
    frontmatterEndLine,
    eol,
    continuationIndent,
    lanes,
    archive,
    settingsBlock,
    settings: mergedSettings,
  };
}

// ---- Settings JSON Splicer (Preserves Unknown Keys Byte-for-Byte) -----------

/**
 * Splices `patch` keys into a Kanban `%% kanban:settings` JSON object string,
 * preserving every untouched key's raw representation (and compact vs. pretty
 * formatting style) byte-for-byte.
 */
export function spliceKanbanSettingsJson(
  rawJson: string,
  patch: Record<string, unknown>,
  deleteKeys: readonly string[] = [],
): string {
  const members = scanJsonObjectMembers(rawJson);
  if (!members) {
    // Malformed settings JSON: never clobber unknown content.
    return rawJson;
  }

  const deleteSet = new Set(deleteKeys);
  const patchEntries = Object.entries(patch).filter(([, v]) => v !== undefined);
  if (patchEntries.length === 0 && deleteSet.size === 0) {
    return rawJson;
  }

  const isMultiLine = rawJson.includes('\n');
  const memberByKey = new Map(members.map((m) => [m.key, m]));
  const orderedKeys: string[] = [];
  const seen = new Set<string>();

  for (const m of members) {
    if (deleteSet.has(m.key)) continue;
    orderedKeys.push(m.key);
    seen.add(m.key);
  }
  const addedKeys = patchEntries
    .map(([k]) => k)
    .filter((k) => !seen.has(k) && !deleteSet.has(k))
    .sort(compareJsonKeys);
  orderedKeys.push(...addedKeys);

  const patchMap = new Map(patchEntries);

  if (!isMultiLine) {
    const parts = orderedKeys.map((key) => {
      const existing = memberByKey.get(key);
      if (!patchMap.has(key) && existing) {
        return `${existing.rawKey}:${existing.rawValue}`;
      }
      const rawKey = existing ? existing.rawKey : JSON.stringify(key);
      return `${rawKey}:${JSON.stringify(patchMap.get(key))}`;
    });
    return `{${parts.join(',')}}`;
  }

  // Multi-line pretty-printed settings JSON: preserve original indentation.
  const indentMatch = /\n([ \t]+)"/.exec(rawJson);
  const indent = indentMatch?.[1] ?? '  ';
  if (orderedKeys.length === 0) return '{}';
  const lines = orderedKeys.map((key) => {
    const existing = memberByKey.get(key);
    if (!patchMap.has(key) && existing) {
      return `${indent}${existing.rawKey}: ${existing.rawValue}`;
    }
    const rawKey = existing ? existing.rawKey : JSON.stringify(key);
    const val = patchMap.get(key);
    const serialized = JSON.stringify(val, null, indent.length) ?? 'null';
    const reindented = serialized.includes('\n')
      ? serialized.replace(/\n/g, `\n${indent}`)
      : serialized;
    return `${indent}${rawKey}: ${reindented}`;
  });
  return `{\n${lines.join(',\n')}\n}`;
}

export function spliceKanbanSettings(
  markdown: string,
  patch: Record<string, unknown>,
  deleteKeys: readonly string[] = [],
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;

  if (!board.settingsBlock) {
    const cleanPatch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined && !deleteKeys.includes(k)) {
        cleanPatch[k] = v;
      }
    }
    if (Object.keys(cleanPatch).length === 0) {
      return { content: markdown, changed: false };
    }
    const payload = {
      [KANBAN_FRONTMATTER_KEY]: board.kanbanPluginValue ?? 'board',
      ...cleanPatch,
    };
    const out = [...lines];
    if (out.length > 0 && out[out.length - 1]!.eol === '') {
      out[out.length - 1] = { text: out[out.length - 1]!.text, eol };
    }
    const blockLines: SourceLine[] = [
      { text: '', eol },
      { text: '', eol },
      { text: '%% kanban:settings', eol },
      { text: '```', eol },
      { text: JSON.stringify(payload), eol },
      { text: '```', eol },
      { text: '%%', eol },
    ];
    out.push(...blockLines);
    const next = joinSourceLines(out);
    return { content: next, changed: next !== markdown };
  }

  if (board.settingsBlock.malformed) {
    return { content: markdown, changed: false };
  }

  const nextJson = spliceKanbanSettingsJson(board.settingsBlock.rawJson, patch, deleteKeys);
  if (nextJson === board.settingsBlock.rawJson) {
    return { content: markdown, changed: false };
  }

  const nextJsonLines: SourceLine[] = nextJson.split('\n').map((text) => ({ text, eol }));
  const out = [...lines];
  out.splice(
    board.settingsBlock.jsonStartLine,
    board.settingsBlock.jsonEndLine - board.settingsBlock.jsonStartLine,
    ...nextJsonLines,
  );
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

// ---- Card Formatting & Minimal-Splice Helpers -------------------------------

function formatCardLines(
  body: string,
  opts: {
    bullet?: string;
    checkChar?: string;
    blockId?: string | null;
    continuationIndent?: string;
  } = {},
): string[] {
  const bullet = opts.bullet ?? '-';
  const checkChar = opts.checkChar ?? ' ';
  const indent = opts.continuationIndent ?? '    ';
  const rawParts = body.replace(/\r\n/g, '\n').split('\n');
  const firstBody = (rawParts[0] ?? '').trimEnd();
  const blockSuffix =
    opts.blockId && !/(?:^|[ \t]+)\^[A-Za-z0-9-]+[ \t]*$/.test(firstBody)
      ? ` ^${opts.blockId}`
      : '';
  const firstLine = `${bullet} [${checkChar}] ${firstBody}${blockSuffix}`.trimEnd();

  if (rawParts.length === 1) {
    return [firstLine];
  }

  const contLines = rawParts.slice(1).map((line) => (line.length === 0 ? '' : `${indent}${line}`));
  // Trim trailing empty continuation lines so we don't emit dangling blank lines inside a card.
  while (contLines.length > 0 && contLines[contLines.length - 1] === '') {
    contLines.pop();
  }
  return [firstLine, ...contLines];
}

function ensurePrecedingEol(lines: SourceLine[], insertIdx: number, eol: string): void {
  if (insertIdx > 0 && insertIdx <= lines.length) {
    const prev = lines[insertIdx - 1]!;
    if (prev.eol === '') {
      lines[insertIdx - 1] = { text: prev.text, eol };
    }
  }
}

function findCardInsertIndexInEmptyLane(lines: readonly SourceLine[], lane: KanbanLane): number {
  if (lane.completeMarkerLine !== null) {
    return lane.completeMarkerLine + 1;
  }
  // Preserve Kanban v2.0.51's single blank line directly below `## Heading` when present.
  if (
    lane.headingLine + 1 < lane.sectionEndLine &&
    lines[lane.headingLine + 1]!.text.trim().length === 0
  ) {
    return lane.headingLine + 2;
  }
  return lane.headingLine + 1;
}

/**
 * Formats a quick-task checklist line with Dataview inline fields
 * (`[due:: YYYY-MM-DD]` `[priority:: high]`), matching PA-203's task writer
 * and Obsidian Kanban / Dataview inline metadata syntax.
 */
export function formatQuickTaskCardBody(input: {
  text: string;
  due?: string | null;
  priority?: TaskPriority | null;
  embedLines?: readonly string[];
}): string {
  const normalizedLines = input.text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd());
  // Trim leading/trailing empty lines.
  while (normalizedLines.length > 0 && normalizedLines[0]!.trim() === '') normalizedLines.shift();
  while (normalizedLines.length > 0 && normalizedLines[normalizedLines.length - 1]!.trim() === '') {
    normalizedLines.pop();
  }

  const first = (normalizedLines[0] ?? '').trim();
  const rest = normalizedLines.slice(1);
  const fieldParts: string[] = [];

  if (input.due && isValidIsoDate(input.due)) {
    fieldParts.push(`[due:: ${input.due}]`);
  }
  if (input.priority) {
    fieldParts.push(`[priority:: ${input.priority}]`);
  }

  const firstLine = fieldParts.length > 0 ? `${first} ${fieldParts.join(' ')}`.trim() : first;
  const extraEmbeds = (input.embedLines ?? []).map((e) => e.trim()).filter((e) => e.length > 0);
  return [firstLine, ...rest, ...extraEmbeds].join('\n');
}

export function formatQuickTaskChecklistLine(input: {
  text: string;
  due?: string | null;
  priority?: TaskPriority | null;
  embedLines?: readonly string[];
  checked?: boolean;
  continuationIndent?: string;
}): string[] {
  const body = formatQuickTaskCardBody(input);
  return formatCardLines(body, {
    bullet: '-',
    checkChar: input.checked ? 'x' : ' ',
    continuationIndent: input.continuationIndent ?? '    ',
  });
}

// ---- Board Splice Operations ------------------------------------------------

export function spliceKanbanAddCard(
  markdown: string,
  laneIndex: number,
  cardBody: string,
  opts?: {
    checked?: boolean;
    position?: 'top' | 'bottom';
  },
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const lane = board.lanes[laneIndex];
  if (!lane) return { content: markdown, changed: false };
  const trimmedBody = cardBody.trim();
  if (!trimmedBody) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;
  const checkChar =
    opts?.checked !== undefined
      ? opts.checked
        ? 'x'
        : ' '
      : lane.shouldMarkItemsComplete
        ? 'x'
        : ' ';
  const newLines = formatCardLines(trimmedBody, {
    bullet: '-',
    checkChar,
    continuationIndent: board.continuationIndent,
  }).map((text) => ({ text, eol }));

  const insertionPref = board.settings['new-card-insertion-method'];
  const position =
    opts?.position ??
    (insertionPref === 'prepend' || insertionPref === 'prepend-compact' ? 'top' : 'bottom');

  let insertIdx: number;
  if (lane.cards.length === 0) {
    insertIdx = findCardInsertIndexInEmptyLane(lines, lane);
  } else if (position === 'top') {
    insertIdx = lane.cards[0]!.startLine;
  } else {
    insertIdx = lane.cards[lane.cards.length - 1]!.endLine;
  }

  const out = [...lines];
  ensurePrecedingEol(out, insertIdx, eol);
  out.splice(insertIdx, 0, ...newLines);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanEditCard(
  markdown: string,
  laneIndex: number,
  cardIndex: number,
  nextBody: string,
  opts?: { checkChar?: string },
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const card = board.lanes[laneIndex]?.cards[cardIndex];
  if (!card) return { content: markdown, changed: false };
  const trimmedBody = nextBody.trim();
  if (!trimmedBody) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;
  const lastOldEol = lines[card.endLine - 1]?.eol ?? eol;

  const formatted = formatCardLines(trimmedBody, {
    bullet: card.bullet,
    checkChar: opts?.checkChar ?? card.checkChar,
    blockId: card.blockId,
    continuationIndent: board.continuationIndent,
  });

  const replacement: SourceLine[] = formatted.map((text, idx) => ({
    text,
    eol: idx === formatted.length - 1 ? lastOldEol : eol,
  }));

  const out = [...lines];
  out.splice(card.startLine, card.endLine - card.startLine, ...replacement);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanToggleCard(
  markdown: string,
  laneIndex: number,
  cardIndex: number,
  targetCheckChar?: string,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const card = board.lanes[laneIndex]?.cards[cardIndex];
  if (!card) return { content: markdown, changed: false };

  const nextChar =
    targetCheckChar !== undefined ? targetCheckChar : card.checked ? ' ' : 'x';
  if (nextChar.length !== 1 || nextChar === card.checkChar) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const line = lines[card.startLine]!;
  const bracketIdx = line.text.indexOf('[');
  if (bracketIdx < 0 || bracketIdx + 2 >= line.text.length) {
    return { content: markdown, changed: false };
  }

  const updatedText = `${line.text.slice(0, bracketIdx + 1)}${nextChar}${line.text.slice(bracketIdx + 2)}`;
  const out = [...lines];
  out[card.startLine] = { text: updatedText, eol: line.eol };
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanDeleteCard(
  markdown: string,
  laneIndex: number,
  cardIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const card = board.lanes[laneIndex]?.cards[cardIndex];
  if (!card) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const out = [...lines];
  out.splice(card.startLine, card.endLine - card.startLine);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

/**
 * Moves a card between lanes or reorders within the same lane by splicing ONLY
 * the moved card's exact raw lines out of its old position and into its new
 * position. When moving into a `**Complete**` lane, marks an unchecked `[ ]`
 * card as `[x]` (matching Obsidian Kanban v2.0.51).
 */
export function spliceKanbanMoveCard(
  markdown: string,
  fromLaneIndex: number,
  fromCardIndex: number,
  toLaneIndex: number,
  toCardIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const fromLane = board.lanes[fromLaneIndex];
  const toLane = board.lanes[toLaneIndex];
  const card = fromLane?.cards[fromCardIndex];
  if (!fromLane || !toLane || !card) {
    return { content: markdown, changed: false };
  }

  const clampedTargetIdx = Math.max(0, Math.min(toCardIndex, toLane.cards.length));

  // Detect no-op move within the same lane.
  if (
    fromLaneIndex === toLaneIndex &&
    (clampedTargetIdx === fromCardIndex || clampedTargetIdx === fromCardIndex + 1)
  ) {
    return { content: markdown, changed: false };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;
  const spanLen = card.endLine - card.startLine;

  // Determine insertion line index in original coordinates before deletion.
  let origInsertIdx: number;
  if (toLane.cards.length === 0) {
    origInsertIdx = findCardInsertIndexInEmptyLane(lines, toLane);
  } else if (clampedTargetIdx >= toLane.cards.length) {
    origInsertIdx = toLane.cards[toLane.cards.length - 1]!.endLine;
  } else {
    origInsertIdx = toLane.cards[clampedTargetIdx]!.startLine;
  }

  const movedLines: SourceLine[] = lines.slice(card.startLine, card.endLine).map((l) => ({
    text: l.text,
    eol: l.eol || eol,
  }));

  // Moving into a Complete lane marks unchecked items complete, matching Kanban v2.0.51.
  if (fromLaneIndex !== toLaneIndex && toLane.shouldMarkItemsComplete && card.checkChar === ' ') {
    const first = movedLines[0]!;
    const bracketIdx = first.text.indexOf('[');
    if (bracketIdx >= 0 && bracketIdx + 2 < first.text.length) {
      movedLines[0] = {
        text: `${first.text.slice(0, bracketIdx + 1)}x${first.text.slice(bracketIdx + 2)}`,
        eol: first.eol,
      };
    }
  }

  const out = [...lines];
  out.splice(card.startLine, spanLen);

  const adjustedInsertIdx =
    origInsertIdx > card.startLine ? origInsertIdx - spanLen : origInsertIdx;

  ensurePrecedingEol(out, adjustedInsertIdx, eol);
  out.splice(adjustedInsertIdx, 0, ...movedLines);
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

/**
 * Archives a card by removing its lines from its lane and inserting them into
 * the `***` / `## Archive` section (creating the Archive section before
 * `%% kanban:settings` or at EOF if absent).
 */
export function spliceKanbanArchiveCard(
  markdown: string,
  laneIndex: number,
  cardIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const card = board.lanes[laneIndex]?.cards[cardIndex];
  if (!card) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;
  const spanLen = card.endLine - card.startLine;

  const movedLines: SourceLine[] = lines.slice(card.startLine, card.endLine).map((l) => ({
    text: l.text,
    eol: l.eol || eol,
  }));

  const out = [...lines];
  out.splice(card.startLine, spanLen);

  if (board.archive) {
    // Insert at top of archive list (right after `## Archive` + blank line if present)
    // or right after last archive card.
    let origInsertIdx: number;
    if (board.archive.cards.length > 0) {
      origInsertIdx = board.archive.cards[board.archive.cards.length - 1]!.endLine;
    } else if (
      board.archive.headingLine + 1 < board.archive.endLine &&
      lines[board.archive.headingLine + 1]!.text.trim().length === 0
    ) {
      origInsertIdx = board.archive.headingLine + 2;
    } else {
      origInsertIdx = board.archive.headingLine + 1;
    }
    const adjusted = origInsertIdx > card.startLine ? origInsertIdx - spanLen : origInsertIdx;
    ensurePrecedingEol(out, adjusted, eol);
    out.splice(adjusted, 0, ...movedLines);
  } else {
    const origAnchor = board.settingsBlock ? board.settingsBlock.blockStartLine : lines.length;
    const adjustedAnchor = origAnchor > card.startLine ? origAnchor - spanLen : origAnchor;
    ensurePrecedingEol(out, adjustedAnchor, eol);

    const needsLeadingBlank =
      adjustedAnchor > 0 && out[adjustedAnchor - 1]!.text.trim().length > 0;
    const archiveBlock: SourceLine[] = [
      ...(needsLeadingBlank ? [{ text: '', eol }] : []),
      { text: '***', eol },
      { text: '', eol },
      { text: '## Archive', eol },
      { text: '', eol },
      ...movedLines,
      { text: '', eol },
    ];
    out.splice(adjustedAnchor, 0, ...archiveBlock);
  }

  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanAddLane(
  markdown: string,
  title: string,
  opts?: { complete?: boolean; maxItems?: number },
): KanbanSpliceResult {
  const cleanTitle = title.trim();
  if (!cleanTitle) return { content: markdown, changed: false };

  const board = parseKanbanBoard(markdown);
  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;

  const insertIdx = board.archive
    ? board.archive.separatorLine
    : board.settingsBlock
      ? board.settingsBlock.blockStartLine
      : lines.length;

  const out = [...lines];
  ensurePrecedingEol(out, insertIdx, eol);

  const needsLeadingBlank = insertIdx > 0 && out[insertIdx - 1]!.text.trim().length > 0;
  const headingLine = `## ${formatKanbanLaneHeading(cleanTitle, opts?.maxItems)}`;
  const laneBlock: SourceLine[] = [
    ...(needsLeadingBlank ? [{ text: '', eol }] : []),
    { text: headingLine, eol },
    { text: '', eol },
    ...(opts?.complete ? [{ text: '**Complete**', eol }] : []),
    { text: '', eol },
    { text: '', eol },
  ];

  out.splice(insertIdx, 0, ...laneBlock);
  let next = joinSourceLines(out);

  // Keep `list-collapse` in `%% kanban:settings` aligned if present.
  if (board.settingsBlock && !board.settingsBlock.malformed && Array.isArray(board.settingsBlock.settings['list-collapse'])) {
    const prevCollapse = board.settingsBlock.settings['list-collapse'] as unknown[];
    const nextCollapse = [...prevCollapse.map((v) => Boolean(v)), false];
    next = spliceKanbanSettings(next, { 'list-collapse': nextCollapse }).content;
  }

  return { content: next, changed: next !== markdown };
}

export function spliceKanbanRenameLane(
  markdown: string,
  laneIndex: number,
  nextTitle: string,
  opts?: { maxItems?: number },
): KanbanSpliceResult {
  const cleanTitle = nextTitle.trim();
  if (!cleanTitle) return { content: markdown, changed: false };

  const board = parseKanbanBoard(markdown);
  const lane = board.lanes[laneIndex];
  if (!lane) return { content: markdown, changed: false };

  const maxItems = opts?.maxItems !== undefined ? opts.maxItems : lane.maxItems;
  const nextHeadingLine = `## ${formatKanbanLaneHeading(cleanTitle, maxItems)}`;
  const lines = splitLinesPreservingEol(markdown);
  const cur = lines[lane.headingLine]!;
  if (cur.text === nextHeadingLine) return { content: markdown, changed: false };

  const out = [...lines];
  out[lane.headingLine] = { text: nextHeadingLine, eol: cur.eol };
  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanToggleLaneComplete(
  markdown: string,
  laneIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const lane = board.lanes[laneIndex];
  if (!lane) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;
  const out = [...lines];

  if (lane.completeMarkerLine !== null) {
    out.splice(lane.completeMarkerLine, 1);
  } else {
    const insertIdx =
      lane.headingLine + 1 < lane.sectionEndLine &&
      lines[lane.headingLine + 1]!.text.trim().length === 0
        ? lane.headingLine + 2
        : lane.headingLine + 1;
    ensurePrecedingEol(out, insertIdx, eol);
    out.splice(insertIdx, 0, { text: '**Complete**', eol });
  }

  const next = joinSourceLines(out);
  return { content: next, changed: next !== markdown };
}

export function spliceKanbanReorderLanes(
  markdown: string,
  fromLaneIndex: number,
  toLaneIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  if (
    fromLaneIndex === toLaneIndex ||
    fromLaneIndex < 0 ||
    fromLaneIndex >= board.lanes.length ||
    toLaneIndex < 0 ||
    toLaneIndex >= board.lanes.length
  ) {
    return { content: markdown, changed: false };
  }

  const fromLane = board.lanes[fromLaneIndex]!;
  const toLane = board.lanes[toLaneIndex]!;
  const lines = splitLinesPreservingEol(markdown);
  const eol = board.eol;

  const spanLen = fromLane.sectionEndLine - fromLane.sectionStartLine;
  const movedLines: SourceLine[] = lines
    .slice(fromLane.sectionStartLine, fromLane.sectionEndLine)
    .map((l) => ({ text: l.text, eol: l.eol || eol }));

  // Ensure moved lane ends with at least one blank line so adjacent headings stay separated.
  if (movedLines.length > 0 && movedLines[movedLines.length - 1]!.text.trim().length > 0) {
    movedLines.push({ text: '', eol });
  }

  const origInsertIdx =
    fromLaneIndex < toLaneIndex ? toLane.sectionEndLine : toLane.sectionStartLine;

  const out = [...lines];
  out.splice(fromLane.sectionStartLine, spanLen);
  const adjustedInsertIdx =
    origInsertIdx > fromLane.sectionStartLine ? origInsertIdx - spanLen : origInsertIdx;

  ensurePrecedingEol(out, adjustedInsertIdx, eol);
  out.splice(adjustedInsertIdx, 0, ...movedLines);
  let next = joinSourceLines(out);

  // Reorder `list-collapse` if present.
  if (
    board.settingsBlock &&
    !board.settingsBlock.malformed &&
    Array.isArray(board.settingsBlock.settings['list-collapse'])
  ) {
    const collapse = (board.settingsBlock.settings['list-collapse'] as unknown[]).map((v) =>
      Boolean(v),
    );
    while (collapse.length < board.lanes.length) collapse.push(false);
    const [movedFlag] = collapse.splice(fromLaneIndex, 1);
    collapse.splice(toLaneIndex, 0, movedFlag ?? false);
    next = spliceKanbanSettings(next, { 'list-collapse': collapse }).content;
  }

  return { content: next, changed: next !== markdown };
}

export function spliceKanbanDeleteLane(
  markdown: string,
  laneIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  const lane = board.lanes[laneIndex];
  if (!lane) return { content: markdown, changed: false };

  const lines = splitLinesPreservingEol(markdown);
  const out = [...lines];
  out.splice(lane.sectionStartLine, lane.sectionEndLine - lane.sectionStartLine);
  let next = joinSourceLines(out);

  if (
    board.settingsBlock &&
    !board.settingsBlock.malformed &&
    Array.isArray(board.settingsBlock.settings['list-collapse'])
  ) {
    const collapse = (board.settingsBlock.settings['list-collapse'] as unknown[]).map((v) =>
      Boolean(v),
    );
    if (laneIndex < collapse.length) {
      collapse.splice(laneIndex, 1);
      next = spliceKanbanSettings(next, { 'list-collapse': collapse }).content;
    }
  }

  return { content: next, changed: next !== markdown };
}

export function spliceKanbanToggleLaneCollapse(
  markdown: string,
  laneIndex: number,
): KanbanSpliceResult {
  const board = parseKanbanBoard(markdown);
  if (laneIndex < 0 || laneIndex >= board.lanes.length) {
    return { content: markdown, changed: false };
  }
  const existing = Array.isArray(board.settings['list-collapse'])
    ? (board.settings['list-collapse'] as unknown[]).map((v) => Boolean(v))
    : [];
  const nextCollapse = board.lanes.map((_, idx) => existing[idx] ?? false);
  nextCollapse[laneIndex] = !nextCollapse[laneIndex];
  return spliceKanbanSettings(markdown, { 'list-collapse': nextCollapse });
}

// ---- Quick Task Insertion Under Configurable Daily Note Heading -------------

export const DEFAULT_QUICK_TASK_DAILY_HEADING = '## Tasks';

function parseHeadingSpec(raw: string): { hashes: string; title: string; fullLine: string } {
  const trimmed = raw.trim();
  const m = /^(#{1,6})[ \t]+(.+?)[ \t]*#*$/.exec(trimmed);
  if (m) {
    return {
      hashes: m[1]!,
      title: m[2]!.trim(),
      fullLine: `${m[1]!} ${m[2]!.trim()}`,
    };
  }
  const title = trimmed || 'Tasks';
  return {
    hashes: '##',
    title,
    fullLine: `## ${title}`,
  };
}

/**
 * Splices a checklist task line under a configurable heading (e.g. `## Tasks`)
 * in a Markdown note (such as today's daily note), creating the heading at the
 * end of the file if absent and preserving every other byte of the note.
 */
export function spliceTaskUnderHeading(
  markdown: string,
  headingInput: string,
  taskLines: readonly string[],
): KanbanSpliceResult {
  if (taskLines.length === 0) return { content: markdown, changed: false };
  const spec = parseHeadingSpec(headingInput || DEFAULT_QUICK_TASK_DAILY_HEADING);
  const targetTitleLower = spec.title.toLowerCase();

  if (markdown.length === 0) {
    return {
      content: `${spec.fullLine}\n\n${taskLines.join('\n')}\n`,
      changed: true,
    };
  }

  const lines = splitLinesPreservingEol(markdown);
  const eol = detectDominantEol(lines);
  const { endLine: fmEnd } = parseKanbanFrontmatterFromLines(lines);
  const startSearch = fmEnd >= 0 ? fmEnd + 1 : 0;

  let headingIdx = -1;
  let headingLevel = 0;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = startSearch; i < lines.length; i++) {
    const text = lines[i]!.text;
    const trimmed = text.trimStart();
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open && !(open[1]![0] === '`' && trimmed.slice(open[1]!.length).includes('`'))) {
        fenceChar = open[1]![0] as '`' | '~';
        fenceLen = open[1]!.length;
        continue;
      }
    } else {
      const closeRe = fenceChar === '`' ? /^`{3,}[ \t]*$/ : /^~{3,}[ \t]*$/;
      if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const hm = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(text);
    if (hm && hm[2]!.trim().toLowerCase() === targetTitleLower) {
      headingIdx = i;
      headingLevel = hm[1]!.length;
      break;
    }
  }

  const toInsert: SourceLine[] = taskLines.map((text) => ({ text, eol }));
  const out = [...lines];

  if (headingIdx >= 0) {
    // Find the end of this heading's section (before the next heading of same/higher level).
    let sectionEnd = lines.length;
    let inFence: '`' | '~' | null = null;
    let inFenceLen = 0;
    for (let i = headingIdx + 1; i < lines.length; i++) {
      const text = lines[i]!.text;
      const trimmed = text.trimStart();
      if (inFence === null) {
        const open = /^(`{3,}|~{3,})/.exec(trimmed);
        if (open && !(open[1]![0] === '`' && trimmed.slice(open[1]!.length).includes('`'))) {
          inFence = open[1]![0] as '`' | '~';
          inFenceLen = open[1]!.length;
          continue;
        }
      } else {
        const closeRe = inFence === '`' ? /^`{3,}[ \t]*$/ : /^~{3,}[ \t]*$/;
        if (closeRe.test(trimmed) && trimmed.trimEnd().length >= inFenceLen) {
          inFence = null;
          inFenceLen = 0;
        }
        continue;
      }
      const hm = /^(#{1,6})[ \t]+/.exec(text);
      if (hm && hm[1]!.length <= headingLevel) {
        sectionEnd = i;
        break;
      }
    }

    // Find the last non-blank line inside this section so new tasks stack directly under existing items.
    let lastContentIdx = headingIdx;
    for (let i = sectionEnd - 1; i > headingIdx; i--) {
      if (lines[i]!.text.trim().length > 0) {
        lastContentIdx = i;
        break;
      }
    }

    const insertIdx = lastContentIdx + 1;
    ensurePrecedingEol(out, insertIdx, eol);
    out.splice(insertIdx, 0, ...toInsert);
    return { content: joinSourceLines(out), changed: true };
  }

  // Heading not found: append at end of file with clean blank-line separation.
  let insertIdx = out.length;
  // Drop trailing empty sentinel produced by trailing newline so we append cleanly.
  if (insertIdx > 0 && out[insertIdx - 1]!.text === '' && out[insertIdx - 1]!.eol === '') {
    out.pop();
    insertIdx = out.length;
  }
  ensurePrecedingEol(out, insertIdx, eol);
  const needsLeadingBlank = insertIdx > 0 && out[insertIdx - 1]!.text.trim().length > 0;
  out.splice(
    insertIdx,
    0,
    ...(needsLeadingBlank ? [{ text: '', eol }] : []),
    { text: spec.fullLine, eol },
    { text: '', eol },
    ...toInsert,
  );
  return { content: joinSourceLines(out), changed: true };
}
