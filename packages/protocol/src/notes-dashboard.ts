import { z } from 'zod';
import {
  extractFrontmatterFormatStamp,
  extractWidgetFormatStamp,
  readerTier,
  stampOnWrite,
  SUPPORTED_FORMAT_VERSIONS,
  type ReaderTier,
} from './format-version.js';

/**
 * PA-211 (Notes v2 9): Dashboards — PocketAgent-defined Markdown format with
 * versioned frontmatter (`pa-dashboard` / `pa-dashboard-min`), `pa-widget`
 * YAML fenced blocks, native Obsidian Tasks `tasks` fenced blocks, whole-block
 * byte-preserving splice editing, and starter templates.
 *
 * Design invariants:
 * - A dashboard is an ordinary Markdown note (`pa-dashboard: "1.0"` and
 *   `pa-dashboard-min: "1.0"`). Hand-written Markdown between widgets renders
 *   normally and survives layout edits byte-for-byte.
 * - Widgets are fenced code blocks:
 *   - `pa-widget`: YAML body with `type`, optional `title`, optional `v`/`min`,
 *     optional `layout` (`span`, `height`), and type-specific options.
 *   - `tasks`: Obsidian Tasks plugin query block (so Obsidian with the Tasks
 *     plugin renders the exact same block natively).
 * - Per-widget compatibility tiers: unknown widget type or `min > supported`
 *   yields `'refuse'` (upgrade card + raw source); `min <= supported < v`
 *   yields `'notice'` (banner + rendered widget). Neither breaks the rest of
 *   the dashboard.
 */

export const DASHBOARD_FRONTMATTER_KEY = 'pa-dashboard';
export const DASHBOARD_FRONTMATTER_MIN_KEY = 'pa-dashboard-min';
export const DASHBOARD_FORMAT_ID = 'pa-dashboard' as const;
export const DASHBOARD_SUPPORTED_VERSION = SUPPORTED_FORMAT_VERSIONS['pa-dashboard'];

export const WIDGET_FENCE_LANGUAGE = 'pa-widget';
export const TASKS_FENCE_LANGUAGE = 'tasks';
export const WIDGET_FORMAT_ID = 'pa-widget' as const;
export const WIDGET_SUPPORTED_VERSION = SUPPORTED_FORMAT_VERSIONS['pa-widget'];

export const DASHBOARD_WIDGET_TYPES = [
  'tasks',
  'day-planner',
  'calendar',
  'kanban',
  'canvas',
  'recent',
  'links',
  'note',
  'capture',
  'bookmarks',
] as const;

export const DashboardWidgetType = z.enum(DASHBOARD_WIDGET_TYPES);
export type DashboardWidgetType = z.infer<typeof DashboardWidgetType>;

const KNOWN_WIDGET_TYPE_SET = new Set<string>(DASHBOARD_WIDGET_TYPES);

export function isKnownDashboardWidgetType(raw: unknown): raw is DashboardWidgetType {
  return typeof raw === 'string' && KNOWN_WIDGET_TYPE_SET.has(raw.trim().toLowerCase());
}

export const DASHBOARD_WIDGET_HEIGHT_PRESETS = ['auto', 'sm', 'md', 'lg', 'xl'] as const;
export type DashboardWidgetHeightPreset = (typeof DASHBOARD_WIDGET_HEIGHT_PRESETS)[number];

export interface DashboardWidgetLayout {
  /** Responsive desktop grid column span on a 12-column grid (1–12). */
  span?: number;
  /** Optional height constraint: `'auto' | 'sm' | 'md' | 'lg' | 'xl'` or pixels (`120..1200`). */
  height?: DashboardWidgetHeightPreset | number;
}

export interface DashboardBookmarkItem {
  label?: string;
  path?: string;
  url?: string;
  icon?: string;
}

export interface DashboardWidgetConfig {
  type: DashboardWidgetType;
  title?: string;
  v?: string;
  min?: string;
  layout?: DashboardWidgetLayout;
  /** Widget-type-specific options (flattened on YAML serialization). */
  options: Record<string, unknown>;
  /** Unknown top-level YAML keys preserved verbatim across edits when possible. */
  extraKeys?: Record<string, unknown>;
}

export interface ParsedDashboardWidgetBlock {
  /** 0-based ordinal among all widgets (both `pa-widget` and `tasks`) in the dashboard. */
  widgetIndex: number;
  /** Fence language kind: `'pa-widget'` or native Tasks plugin `'tasks'`. */
  fenceKind: 'pa-widget' | 'tasks';
  language: string;
  /** Exact character offsets of the complete fenced block inside the full document. */
  startOffset: number;
  endOffset: number;
  /** 1-based starting line number within the full document. */
  startLine: number;
  fenceChar: '`' | '~';
  fenceLength: number;
  /** Inner block text (excluding opening & closing fence lines). */
  source: string;
  /** Complete fenced block including opening and closing fence lines. */
  rawFence: string;
  /** Raw `type` string parsed from YAML (`'tasks'` for ` ```tasks ` blocks). */
  rawType: string | null;
  /** Validated known widget type, or `null` when unknown/missing. */
  widgetType: DashboardWidgetType | null;
  /** Parsed title, if present. */
  title: string | null;
  /** Parsed layout hints (span, height), available even for refused/unknown cards. */
  layout: DashboardWidgetLayout;
  /** Optional `v` and `min` stamps from the widget block. */
  stamp: { v: string | null; min: string | null } | null;
  /** Effective compatibility tier (`'refuse'` for unknown type or `min > supported`). */
  tier: ReaderTier;
  /** True when the widget type is missing or not in `DASHBOARD_WIDGET_TYPES`. */
  unknownType: boolean;
  /** Parse warning/error if YAML was malformed. */
  parseError: string | null;
  /** Parsed options map (for `tasks` fence, `{ query: source }`). */
  options: Record<string, unknown>;
  /** Unknown top-level keys retained for round-trip editing. */
  extraKeys: Record<string, unknown>;
}

export type DashboardDocumentSegment =
  | {
      kind: 'markdown';
      startOffset: number;
      endOffset: number;
      source: string;
    }
  | {
      kind: 'widget';
      widget: ParsedDashboardWidgetBlock;
    };

export interface ParsedDashboardDocument {
  /** Raw frontmatter inner text (between `---` markers), or `null` if none. */
  rawFrontmatter: string | null;
  /** Character offset where the body begins (immediately after frontmatter). */
  bodyStartOffset: number;
  /** Frontmatter `pa-dashboard` / `pa-dashboard-min` stamps. */
  dashboardStamp: { v: string | null; min: string | null } | null;
  /** Root dashboard compatibility tier. */
  dashboardTier: ReaderTier;
  /** Detected line ending (`'\r\n'` or `'\n'`). */
  eol: '\r\n' | '\n';
  /** Ordered segments of interleaved Markdown and widget fenced blocks. */
  segments: DashboardDocumentSegment[];
  /** Convenience flat list of all widget blocks in document order. */
  widgets: ParsedDashboardWidgetBlock[];
}

export const DEFAULT_WIDGET_SPAN: Readonly<Record<DashboardWidgetType, number>> = {
  tasks: 6,
  'day-planner': 6,
  calendar: 6,
  kanban: 12,
  canvas: 12,
  recent: 6,
  links: 6,
  note: 6,
  capture: 4,
  bookmarks: 4,
};

export const WIDGET_TYPE_LABELS: Readonly<Record<DashboardWidgetType, string>> = {
  tasks: 'Tasks',
  'day-planner': 'Day Planner',
  calendar: 'Calendar',
  kanban: 'Kanban Board',
  canvas: 'Canvas',
  recent: 'Recent Notes',
  links: 'Links & Backlinks',
  note: 'Embedded Note',
  capture: 'Quick Capture',
  bookmarks: 'Bookmarks',
};

const KNOWN_TOP_LEVEL_WIDGET_KEYS = new Set(['type', 'title', 'v', 'min', 'layout', 'options']);
const KNOWN_OPTION_KEYS_BY_TYPE: Readonly<Record<DashboardWidgetType, ReadonlySet<string>>> = {
  tasks: new Set(['query', 'limit', 'showNewTask', 'boardPath', 'boardLane', 'taskDestination', 'dailyHeading']),
  'day-planner': new Set(['date']),
  calendar: new Set(['view']),
  kanban: new Set(['path', 'board']),
  canvas: new Set(['path', 'canvas', 'mode']),
  recent: new Set(['folder', 'tag', 'limit']),
  links: new Set(['path', 'note', 'mode', 'includeUnlinked', 'limit']),
  note: new Set(['path', 'note', 'heading']),
  capture: new Set(['target', 'label', 'description', 'taskDestination', 'boardPath', 'boardLane', 'dailyHeading']),
  bookmarks: new Set(['items']),
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ---- Lightweight, Safe YAML Subset Parser for `pa-widget` Blocks ------------

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (raw[i - 1] !== '\\') inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1]!)) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function unquoteYamlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function splitTopLevelFlow(inner: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      if (inner[i - 1] !== '\\') inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === sep && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim().length > 0 || parts.length > 0) {
    parts.push(cur);
  }
  return parts;
}

function parseYamlScalar(rawValue: string, preserveAsString = false): unknown {
  const cleaned = stripInlineComment(rawValue).trim();
  if (cleaned === '') return '';
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    return unquoteYamlString(cleaned);
  }
  if (preserveAsString) {
    return cleaned;
  }
  if (cleaned === 'true' || cleaned === 'True' || cleaned === 'TRUE') return true;
  if (cleaned === 'false' || cleaned === 'False' || cleaned === 'FALSE') return false;
  if (cleaned === 'null' || cleaned === 'Null' || cleaned === 'NULL' || cleaned === '~') return null;
  if (/^-?\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    if (Number.isSafeInteger(n)) return n;
  }
  if (/^-?\d+\.\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelFlow(inner, ',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => parseYamlScalar(item));
  }
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return {};
    const out: Record<string, unknown> = {};
    for (const part of splitTopLevelFlow(inner, ',')) {
      const colonIdx = part.indexOf(':');
      if (colonIdx <= 0) continue;
      const k = unquoteYamlString(part.slice(0, colonIdx)).trim();
      if (!k || FORBIDDEN_KEYS.has(k)) continue;
      const vRaw = part.slice(colonIdx + 1);
      out[k] = parseYamlScalar(vRaw, k === 'v' || k === 'min');
    }
    return out;
  }
  return cleaned;
}

function countLeadingSpaces(line: string): number {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ') n++;
    else if (line[i] === '\t') n += 2;
    else break;
  }
  return n;
}

interface YamlLine {
  indent: number;
  text: string;
  raw: string;
}

function prepareYamlLines(source: string): YamlLine[] {
  return source.split(/\r?\n/).map((raw) => ({
    indent: countLeadingSpaces(raw),
    text: raw.trim(),
    raw,
  }));
}

function isBlankOrComment(line: YamlLine): boolean {
  return line.text.length === 0 || line.text.startsWith('#');
}

function parseBlockScalar(
  lines: readonly YamlLine[],
  startIdx: number,
  parentIndent: number,
  style: '|' | '>',
): { value: string; nextIdx: number } {
  const collected: string[] = [];
  let blockIndent: number | null = null;
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.text.length === 0) {
      collected.push('');
      i++;
      continue;
    }
    if (line.indent <= parentIndent) {
      break;
    }
    if (blockIndent === null) {
      blockIndent = line.indent;
    }
    const stripChars = Math.min(blockIndent, line.raw.length);
    let stripped = line.raw;
    let removed = 0;
    let pos = 0;
    while (pos < stripped.length && removed < stripChars) {
      if (stripped[pos] === ' ') removed += 1;
      else if (stripped[pos] === '\t') removed += 2;
      else break;
      pos++;
    }
    stripped = stripped.slice(pos);
    collected.push(stripped);
    i++;
  }
  // Trim trailing empty lines for default clip chomping.
  while (collected.length > 0 && collected[collected.length - 1] === '') {
    collected.pop();
  }
  const value = style === '>' ? collected.join(' ').replace(/\s+/g, ' ').trim() : collected.join('\n');
  return { value, nextIdx: i };
}

function splitKeyValueLine(trimmed: string): { key: string; rest: string } | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && trimmed[i - 1] !== '\\') inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble) {
      const next = trimmed[i + 1];
      if (next === undefined || next === ' ' || next === '\t') {
        const key = unquoteYamlString(trimmed.slice(0, i)).trim();
        if (!key) return null;
        return { key, rest: trimmed.slice(i + 1).trim() };
      }
    }
  }
  return null;
}

function parseYamlSequence(
  lines: readonly YamlLine[],
  startIdx: number,
  seqIndent: number,
): { value: unknown[]; nextIdx: number } {
  const arr: unknown[] = [];
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlankOrComment(line)) {
      i++;
      continue;
    }
    if (line.indent < seqIndent) break;
    if (line.indent > seqIndent || !(line.text === '-' || line.text.startsWith('- '))) {
      break;
    }
    const itemRest = line.text === '-' ? '' : line.text.slice(2).trim();
    const itemContentIndent = line.indent + 2;

    if (!itemRest) {
      // Nested block under bare `-`
      let nextNonBlank = i + 1;
      while (nextNonBlank < lines.length && isBlankOrComment(lines[nextNonBlank]!)) nextNonBlank++;
      if (nextNonBlank < lines.length && lines[nextNonBlank]!.indent > line.indent) {
        const child = lines[nextNonBlank]!;
        if (child.text === '-' || child.text.startsWith('- ')) {
          const nested = parseYamlSequence(lines, nextNonBlank, child.indent);
          arr.push(nested.value);
          i = nested.nextIdx;
        } else {
          const nested = parseYamlMapping(lines, nextNonBlank, child.indent);
          arr.push(nested.value);
          i = nested.nextIdx;
        }
      } else {
        arr.push(null);
        i++;
      }
      continue;
    }

    // Inline key-value starting a map item (`- label: Foo`)
    const kv = splitKeyValueLine(itemRest);
    if (kv && !itemRest.startsWith('{') && !itemRest.startsWith('[') && !itemRest.startsWith('"') && !itemRest.startsWith("'")) {
      // Avoid mis-parsing URLs like `- https://example.com` as key `https`!
      // Because `splitKeyValueLine` requires space/EOL after `:`, `https://...` has `/` after `:`, so it returns null!
      const obj: Record<string, unknown> = {};
      const preserveStr = kv.key === 'v' || kv.key === 'min';
      if (!FORBIDDEN_KEYS.has(kv.key)) {
        if (kv.rest === '|' || kv.rest === '|-') {
          const blk = parseBlockScalar(lines, i + 1, line.indent, '|');
          obj[kv.key] = blk.value;
          i = blk.nextIdx;
        } else if (kv.rest === '>' || kv.rest === '>-') {
          const blk = parseBlockScalar(lines, i + 1, line.indent, '>');
          obj[kv.key] = blk.value;
          i = blk.nextIdx;
        } else if (kv.rest === '') {
          obj[kv.key] = '';
          i++;
        } else {
          obj[kv.key] = parseYamlScalar(kv.rest, preserveStr);
          i++;
        }
      } else {
        i++;
      }
      // Continue reading sibling keys of this object indented >= itemContentIndent
      let peek = i;
      while (peek < lines.length && isBlankOrComment(lines[peek]!)) peek++;
      if (peek < lines.length && lines[peek]!.indent >= itemContentIndent) {
        const cont = parseYamlMapping(lines, peek, lines[peek]!.indent);
        Object.assign(obj, cont.value);
        i = cont.nextIdx;
      }
      arr.push(obj);
      continue;
    }

    arr.push(parseYamlScalar(itemRest));
    i++;
  }
  return { value: arr, nextIdx: i };
}

function parseYamlMapping(
  lines: readonly YamlLine[],
  startIdx: number,
  mapIndent: number,
): { value: Record<string, unknown>; nextIdx: number } {
  const obj: Record<string, unknown> = {};
  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlankOrComment(line)) {
      i++;
      continue;
    }
    if (line.indent < mapIndent) break;
    if (line.indent > mapIndent) {
      // Unexpected extra indent; skip safely without crashing.
      i++;
      continue;
    }
    if (line.text === '-' || line.text.startsWith('- ')) break;

    const kv = splitKeyValueLine(line.text);
    if (!kv) {
      i++;
      continue;
    }
    const { key, rest } = kv;
    const preserveStr = key === 'v' || key === 'min' || key === 'formatVersion' || key === 'minReaderVersion';

    if (rest === '|' || rest === '|-' || rest === '|+') {
      const blk = parseBlockScalar(lines, i + 1, line.indent, '|');
      if (!FORBIDDEN_KEYS.has(key)) obj[key] = blk.value;
      i = blk.nextIdx;
      continue;
    }
    if (rest === '>' || rest === '>-' || rest === '>+') {
      const blk = parseBlockScalar(lines, i + 1, line.indent, '>');
      if (!FORBIDDEN_KEYS.has(key)) obj[key] = blk.value;
      i = blk.nextIdx;
      continue;
    }
    if (rest === '') {
      let nextNonBlank = i + 1;
      while (nextNonBlank < lines.length && isBlankOrComment(lines[nextNonBlank]!)) nextNonBlank++;
      if (nextNonBlank < lines.length && lines[nextNonBlank]!.indent > line.indent) {
        const child = lines[nextNonBlank]!;
        if (child.text === '-' || child.text.startsWith('- ')) {
          const seq = parseYamlSequence(lines, nextNonBlank, child.indent);
          if (!FORBIDDEN_KEYS.has(key)) obj[key] = seq.value;
          i = seq.nextIdx;
        } else {
          const nested = parseYamlMapping(lines, nextNonBlank, child.indent);
          if (!FORBIDDEN_KEYS.has(key)) obj[key] = nested.value;
          i = nested.nextIdx;
        }
      } else {
        // Check for YAML sequence at the same indent as the key (`items:\n- foo`)
        if (
          nextNonBlank < lines.length &&
          lines[nextNonBlank]!.indent === line.indent &&
          (lines[nextNonBlank]!.text === '-' || lines[nextNonBlank]!.text.startsWith('- '))
        ) {
          const seq = parseYamlSequence(lines, nextNonBlank, line.indent);
          if (!FORBIDDEN_KEYS.has(key)) obj[key] = seq.value;
          i = seq.nextIdx;
        } else {
          if (!FORBIDDEN_KEYS.has(key)) obj[key] = null;
          i++;
        }
      }
      continue;
    }

    if (!FORBIDDEN_KEYS.has(key)) {
      obj[key] = parseYamlScalar(rest, preserveStr);
    }
    i++;
  }
  return { value: obj, nextIdx: i };
}

/**
 * Parses a `pa-widget` fenced block body (YAML mapping or JSON object) into a
 * plain record without throwing on partial/malformed syntax.
 */
export function parseWidgetYamlBody(source: string): {
  data: Record<string, unknown> | null;
  error: string | null;
} {
  const trimmed = source.trim();
  if (!trimmed) {
    return { data: null, error: 'Widget block is empty.' };
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (!FORBIDDEN_KEYS.has(k)) clean[k] = v;
        }
        return { data: clean, error: null };
      }
      return { data: null, error: 'Widget JSON must be an object.' };
    } catch (err) {
      return {
        data: null,
        error: `Malformed widget JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const lines = prepareYamlLines(source);
  let firstIdx = 0;
  while (firstIdx < lines.length && isBlankOrComment(lines[firstIdx]!)) firstIdx++;
  if (firstIdx >= lines.length) {
    return { data: null, error: 'Widget block is empty.' };
  }
  const firstLine = lines[firstIdx]!;
  if (!splitKeyValueLine(firstLine.text)) {
    return { data: null, error: 'Widget block must be a YAML mapping (key: value).' };
  }
  const { value } = parseYamlMapping(lines, firstIdx, firstLine.indent);
  if (Object.keys(value).length === 0) {
    return { data: null, error: 'Widget block contains no valid key-value fields.' };
  }
  return { data: value, error: null };
}

// ---- Layout Normalization ---------------------------------------------------

export function normalizeWidgetSpan(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(12, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'full') return 12;
    if (s === 'half') return 6;
    if (s === 'third') return 4;
    if (s === 'two-thirds' || s === 'twothirds') return 8;
    if (s === 'quarter') return 3;
    if (/^\d+$/.test(s)) {
      return Math.max(1, Math.min(12, Number(s)));
    }
  }
  return undefined;
}

export function normalizeWidgetHeight(raw: unknown): DashboardWidgetHeightPreset | number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(120, Math.min(1200, Math.round(raw)));
  }
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'auto' || s === 'sm' || s === 'md' || s === 'lg' || s === 'xl') {
      return s;
    }
    const pxMatch = /^(\d+)(?:px)?$/.exec(s);
    if (pxMatch) {
      return Math.max(120, Math.min(1200, Number(pxMatch[1])));
    }
  }
  return undefined;
}

export function resolveWidgetHeightPx(height: DashboardWidgetHeightPreset | number | undefined): number | null {
  if (height === undefined || height === 'auto') return null;
  if (typeof height === 'number') return Math.max(120, Math.min(1200, Math.round(height)));
  switch (height) {
    case 'sm':
      return 240;
    case 'md':
      return 360;
    case 'lg':
      return 500;
    case 'xl':
      return 680;
  }
}

export function parseWidgetLayout(raw: unknown): DashboardWidgetLayout {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const span = normalizeWidgetSpan(obj.span);
  const height = normalizeWidgetHeight(obj.height);
  return {
    ...(span !== undefined ? { span } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

// ---- Bookmark & URL Helpers -------------------------------------------------

/**
 * Allows only `http:` and `https:` URLs for external bookmark links so
 * `javascript:`, `data:`, or `file:` URLs can never render as active anchors.
 */
export function isSafeBookmarkUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeBookmarkItems(raw: unknown): DashboardBookmarkItem[] {
  if (!Array.isArray(raw)) return [];
  const items: DashboardBookmarkItem[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      if (isSafeBookmarkUrl(trimmed)) {
        items.push({ url: trimmed, label: trimmed });
      } else {
        const wikiMatch = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(trimmed);
        if (wikiMatch) {
          const target = wikiMatch[1]!.trim();
          const label = wikiMatch[2]?.trim() || target;
          items.push({ path: target, label });
        } else {
          items.push({ path: trimmed, label: trimmed });
        }
      }
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : undefined;
    const pathVal =
      typeof obj.path === 'string' && obj.path.trim()
        ? obj.path.trim()
        : typeof obj.note === 'string' && obj.note.trim()
          ? obj.note.trim()
          : undefined;
    const urlVal = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim() : undefined;
    const iconVal = typeof obj.icon === 'string' && obj.icon.trim() ? obj.icon.trim() : undefined;
    if (!pathVal && !urlVal) continue;
    items.push({
      ...(label ? { label } : {}),
      ...(pathVal ? { path: pathVal } : {}),
      ...(urlVal ? { url: urlVal } : {}),
      ...(iconVal ? { icon: iconVal } : {}),
    });
  }
  return items;
}

// ---- Single Widget Block Parser ---------------------------------------------

export function parsePaWidgetBlock(
  source: string,
  meta: {
    widgetIndex: number;
    startOffset: number;
    endOffset: number;
    startLine: number;
    fenceChar: '`' | '~';
    fenceLength: number;
    rawFence: string;
    language?: string;
  },
): ParsedDashboardWidgetBlock {
  const stamp = extractWidgetFormatStamp(source);
  const stampTier = stamp
    ? readerTier(WIDGET_SUPPORTED_VERSION, stamp.v, stamp.min)
    : 'full';

  const { data, error } = parseWidgetYamlBody(source);
  const rawTypeVal = data?.type;
  const rawType = typeof rawTypeVal === 'string' && rawTypeVal.trim() ? rawTypeVal.trim() : null;
  const normalizedType = rawType ? rawType.toLowerCase() : null;
  const knownType = normalizedType && isKnownDashboardWidgetType(normalizedType) ? normalizedType : null;
  const unknownType = knownType === null;

  const title =
    typeof data?.title === 'string' && data.title.trim() ? data.title.trim() : null;
  const layout = parseWidgetLayout(data?.layout);

  // If min > supported OR widget type is unknown -> refuse tier (renders NeedsNewerVersionCard).
  const tier: ReaderTier = stampTier === 'refuse' || unknownType ? 'refuse' : stampTier;

  const options: Record<string, unknown> = {};
  const extraKeys: Record<string, unknown> = {};

  if (data) {
    // Support optional nested `options:` map first, then top-level option keys (top-level wins).
    if (data.options && typeof data.options === 'object' && !Array.isArray(data.options)) {
      for (const [k, v] of Object.entries(data.options as Record<string, unknown>)) {
        if (!FORBIDDEN_KEYS.has(k) && v !== undefined) {
          options[k] = v;
        }
      }
    }
    const knownOpts = knownType ? KNOWN_OPTION_KEYS_BY_TYPE[knownType] : null;
    for (const [k, v] of Object.entries(data)) {
      if (KNOWN_TOP_LEVEL_WIDGET_KEYS.has(k) || FORBIDDEN_KEYS.has(k) || v === undefined) {
        continue;
      }
      if (!knownOpts || knownOpts.has(k)) {
        options[k] = v;
      } else {
        extraKeys[k] = v;
      }
    }
  }

  return {
    widgetIndex: meta.widgetIndex,
    fenceKind: 'pa-widget',
    language: meta.language ?? WIDGET_FENCE_LANGUAGE,
    startOffset: meta.startOffset,
    endOffset: meta.endOffset,
    startLine: meta.startLine,
    fenceChar: meta.fenceChar,
    fenceLength: meta.fenceLength,
    source,
    rawFence: meta.rawFence,
    rawType,
    widgetType: knownType,
    title,
    layout,
    stamp,
    tier,
    unknownType,
    parseError: error,
    options,
    extraKeys,
  };
}

// ---- Dashboard Document Scanner (Exact Offsets) -----------------------------

interface LineRecord {
  text: string;
  eol: string;
  startOffset: number;
  endOffset: number; // exclusive of eol
  endWithEol: number;
}

function scanLinesWithOffsets(markdown: string): LineRecord[] {
  const out: LineRecord[] = [];
  let start = 0;
  for (let i = 0; i < markdown.length; i++) {
    const ch = markdown.charCodeAt(i);
    if (ch === 13 && markdown.charCodeAt(i + 1) === 10) {
      out.push({
        text: markdown.slice(start, i),
        eol: '\r\n',
        startOffset: start,
        endOffset: i,
        endWithEol: i + 2,
      });
      i++;
      start = i + 1;
    } else if (ch === 10) {
      out.push({
        text: markdown.slice(start, i),
        eol: '\n',
        startOffset: start,
        endOffset: i,
        endWithEol: i + 1,
      });
      start = i + 1;
    }
  }
  if (start < markdown.length || out.length === 0) {
    out.push({
      text: markdown.slice(start),
      eol: '',
      startOffset: start,
      endOffset: markdown.length,
      endWithEol: markdown.length,
    });
  }
  return out;
}

function detectEol(markdown: string): '\r\n' | '\n' {
  const idx = markdown.indexOf('\n');
  return idx > 0 && markdown.charCodeAt(idx - 1) === 13 ? '\r\n' : '\n';
}

/**
 * Parses a dashboard Markdown document into exact-offset segments of ordinary
 * Markdown and widget blocks (`pa-widget` and `tasks`), preserving every byte
 * of frontmatter and hand-written prose.
 */
export function parseDashboardDocument(markdown: string): ParsedDashboardDocument {
  const eol = detectEol(markdown);
  const lines = scanLinesWithOffsets(markdown);

  // 1. Detect frontmatter (if present at line 0).
  let rawFrontmatter: string | null = null;
  let bodyLineIdx = 0;
  let bodyStartOffset = 0;

  if (lines.length > 0) {
    const firstText = lines[0]!.text.startsWith('\uFEFF') ? lines[0]!.text.slice(1) : lines[0]!.text;
    if (/^---[ \t]*$/.test(firstText)) {
      for (let i = 1; i < lines.length; i++) {
        if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) {
          rawFrontmatter = lines
            .slice(1, i)
            .map((l) => l.text)
            .join('\n');
          bodyLineIdx = i + 1;
          bodyStartOffset = lines[i]!.endWithEol;
          break;
        }
      }
    }
  }

  const dashboardStamp = extractFrontmatterFormatStamp(rawFrontmatter, DASHBOARD_FRONTMATTER_KEY);
  const dashboardTier: ReaderTier = dashboardStamp
    ? readerTier(DASHBOARD_SUPPORTED_VERSION, dashboardStamp.v, dashboardStamp.min)
    : 'full';

  // 2. Scan body for fenced blocks (`pa-widget` and `tasks`).
  const segments: DashboardDocumentSegment[] = [];
  const widgets: ParsedDashboardWidgetBlock[] = [];

  let mdStartOffset: number | null = null;
  let mdEndOffset = bodyStartOffset;

  const flushMarkdown = (): void => {
    if (mdStartOffset === null) return;
    const rawSlice = markdown.slice(mdStartOffset, mdEndOffset);
    if (rawSlice.trim().length > 0) {
      segments.push({
        kind: 'markdown',
        startOffset: mdStartOffset,
        endOffset: mdEndOffset,
        source: rawSlice,
      });
    }
    mdStartOffset = null;
  };

  let i = bodyLineIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)(.*)$/.exec(line.text);
    if (!openMatch) {
      if (mdStartOffset === null) mdStartOffset = line.startOffset;
      mdEndOffset = line.endWithEol;
      i++;
      continue;
    }

    const fenceMarker = openMatch[1]!;
    const fenceChar = fenceMarker[0] as '`' | '~';
    const fenceLen = fenceMarker.length;
    const language = (openMatch[2] ?? '').trim();
    const restInfo = openMatch[3] ?? '';
    if (fenceChar === '`' && restInfo.includes('`')) {
      if (mdStartOffset === null) mdStartOffset = line.startOffset;
      mdEndOffset = line.endWithEol;
      i++;
      continue;
    }

    const closeRe =
      fenceChar === '`'
        ? new RegExp(`^[ ]{0,3}\`{${fenceLen},}[ \\t]*$`)
        : new RegExp(`^[ ]{0,3}~{${fenceLen},}[ \\t]*$`);

    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (closeRe.test(lines[j]!.text)) {
        closed = true;
        break;
      }
      j++;
    }

    const lowerLang = language.toLowerCase();
    if (closed && (lowerLang === WIDGET_FENCE_LANGUAGE || lowerLang === TASKS_FENCE_LANGUAGE)) {
      flushMarkdown();
      const startOffset = line.startOffset;
      const endOffset = lines[j]!.endOffset;
      const rawFence = markdown.slice(startOffset, endOffset);
      const innerSource = lines
        .slice(i + 1, j)
        .map((l) => l.text)
        .join('\n');
      const widgetIndex = widgets.length;

      let widget: ParsedDashboardWidgetBlock;
      if (lowerLang === TASKS_FENCE_LANGUAGE) {
        widget = {
          widgetIndex,
          fenceKind: 'tasks',
          language,
          startOffset,
          endOffset,
          startLine: i + 1,
          fenceChar,
          fenceLength: fenceLen,
          source: innerSource,
          rawFence,
          rawType: 'tasks',
          widgetType: 'tasks',
          title: null,
          layout: { span: DEFAULT_WIDGET_SPAN.tasks },
          stamp: null,
          tier: 'full',
          unknownType: false,
          parseError: null,
          options: { query: innerSource, showNewTask: true },
          extraKeys: {},
        };
      } else {
        widget = parsePaWidgetBlock(innerSource, {
          widgetIndex,
          startOffset,
          endOffset,
          startLine: i + 1,
          fenceChar,
          fenceLength: fenceLen,
          rawFence,
          language,
        });
      }

      widgets.push(widget);
      segments.push({ kind: 'widget', widget });
      i = j + 1;
      continue;
    }

    // Non-widget fenced block: keep untouched inside markdown segment.
    const endIdx = closed ? j : lines.length - 1;
    if (mdStartOffset === null) mdStartOffset = line.startOffset;
    mdEndOffset = lines[endIdx]!.endWithEol;
    i = endIdx + 1;
  }

  flushMarkdown();

  return {
    rawFrontmatter,
    bodyStartOffset,
    dashboardStamp,
    dashboardTier,
    eol,
    segments,
    widgets,
  };
}

// ---- Canonical YAML & Fenced Block Serializer -------------------------------

function needsYamlQuotes(val: string): boolean {
  if (val === '') return true;
  if (/^\s|\s$/.test(val)) return true;
  if (/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(val)) return true;
  if (/[:#[\]{}&*!|>'"%@`,?]/.test(val)) return true;
  if (val.startsWith('- ')) return true;
  return false;
}

function formatYamlScalar(val: unknown, forceQuoteString = false): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const str = String(val);
  if (forceQuoteString || needsYamlQuotes(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function serializeYamlEntry(key: string, value: unknown, indent: string, forceQuoteString = false): string[] {
  if (value === undefined || value === null || FORBIDDEN_KEYS.has(key)) return [];

  if (typeof value === 'string' && value.includes('\n')) {
    const subLines = value.split(/\r?\n/).map((l) => `${indent}  ${l}`);
    return [`${indent}${key}: |`, ...subLines];
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const lines: string[] = [`${indent}${key}:`];
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item as Record<string, unknown>).filter(
          ([k, v]) => !FORBIDDEN_KEYS.has(k) && v !== undefined && v !== null && v !== '',
        );
        if (entries.length === 0) continue;
        const [firstK, firstV] = entries[0]!;
        lines.push(`${indent}  - ${firstK}: ${formatYamlScalar(firstV)}`);
        for (let idx = 1; idx < entries.length; idx++) {
          const [ek, ev] = entries[idx]!;
          lines.push(`${indent}    ${ek}: ${formatYamlScalar(ev)}`);
        }
      } else {
        lines.push(`${indent}  - ${formatYamlScalar(item)}`);
      }
    }
    return lines;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([k, v]) => !FORBIDDEN_KEYS.has(k) && v !== undefined && v !== null && v !== '',
    );
    if (entries.length === 0) return [];
    const lines: string[] = [`${indent}${key}:`];
    for (const [k, v] of entries) {
      lines.push(...serializeYamlEntry(k, v, `${indent}  `, k === 'v' || k === 'min'));
    }
    return lines;
  }

  return [`${indent}${key}: ${formatYamlScalar(value, forceQuoteString)}`];
}

function chooseFenceDelimiter(innerBody: string, preferredChar: '`' | '~' = '`', preferredLen = 3): string {
  const char = preferredChar;
  let len = Math.max(3, preferredLen);
  const re = new RegExp(`^[ ]{0,3}${char === '`' ? '`' : '~'}{${len},}`, 'm');
  while (re.test(innerBody)) {
    len++;
    if (len > 10) break;
    const nextRe = new RegExp(`^[ ]{0,3}${char === '`' ? '`' : '~'}{${len},}`, 'm');
    if (!nextRe.test(innerBody)) break;
  }
  return char.repeat(len);
}

/**
 * Serializes a `DashboardWidgetConfig` to a fenced `pa-widget` code block.
 * Preserves existing `v` / `min` via `stampOnWrite` when `existingStamp` is passed.
 */
export function serializePaWidgetBlock(
  config: DashboardWidgetConfig,
  opts?: {
    eol?: '\r\n' | '\n';
    fenceChar?: '`' | '~';
    fenceLength?: number;
    existingStamp?: { v: string | null; min: string | null } | null;
  },
): string {
  const eol = opts?.eol ?? '\n';
  const lines: string[] = [];

  lines.push(`type: ${config.type}`);
  if (config.title && config.title.trim()) {
    lines.push(...serializeYamlEntry('title', config.title.trim(), ''));
  }

  // Only emit v/min if explicitly requested or already present on the block
  // (using stampOnWrite so we never lower an existing newer stamp).
  const existingV = config.v ?? opts?.existingStamp?.v ?? null;
  const existingMin = config.min ?? opts?.existingStamp?.min ?? null;
  if (existingV || existingMin) {
    const stamped = stampOnWrite({
      existingV,
      existingMin,
      writerVersion: WIDGET_SUPPORTED_VERSION,
      requiredMin: '1.0',
    });
    lines.push(`v: ${JSON.stringify(stamped.v)}`);
    lines.push(`min: ${JSON.stringify(stamped.min)}`);
  }

  if (config.layout) {
    const layoutObj: Record<string, unknown> = {};
    if (config.layout.span !== undefined) {
      layoutObj.span = normalizeWidgetSpan(config.layout.span);
    }
    if (config.layout.height !== undefined && config.layout.height !== 'auto') {
      layoutObj.height = normalizeWidgetHeight(config.layout.height);
    }
    if (Object.keys(layoutObj).length > 0) {
      lines.push(...serializeYamlEntry('layout', layoutObj, ''));
    }
  }

  // Emit type-specific options cleanly in deterministic key order.
  const optKeys = Object.keys(config.options)
    .filter((k) => !FORBIDDEN_KEYS.has(k) && !KNOWN_TOP_LEVEL_WIDGET_KEYS.has(k))
    .sort();
  for (const k of optKeys) {
    const v = config.options[k];
    if (v === undefined || v === null || v === '') continue;
    lines.push(...serializeYamlEntry(k, v, ''));
  }

  // Preserve any unknown extra keys from newer writers.
  if (config.extraKeys) {
    const extraKeys = Object.keys(config.extraKeys)
      .filter((k) => !FORBIDDEN_KEYS.has(k) && !KNOWN_TOP_LEVEL_WIDGET_KEYS.has(k) && !(k in config.options))
      .sort();
    for (const k of extraKeys) {
      lines.push(...serializeYamlEntry(k, config.extraKeys[k], ''));
    }
  }

  const body = lines.join(eol);
  const fence = chooseFenceDelimiter(body, opts?.fenceChar ?? '`', opts?.fenceLength ?? 3);
  return `${fence}${WIDGET_FENCE_LANGUAGE}${eol}${body}${eol}${fence}`;
}

/**
 * Serializes a native Obsidian Tasks plugin fenced code block (` ```tasks `).
 */
export function serializeTasksWidgetBlock(
  query: string,
  opts?: { eol?: '\r\n' | '\n'; fenceChar?: '`' | '~'; fenceLength?: number },
): string {
  const eol = opts?.eol ?? '\n';
  const normalized = query.replace(/\r\n/g, '\n').trim();
  const body = normalized ? normalized.split('\n').join(eol) : 'not done';
  const fence = chooseFenceDelimiter(body, opts?.fenceChar ?? '`', opts?.fenceLength ?? 3);
  return `${fence}${TASKS_FENCE_LANGUAGE}${eol}${body}${eol}${fence}`;
}

// ---- Whole-Block Byte-Preserving Dashboard Splicers -------------------------

export interface DashboardSpliceResult {
  content: string;
  changed: boolean;
}

/**
 * Replaces a single widget's fenced block in place, preserving every byte of
 * frontmatter, hand-written Markdown, and every other widget verbatim.
 */
export function spliceDashboardUpdateWidget(
  markdown: string,
  widgetIndex: number,
  next: { fenceKind: 'pa-widget'; config: DashboardWidgetConfig } | { fenceKind: 'tasks'; query: string },
): DashboardSpliceResult {
  const doc = parseDashboardDocument(markdown);
  const target = doc.widgets[widgetIndex];
  if (!target) {
    return { content: markdown, changed: false };
  }
  const replacement =
    next.fenceKind === 'tasks'
      ? serializeTasksWidgetBlock(next.query, {
          eol: doc.eol,
          fenceChar: target.fenceChar,
          fenceLength: target.fenceLength,
        })
      : serializePaWidgetBlock(
          {
            ...next.config,
            extraKeys: next.config.extraKeys ?? target.extraKeys,
          },
          {
            eol: doc.eol,
            fenceChar: target.fenceChar,
            fenceLength: target.fenceLength,
            existingStamp: target.stamp,
          },
        );
  if (replacement === target.rawFence) {
    return { content: markdown, changed: false };
  }
  const content = markdown.slice(0, target.startOffset) + replacement + markdown.slice(target.endOffset);
  return { content, changed: content !== markdown };
}

/**
 * Removes a single widget's fenced block cleanly without altering hand-written
 * Markdown before or after it.
 */
export function spliceDashboardRemoveWidget(
  markdown: string,
  widgetIndex: number,
): DashboardSpliceResult {
  const doc = parseDashboardDocument(markdown);
  const target = doc.widgets[widgetIndex];
  if (!target) {
    return { content: markdown, changed: false };
  }

  let cutStart = target.startOffset;
  let cutEnd = target.endOffset;
  const eol = doc.eol;

  // Consume the block's trailing newline (and one separating blank line if present).
  if (markdown.startsWith(eol, cutEnd)) {
    cutEnd += eol.length;
    if (markdown.startsWith(eol, cutEnd)) {
      cutEnd += eol.length;
    }
  } else if (cutStart >= eol.length && markdown.slice(cutStart - eol.length, cutStart) === eol) {
    // Widget was at EOF with no trailing newline: consume one leading newline instead.
    cutStart -= eol.length;
  }

  const content = markdown.slice(0, cutStart) + markdown.slice(cutEnd);
  return { content, changed: content !== markdown };
}

/**
 * Reorders widgets by moving the widget at `fromIndex` to `toIndex`.
 *
 * Whole fenced blocks are swapped across existing widget slots verbatim — every
 * byte of frontmatter, hand-written Markdown between widgets, and each widget's
 * own raw bytes (including unknown/refused widgets) survives untouched.
 */
export function spliceDashboardMoveWidget(
  markdown: string,
  fromIndex: number,
  toIndex: number,
): DashboardSpliceResult {
  const doc = parseDashboardDocument(markdown);
  const count = doc.widgets.length;
  if (
    fromIndex < 0 ||
    fromIndex >= count ||
    toIndex < 0 ||
    toIndex >= count ||
    fromIndex === toIndex
  ) {
    return { content: markdown, changed: false };
  }

  const reorderedRaw = doc.widgets.map((w) => w.rawFence);
  const [moved] = reorderedRaw.splice(fromIndex, 1);
  reorderedRaw.splice(toIndex, 0, moved!);

  // Apply replacements from end to start so offsets stay exact.
  let out = markdown;
  for (let i = count - 1; i >= 0; i--) {
    const slot = doc.widgets[i]!;
    const nextRaw = reorderedRaw[i]!;
    if (nextRaw !== slot.rawFence) {
      out = out.slice(0, slot.startOffset) + nextRaw + out.slice(slot.endOffset);
    }
  }

  return { content: out, changed: out !== markdown };
}

/**
 * Inserts a new widget fenced block into a dashboard without touching any
 * existing frontmatter, hand-written Markdown, or other widgets.
 */
export function spliceDashboardAddWidget(
  markdown: string,
  next: { fenceKind: 'pa-widget'; config: DashboardWidgetConfig } | { fenceKind: 'tasks'; query: string },
  opts?: { insertAfterWidgetIndex?: number },
): DashboardSpliceResult {
  const doc = parseDashboardDocument(markdown);
  const eol = doc.eol;
  const blockText =
    next.fenceKind === 'tasks'
      ? serializeTasksWidgetBlock(next.query, { eol })
      : serializePaWidgetBlock(next.config, { eol });

  if (
    opts?.insertAfterWidgetIndex !== undefined &&
    opts.insertAfterWidgetIndex >= 0 &&
    opts.insertAfterWidgetIndex < doc.widgets.length
  ) {
    const anchor = doc.widgets[opts.insertAfterWidgetIndex]!;
    const insertAt = anchor.endOffset;
    const insertion = `${eol}${eol}${blockText}`;
    const content = markdown.slice(0, insertAt) + insertion + markdown.slice(insertAt);
    return { content, changed: true };
  }

  // Append at end of document with clean blank-line separation.
  if (markdown.length === 0) {
    return { content: `${blockText}${eol}`, changed: true };
  }
  let sep: string;
  if (markdown.endsWith(`${eol}${eol}`)) {
    sep = '';
  } else if (markdown.endsWith(eol)) {
    sep = eol;
  } else {
    sep = `${eol}${eol}`;
  }
  const content = `${markdown}${sep}${blockText}${eol}`;
  return { content, changed: true };
}

// ---- Starter Template & Path Helpers ----------------------------------------

/**
 * Generates a starter Markdown dashboard note stamped with `pa-dashboard: "1.0"`
 * and `pa-dashboard-min: "1.0"`. Reads cleanly in Obsidian as Markdown + code
 * blocks, and its `tasks` block renders via the Obsidian Tasks plugin.
 */
export function createNewDashboardMarkdown(title = 'Dashboard'): string {
  const safeTitle = title.trim() || 'Dashboard';
  return [
    '---',
    `${DASHBOARD_FRONTMATTER_KEY}: "${DASHBOARD_SUPPORTED_VERSION}"`,
    `${DASHBOARD_FRONTMATTER_MIN_KEY}: "1.0"`,
    '---',
    '',
    `# ${safeTitle}`,
    '',
    '```pa-widget',
    'type: capture',
    'title: Quick capture',
    'layout:',
    '  span: 4',
    'target: daily',
    '```',
    '',
    '```tasks',
    'not done',
    'limit 10',
    '```',
    '',
    '```pa-widget',
    'type: recent',
    'title: Recently modified',
    'layout:',
    '  span: 6',
    'limit: 8',
    '```',
    '',
    '```pa-widget',
    'type: calendar',
    'title: Calendar',
    'layout:',
    '  span: 6',
    'view: month',
    '```',
    '',
  ].join('\n');
}

/**
 * Normalizes a folder + filename input into a safe vault-relative `.md` path
 * for a new dashboard note.
 */
export function buildNewDashboardPath(folder: string, rawName: string): string {
  const cleanedFolder = folder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let base = rawName.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!base) base = 'Dashboard';
  if (!base.toLowerCase().endsWith('.md')) {
    base = `${base}.md`;
  }
  return cleanedFolder ? `${cleanedFolder}/${base}` : base;
}

/**
 * Concise dashboard format specification injected into vault-attached Pocket
 * Agent prompts so requests like "make me a weekly dashboard" author valid,
 * Obsidian-friendly dashboard notes with normal approval-gated file tools.
 */
export const DASHBOARD_AGENT_FORMAT_GUIDE =
  'Dashboards are ordinary Markdown notes with frontmatter `pa-dashboard: "1.0"` and `pa-dashboard-min: "1.0"`. ' +
  'Prose between widgets renders normally. Widgets are fenced blocks: use ```tasks (Obsidian Tasks query lines: ' +
  '`done`/`not done`, `due before <date>`, `path includes <x>`, `tag includes #<t>`, `sort by due|priority`, `group by path|due`, `limit <n>`) ' +
  'for task lists, or ```pa-widget with YAML fields `type`, optional `title`, optional `layout: { span: 1..12, height: auto|sm|md|lg|xl|<px> }`, ' +
  'and type-specific options. Supported `pa-widget` types: ' +
  '`tasks` (`query`, `limit`, `showNewTask`), ' +
  '`day-planner` (`date`: `today` or `YYYY-MM-DD`), ' +
  '`calendar` (`view`: `month` or `week`), ' +
  '`kanban` (`path`: board `.md` path), ' +
  '`canvas` (`path`: `.canvas` path, `mode`: `readonly` or `static`), ' +
  '`recent` (`folder`, `tag`, `limit`), ' +
  '`links` (`path`: note path, `mode`: `backlinks`|`graph`|`both`, `includeUnlinked`, `limit`), ' +
  '`note` (`path`: note path, optional `heading`), ' +
  '`capture` (`target`: `daily`|`inbox`|`task`, `label`, optional `taskDestination`, `boardPath`, `boardLane`, `dailyHeading`), ' +
  '`bookmarks` (`items`: list of `{ label, path }` or `{ label, url }`).';
