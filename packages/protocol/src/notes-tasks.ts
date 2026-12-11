import { z } from 'zod';

/**
 * PA-203 (Notes v2 Foundation): Task schemas, Markdown task parser (Dataview
 * inline fields + Obsidian Tasks emoji format), single-line splicer (Dataview
 * writes + recurrence), and Tasks query language parser/evaluator.
 *
 * Shared in `packages/protocol` so server indexing/queries and client previews
 * always agree on task parsing, date ranges, filtering, sorting, and unsupported
 * query clauses.
 */

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export const IsoDateString = z
  .string()
  .refine((v) => isValidIsoDate(v), { message: 'Date must be a valid YYYY-MM-DD calendar date.' });

export const TaskPriority = z.enum(['highest', 'high', 'medium', 'low', 'lowest']);
export type TaskPriority = z.infer<typeof TaskPriority>;

export const TaskStatusCategory = z.enum(['todo', 'done', 'cancelled', 'in_progress', 'other']);
export type TaskStatusCategory = z.infer<typeof TaskStatusCategory>;

export function classifyTaskStatus(statusChar: string): TaskStatusCategory {
  if (statusChar === ' ') return 'todo';
  if (statusChar === 'x' || statusChar === 'X') return 'done';
  if (statusChar === '-') return 'cancelled';
  if (statusChar === '/') return 'in_progress';
  return 'other';
}

export const NoteTaskItem = z.object({
  vaultId: z.string(),
  path: z.string(),
  /** 1-based line number inside `path`. */
  line: z.number().int().positive(),
  /** Single status character inside `[...]`, preserved verbatim. */
  statusChar: z.string().length(1),
  status: TaskStatusCategory,
  /** Task description with parsed metadata fields and trailing block id removed. */
  text: z.string(),
  /** Exact source line from the note (without line terminator). */
  rawLine: z.string(),
  due: z.string().nullable(),
  scheduled: z.string().nullable(),
  start: z.string().nullable(),
  created: z.string().nullable(),
  completion: z.string().nullable(),
  cancelled: z.string().nullable(),
  priority: TaskPriority.nullable(),
  repeat: z.string().nullable(),
  tags: z.array(z.string()),
  blockId: z.string().nullable(),
  /** Current SHA-256 hash of the owning note file (`baseVersion` for toggle/update). */
  fileVersion: z.string(),
});
export type NoteTaskItem = z.infer<typeof NoteTaskItem>;

export const TaskQueryUnsupportedLine = z.object({
  line: z.number().int().positive(),
  text: z.string(),
  reason: z.string(),
});
export type TaskQueryUnsupportedLine = z.infer<typeof TaskQueryUnsupportedLine>;

export const TaskQueryGroupBy = z.enum(['path', 'due']);
export type TaskQueryGroupBy = z.infer<typeof TaskQueryGroupBy>;

export const TaskQueryGroup = z.object({
  key: z.string(),
  label: z.string(),
  tasks: z.array(NoteTaskItem),
});
export type TaskQueryGroup = z.infer<typeof TaskQueryGroup>;

export const NoteTasksQueryResponse = z.object({
  vaultId: z.string(),
  query: z.string(),
  today: z.string(),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
  unsupportedLines: z.array(TaskQueryUnsupportedLine),
  groupBy: TaskQueryGroupBy.nullable(),
  tasks: z.array(NoteTaskItem),
  groups: z.array(TaskQueryGroup).optional(),
});
export type NoteTasksQueryResponse = z.infer<typeof NoteTasksQueryResponse>;

export const ToggleNoteTaskRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  line: z.number().int().positive(),
  /** Required SHA-256 of the note file; stale writes return 409. */
  baseVersion: z.string().trim().min(8).max(128),
  /** Optional explicit target status char; omitted toggles done <-> todo. */
  targetStatusChar: z.string().length(1).optional(),
});
export type ToggleNoteTaskRequest = z.infer<typeof ToggleNoteTaskRequest>;

export const ToggleNoteTaskResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  version: z.string(),
  /** 1-based line number of the toggled task after the edit (shifts +1 if a next occurrence was inserted above). */
  line: z.number().int().positive(),
  statusChar: z.string().length(1),
  status: TaskStatusCategory,
  task: NoteTaskItem,
  recurrenceCreated: z.boolean(),
  nextTask: NoteTaskItem.nullable(),
  /** Populated e.g. when a recurring task had an unparseable repeat rule and completed without spawning a next occurrence. */
  warning: z.string().nullable(),
});
export type ToggleNoteTaskResponse = z.infer<typeof ToggleNoteTaskResponse>;

export const UpdateNoteTaskPatch = z.object({
  statusChar: z.string().length(1).optional(),
  text: z.string().max(4000).optional(),
  due: IsoDateString.nullable().optional(),
  scheduled: IsoDateString.nullable().optional(),
  start: IsoDateString.nullable().optional(),
  created: IsoDateString.nullable().optional(),
  completion: IsoDateString.nullable().optional(),
  cancelled: IsoDateString.nullable().optional(),
  priority: TaskPriority.nullable().optional(),
  repeat: z.string().trim().min(1).max(200).nullable().optional(),
});
export type UpdateNoteTaskPatch = z.infer<typeof UpdateNoteTaskPatch>;

export const UpdateNoteTaskRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  line: z.number().int().positive(),
  baseVersion: z.string().trim().min(8).max(128),
  patch: UpdateNoteTaskPatch,
});
export type UpdateNoteTaskRequest = z.infer<typeof UpdateNoteTaskRequest>;

export const UpdateNoteTaskResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  version: z.string(),
  line: z.number().int().positive(),
  task: NoteTaskItem,
});
export type UpdateNoteTaskResponse = z.infer<typeof UpdateNoteTaskResponse>;

// ---- Date Utilities ---------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

export function formatLocalIsoDate(date: Date = new Date()): string {
  return `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseIsoParts(iso: string): { year: number; month: number; day: number } {
  return {
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
  };
}

function daysInUtcMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export function addDaysIso(isoDate: string, deltaDays: number): string {
  const { year, month, day } = parseIsoParts(isoDate);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export type RepeatUnit = 'day' | 'week' | 'month' | 'year';

export interface ParsedRepeatRule {
  count: number;
  unit: RepeatUnit;
  whenDone: boolean;
}

/**
 * Parses a supported recurrence rule of the form:
 * `every [N] day(s)|week(s)|month(s)|year(s) [when done]`
 * Returns `null` when the rule is unsupported or invalid (e.g. `N <= 0`).
 */
export function parseRepeatRule(raw: string): ParsedRepeatRule | null {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  const m = /^every(?:\s+(\d+))?\s+(days?|weeks?|months?|years?)(\s+when\s+done)?$/i.exec(trimmed);
  if (!m) return null;
  const count = m[1] ? Number(m[1]) : 1;
  if (!Number.isSafeInteger(count) || count < 1 || count > 10_000) return null;
  const unitRaw = m[2]!.toLowerCase();
  const unit: RepeatUnit = unitRaw.startsWith('day')
    ? 'day'
    : unitRaw.startsWith('week')
      ? 'week'
      : unitRaw.startsWith('month')
        ? 'month'
        : 'year';
  return {
    count,
    unit,
    whenDone: Boolean(m[3]),
  };
}

/**
 * Advances a `YYYY-MM-DD` date by `count` days, weeks, months, or years.
 * Month and year advances clamp to the last valid day of the destination month
 * (e.g. `2026-01-31` + 1 month -> `2026-02-28`).
 */
export function addRepeatInterval(isoDate: string, count: number, unit: RepeatUnit): string {
  if (unit === 'day') return addDaysIso(isoDate, count);
  if (unit === 'week') return addDaysIso(isoDate, count * 7);
  const { year, month, day } = parseIsoParts(isoDate);
  if (unit === 'month') {
    const totalMonths = year * 12 + (month - 1) + count;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonth = (totalMonths % 12) + 1;
    const clampedDay = Math.min(day, daysInUtcMonth(targetYear, targetMonth));
    return `${pad4(targetYear)}-${pad2(targetMonth)}-${pad2(clampedDay)}`;
  }
  const targetYear = year + count;
  const clampedDay = Math.min(day, daysInUtcMonth(targetYear, month));
  return `${pad4(targetYear)}-${pad2(month)}-${pad2(clampedDay)}`;
}

// ---- Task Line Parser -------------------------------------------------------

export type TaskMetaField =
  | 'due'
  | 'scheduled'
  | 'start'
  | 'created'
  | 'completion'
  | 'cancelled'
  | 'priority'
  | 'repeat';

export interface TaskMetaSpan {
  field: TaskMetaField;
  value: string;
  format: 'dataview' | 'emoji';
  /** 0-based inclusive/exclusive offsets relative to the inspected string. */
  start: number;
  end: number;
}

type MatchedMetaToken = TaskMetaSpan;

export interface ParsedNoteTask {
  line: number;
  statusChar: string;
  status: TaskStatusCategory;
  text: string;
  rawLine: string;
  due: string | null;
  scheduled: string | null;
  start: string | null;
  created: string | null;
  completion: string | null;
  cancelled: string | null;
  priority: TaskPriority | null;
  repeat: string | null;
  tags: string[];
  blockId: string | null;
}

interface ParsedTaskLineInternal extends ParsedNoteTask {
  indent: string;
  bullet: string;
  statusBracketStart: number;
  bodyStart: number;
  body: string;
  metaTokens: MatchedMetaToken[];
  blockIdSpan: { start: number; end: number } | null;
}

const TASK_LINE_RE = /^([ \t]*(?:>[ \t]*)*)([-*+]|\d+[.)])[ \t]+\[(.)\](?:([ \t]+)(.*)|[ \t]*)$/;

const DATAVIEW_KEY_MAP: Readonly<Record<string, TaskMetaField>> = {
  due: 'due',
  scheduled: 'scheduled',
  start: 'start',
  created: 'created',
  completion: 'completion',
  completed: 'completion',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  priority: 'priority',
  repeat: 'repeat',
};

const PRIORITY_VALUES = new Set<string>(['highest', 'high', 'medium', 'low', 'lowest']);

const EMOJI_DATE_FIELDS: ReadonlyArray<{ emoji: string; field: TaskMetaField }> = [
  { emoji: '\u{1F4C5}', field: 'due' }, // 📅
  { emoji: '\u{23F3}', field: 'scheduled' }, // ⏳
  { emoji: '\u{1F6EB}', field: 'start' }, // 🛫
  { emoji: '\u{2795}', field: 'created' }, // ➕
  { emoji: '\u{2705}', field: 'completion' }, // ✅
  { emoji: '\u{274C}', field: 'cancelled' }, // ❌
];

const EMOJI_PRIORITY_FIELDS: ReadonlyArray<{ emoji: string; value: TaskPriority }> = [
  { emoji: '\u{1F53A}', value: 'highest' }, // 🔺
  { emoji: '\u{23EB}', value: 'high' }, // ⏫
  { emoji: '\u{1F53C}', value: 'medium' }, // 🔼
  { emoji: '\u{1F53D}', value: 'low' }, // 🔽
  { emoji: '\u{23EC}', value: 'lowest' }, // ⏬
];

const REPEAT_EMOJI = '\u{1F501}'; // 🔁

const TAG_HAS_NON_DIGIT = /[^\d]/;
const VALID_TAG_RE = /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+$/u;

export function normalizeTaskTag(raw: string): string | null {
  const cleaned = raw.trim().replace(/^#+/, '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!cleaned || !TAG_HAS_NON_DIGIT.test(cleaned) || !VALID_TAG_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function taskTagMatches(candidateTag: string, filterTag: string): boolean {
  return candidateTag === filterTag || candidateTag.startsWith(`${filterTag}/`);
}

interface CharSpan {
  start: number;
  end: number;
}

function findInlineCodeSpans(body: string): CharSpan[] {
  const spans: CharSpan[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== '`') {
      i++;
      continue;
    }
    let ticks = 1;
    while (i + ticks < body.length && body[i + ticks] === '`') ticks++;
    const fence = '`'.repeat(ticks);
    const closeIdx = body.indexOf(fence, i + ticks);
    if (closeIdx === -1) {
      i += ticks;
      continue;
    }
    spans.push({ start: i, end: closeIdx + ticks });
    i = closeIdx + ticks;
  }
  return spans;
}

function overlapsAny(start: number, end: number, spans: readonly CharSpan[]): boolean {
  for (const s of spans) {
    if (start < s.end && end > s.start) return true;
  }
  return false;
}

function validateMetaValue(field: TaskMetaField, rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (
    field === 'due' ||
    field === 'scheduled' ||
    field === 'start' ||
    field === 'created' ||
    field === 'completion' ||
    field === 'cancelled'
  ) {
    return isValidIsoDate(trimmed) ? trimmed : null;
  }
  if (field === 'priority') {
    const lower = trimmed.toLowerCase();
    return PRIORITY_VALUES.has(lower) ? lower : null;
  }
  // repeat
  return trimmed;
}

function scanTaskMetaTokens(body: string): {
  metaTokens: MatchedMetaToken[];
  blockId: string | null;
  blockIdSpan: { start: number; end: number } | null;
} {
  const codeSpans = findInlineCodeSpans(body);
  const metaTokens: MatchedMetaToken[] = [];
  const claimedSpans: CharSpan[] = [...codeSpans];

  // 1. Trailing Obsidian block ID (` ^block-id`) outside inline code.
  let blockId: string | null = null;
  let blockIdSpan: { start: number; end: number } | null = null;
  const blockMatch = /(?:^|[ \t]+)\^([A-Za-z0-9-]+)[ \t]*$/.exec(body);
  if (blockMatch && blockMatch[1]) {
    const bStart = blockMatch.index;
    const bEnd = body.length;
    if (!overlapsAny(bStart, bEnd, codeSpans)) {
      blockId = blockMatch[1];
      blockIdSpan = { start: bStart, end: bEnd };
      claimedSpans.push(blockIdSpan);
    }
  }

  // 2. Dataview inline fields: `[key:: value]` and `(key:: value)`.
  const dvRe = /([[(])[ \t]*([A-Za-z][A-Za-z0-9_-]*)[ \t]*::[ \t]*([^\])]+?)[ \t]*([\])])/g;
  let dvMatch: RegExpExecArray | null;
  while ((dvMatch = dvRe.exec(body)) !== null) {
    const open = dvMatch[1]!;
    const close = dvMatch[4]!;
    if ((open === '[' && close !== ']') || (open === '(' && close !== ')')) continue;
    const start = dvMatch.index;
    const end = start + dvMatch[0].length;
    if (overlapsAny(start, end, claimedSpans)) continue;

    const field = DATAVIEW_KEY_MAP[dvMatch[2]!.toLowerCase()];
    if (!field) continue;
    const value = validateMetaValue(field, dvMatch[3]!);
    if (value === null) continue;

    metaTokens.push({ field, value, format: 'dataview', start, end });
    claimedSpans.push({ start, end });
  }

  // 2b. Bare Dataview inline fields: `due:: 2026-12-05`, `priority:: high`, etc.
  // Matched outside inline code and bracketed/parenthesized spans so both
  // `[due:: 2026-12-05]` and `due:: 2026-12-05` parse consistently.
  const bareDateRe =
    /(?:^|[ \t])(due|scheduled|start|created|completion|completed|cancelled|canceled)[ \t]*::[ \t]*(\d{4}-\d{2}-\d{2})(?![\d-])/gi;
  let bareDateMatch: RegExpExecArray | null;
  while ((bareDateMatch = bareDateRe.exec(body)) !== null) {
    const leadingLen = bareDateMatch[0].startsWith(' ') || bareDateMatch[0].startsWith('\t') ? 1 : 0;
    const start = bareDateMatch.index + leadingLen;
    const end = bareDateMatch.index + bareDateMatch[0].length;
    if (overlapsAny(start, end, claimedSpans)) continue;
    const field = DATAVIEW_KEY_MAP[bareDateMatch[1]!.toLowerCase()];
    if (!field) continue;
    const value = validateMetaValue(field, bareDateMatch[2]!);
    if (value === null) continue;
    metaTokens.push({ field, value, format: 'dataview', start, end });
    claimedSpans.push({ start, end });
  }

  const barePriorityRe =
    /(?:^|[ \t])(priority)[ \t]*::[ \t]*(highest|high|medium|low|lowest)(?![A-Za-z0-9_-])/gi;
  let barePrioMatch: RegExpExecArray | null;
  while ((barePrioMatch = barePriorityRe.exec(body)) !== null) {
    const leadingLen = barePrioMatch[0].startsWith(' ') || barePrioMatch[0].startsWith('\t') ? 1 : 0;
    const start = barePrioMatch.index + leadingLen;
    const end = barePrioMatch.index + barePrioMatch[0].length;
    if (overlapsAny(start, end, claimedSpans)) continue;
    const value = validateMetaValue('priority', barePrioMatch[2]!);
    if (value === null) continue;
    metaTokens.push({ field: 'priority', value, format: 'dataview', start, end });
    claimedSpans.push({ start, end });
  }

  // 3. Emoji date fields (📅 ⏳ 🛫 ➕ ✅ ❌ + YYYY-MM-DD).
  for (const { emoji, field } of EMOJI_DATE_FIELDS) {
    const re = new RegExp(`${emoji}\uFE0F?[ \\t]*(\\d{4}-\\d{2}-\\d{2})(?![\\d-])`, 'gu');
    let em: RegExpExecArray | null;
    while ((em = re.exec(body)) !== null) {
      const start = em.index;
      const end = start + em[0].length;
      if (overlapsAny(start, end, claimedSpans)) continue;
      const value = validateMetaValue(field, em[1]!);
      if (value === null) continue;
      metaTokens.push({ field, value, format: 'emoji', start, end });
      claimedSpans.push({ start, end });
    }
  }

  // 4. Emoji priority markers (🔺 ⏫ 🔼 🔽 ⏬).
  for (const { emoji, value } of EMOJI_PRIORITY_FIELDS) {
    const re = new RegExp(`${emoji}\uFE0F?`, 'gu');
    let em: RegExpExecArray | null;
    while ((em = re.exec(body)) !== null) {
      const start = em.index;
      const end = start + em[0].length;
      if (overlapsAny(start, end, claimedSpans)) continue;
      metaTokens.push({ field: 'priority', value, format: 'emoji', start, end });
      claimedSpans.push({ start, end });
    }
  }

  // 5. Emoji recurrence (`🔁 <rule>` up to next metadata marker, tag, block id, or EOL).
  const repeatRe = new RegExp(`${REPEAT_EMOJI}\uFE0F?[ \\t]+`, 'gu');
  let repMatch: RegExpExecArray | null;
  while ((repMatch = repeatRe.exec(body)) !== null) {
    const start = repMatch.index;
    const valueStart = start + repMatch[0].length;
    if (overlapsAny(start, valueStart, claimedSpans)) continue;

    // Stop at the earliest claimed span after `valueStart` (another emoji, Dataview field, or block id)
    // or an inline `#tag` or another task emoji.
    let end = body.length;
    for (const span of claimedSpans) {
      if (span.start >= valueStart && span.start < end) {
        end = span.start;
      }
    }
    const tail = body.slice(valueStart, end);
    const stopMatch =
      /[ \t]+(?:#(?=[\p{L}\p{N}_-])|[\u{1F4C5}\u{23F3}\u{1F6EB}\u{2795}\u{2705}\u{274C}\u{1F53A}\u{23EB}\u{1F53C}\u{1F53D}\u{23EC}\u{1F501}])/u.exec(
        tail,
      );
    if (stopMatch) {
      end = valueStart + stopMatch.index;
    }
    const rawRule = body.slice(valueStart, end).trim();
    if (!rawRule) continue;
    const trimmedEnd = valueStart + body.slice(valueStart, end).trimEnd().length;
    metaTokens.push({ field: 'repeat', value: rawRule, format: 'emoji', start, end: trimmedEnd });
    claimedSpans.push({ start, end: trimmedEnd });
  }

  metaTokens.sort((a, b) => a.start - b.start);
  return { metaTokens, blockId, blockIdSpan };
}

function parseTaskLineInternal(rawLine: string, lineNumber: number): ParsedTaskLineInternal | null {
  const m = TASK_LINE_RE.exec(rawLine);
  if (!m) return null;

  const indent = m[1] ?? '';
  const bullet = m[2]!;
  const statusChar = m[3]!;
  const spaceAfterBracket = m[4] ?? '';
  const body = m[5] ?? '';

  const bracketIdx = rawLine.indexOf('[', indent.length + bullet.length);
  const bodyStart = bracketIdx + 3 + spaceAfterBracket.length;

  const { metaTokens, blockId, blockIdSpan } = scanTaskMetaTokens(body);

  const fields: Record<TaskMetaField, string | null> = {
    due: null,
    scheduled: null,
    start: null,
    created: null,
    completion: null,
    cancelled: null,
    priority: null,
    repeat: null,
  };
  for (const tok of metaTokens) {
    // Prefer Dataview value if both Dataview and emoji specify the same field.
    if (fields[tok.field] === null || tok.format === 'dataview') {
      fields[tok.field] = tok.value;
    }
  }

  // Build text with metadata tokens and block id removed.
  const removeSpans: CharSpan[] = metaTokens.map((t) => ({ start: t.start, end: t.end }));
  if (blockIdSpan) removeSpans.push(blockIdSpan);
  removeSpans.sort((a, b) => a.start - b.start);

  let textParts = '';
  let cursor = 0;
  for (const s of removeSpans) {
    if (s.start > cursor) {
      textParts += body.slice(cursor, s.start);
    }
    textParts += ' ';
    cursor = Math.max(cursor, s.end);
  }
  if (cursor < body.length) {
    textParts += body.slice(cursor);
  }
  const text = textParts.replace(/[ \t]{2,}/g, ' ').trim();

  // Extract inline #tags from non-code, non-metadata text.
  const tags: string[] = [];
  const seenTags = new Set<string>();
  const textWithoutCode = text.replace(/(`+)[^`\n]*?\1/g, ' ');
  const tagRe = /(?:^|[\s([{"'])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gu;
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(textWithoutCode)) !== null) {
    const norm = normalizeTaskTag(tm[1]!);
    if (norm && !seenTags.has(norm)) {
      seenTags.add(norm);
      tags.push(norm);
    }
  }

  return {
    line: lineNumber,
    statusChar,
    status: classifyTaskStatus(statusChar),
    text,
    rawLine,
    due: fields.due,
    scheduled: fields.scheduled,
    start: fields.start,
    created: fields.created,
    completion: fields.completion,
    cancelled: fields.cancelled,
    priority: fields.priority as TaskPriority | null,
    repeat: fields.repeat,
    tags,
    blockId,
    indent,
    bullet,
    statusBracketStart: bracketIdx,
    bodyStart,
    body,
    metaTokens,
    blockIdSpan,
  };
}

export function parseTaskLine(rawLine: string, lineNumber: number): ParsedNoteTask | null {
  const internal = parseTaskLineInternal(rawLine, lineNumber);
  if (!internal) return null;
  return {
    line: internal.line,
    statusChar: internal.statusChar,
    status: internal.status,
    text: internal.text,
    rawLine: internal.rawLine,
    due: internal.due,
    scheduled: internal.scheduled,
    start: internal.start,
    created: internal.created,
    completion: internal.completion,
    cancelled: internal.cancelled,
    priority: internal.priority,
    repeat: internal.repeat,
    tags: internal.tags,
    blockId: internal.blockId,
  };
}

/**
 * Extracts validated task metadata token spans from a full task line, returning
 * 0-based `[start, end)` offsets relative to `rawLine`. Returns `[]` for non-task lines.
 */
export function extractTaskLineMetaSpans(rawLine: string): TaskMetaSpan[] {
  const internal = parseTaskLineInternal(rawLine, 1);
  if (!internal) return [];
  return internal.metaTokens.map((t) => ({
    field: t.field,
    value: t.value,
    format: t.format,
    start: internal.bodyStart + t.start,
    end: internal.bodyStart + t.end,
  }));
}

/**
 * Extracts validated task metadata token spans from an inline task body string
 * (offsets relative to `body`). Skips inline code spans.
 */
export function extractTaskBodyMetaSpans(body: string): TaskMetaSpan[] {
  return scanTaskMetaTokens(body).metaTokens;
}

const TASK_META_PILL_LABELS: Readonly<
  Record<Exclude<TaskMetaField, 'priority' | 'repeat'>, { prefix: string; titlePrefix: string }>
> = {
  due: { prefix: 'due', titlePrefix: 'Due date' },
  scheduled: { prefix: 'sched', titlePrefix: 'Scheduled date' },
  start: { prefix: 'start', titlePrefix: 'Start date' },
  created: { prefix: 'created', titlePrefix: 'Created date' },
  completion: { prefix: 'done', titlePrefix: 'Completed date' },
  cancelled: { prefix: 'cancelled', titlePrefix: 'Cancelled date' },
};

/**
 * Shared display formatter for inline task metadata pills in Live Preview and
 * Read Mode so both render the same labels and tooltips.
 */
export function formatTaskMetaPill(
  field: TaskMetaField,
  value: string,
): { label: string; title: string; classModifier: string } {
  if (field === 'priority') {
    return {
      label: value,
      title: `Priority: ${value}`,
      classModifier: `priority-${value}`,
    };
  }
  if (field === 'repeat') {
    return {
      label: `${REPEAT_EMOJI} ${value}`,
      title: `Repeats: ${value}`,
      classModifier: 'repeat',
    };
  }
  const meta = TASK_META_PILL_LABELS[field];
  return {
    label: `${meta.prefix} ${value}`,
    title: `${meta.titlePrefix}: ${value}`,
    classModifier: field,
  };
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

function detectFrontmatterEndLineIndex(lines: readonly SourceLine[]): number {
  if (lines.length === 0) return -1;
  const first = (lines[0]!.text.startsWith('\uFEFF') ? lines[0]!.text.slice(1) : lines[0]!.text);
  if (!/^---[ \t]*$/.test(first)) return -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i]!.text)) {
      return i;
    }
  }
  return -1;
}

function computeSkippedLineMask(lines: readonly SourceLine[]): boolean[] {
  const skip = new Array<boolean>(lines.length).fill(false);
  const fmEnd = detectFrontmatterEndLineIndex(lines);
  let startIdx = 0;
  if (fmEnd >= 0) {
    for (let i = 0; i <= fmEnd; i++) skip[i] = true;
    startIdx = fmEnd + 1;
  }

  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!.text;
    // Strip optional blockquote prefixes and up to leading whitespace to match fenced blocks inside lists/callouts.
    const trimmed = line.replace(/^[ \t]*(?:>[ \t]*)*/, '');
    if (fenceChar === null) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        const marker = open[1]!;
        const rest = trimmed.slice(marker.length);
        // Backtick info strings cannot contain backticks per CommonMark.
        if (marker[0] === '`' && rest.includes('`')) {
          continue;
        }
        fenceChar = marker[0] as '`' | '~';
        fenceLen = marker.length;
        skip[i] = true;
      }
    } else {
      skip[i] = true;
      const closeRe = fenceChar === '`' ? /^`{3,}[ \t]*$/ : /^~{3,}[ \t]*$/;
      if (closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  return skip;
}

/**
 * Parses all Markdown tasks from a note, skipping YAML frontmatter and fenced
 * code blocks, supporting both Dataview inline fields and Tasks emoji syntax.
 */
export function parseTasksFromMarkdown(markdown: string): ParsedNoteTask[] {
  const lines = splitLinesPreservingEol(markdown);
  const skipped = computeSkippedLineMask(lines);
  const out: ParsedNoteTask[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (skipped[i]) continue;
    const parsed = parseTaskLine(lines[i]!.text, i + 1);
    if (parsed) out.push(parsed);
  }
  return out;
}

// ---- Single-Line Task Splicing (Dataview writes) ----------------------------

function formatDataviewField(field: TaskMetaField, value: string): string {
  return `[${field}:: ${value}]`;
}

/**
 * Splices metadata field updates onto a task's `body` string, writing new or
 * modified fields as Dataview inline fields (`[key:: value]`), preserving all
 * untouched text, untouched fields, and trailing `^block-id`.
 */
function spliceBodyMetadata(
  parsed: ParsedTaskLineInternal,
  updates: Partial<Record<TaskMetaField, string | null>>,
): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const toAppend: string[] = [];

  for (const [rawField, nextVal] of Object.entries(updates)) {
    if (nextVal === undefined) continue;
    const field = rawField as TaskMetaField;
    const existing = parsed.metaTokens.filter((t) => t.field === field);

    if (nextVal === null) {
      for (const tok of existing) {
        // Consume one adjacent leading space if present so deleting leaves no double space.
        const start = tok.start > 0 && parsed.body[tok.start - 1] === ' ' ? tok.start - 1 : tok.start;
        edits.push({ start, end: tok.end, text: '' });
      }
    } else if (existing.length > 0) {
      // Replace the first occurrence with Dataview format and remove any duplicates.
      const first = existing[0]!;
      edits.push({ start: first.start, end: first.end, text: formatDataviewField(field, nextVal) });
      for (let i = 1; i < existing.length; i++) {
        const dup = existing[i]!;
        const start = dup.start > 0 && parsed.body[dup.start - 1] === ' ' ? dup.start - 1 : dup.start;
        edits.push({ start, end: dup.end, text: '' });
      }
    } else {
      toAppend.push(formatDataviewField(field, nextVal));
    }
  }

  let body = parsed.body;
  if (edits.length > 0) {
    edits.sort((a, b) => b.start - a.start);
    for (const e of edits) {
      body = body.slice(0, e.start) + e.text + body.slice(e.end);
    }
  }

  if (toAppend.length > 0) {
    const blockMatch = /(?:^|[ \t]+)\^[A-Za-z0-9-]+[ \t]*$/.exec(body);
    const addition = toAppend.join(' ');
    if (blockMatch) {
      const before = body.slice(0, blockMatch.index).trimEnd();
      const blockTail = body.slice(blockMatch.index).trimStart();
      body = before ? `${before} ${addition} ${blockTail}` : `${addition} ${blockTail}`;
    } else {
      const trimmedEnd = body.trimEnd();
      body = trimmedEnd ? `${trimmedEnd} ${addition}` : addition;
    }
  }

  return body.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
}

function buildNextRecurrenceLine(
  parsed: ParsedTaskLineInternal,
  rule: ParsedRepeatRule,
  todayIso: string,
): string {
  const parts: string[] = [];
  if (parsed.text) parts.push(parsed.text);

  let nextDue: string | null = null;
  let nextScheduled: string | null = null;
  let nextStart: string | null = null;

  if (rule.whenDone) {
    if (parsed.due) {
      nextDue = addRepeatInterval(todayIso, rule.count, rule.unit);
    } else if (parsed.scheduled) {
      nextScheduled = addRepeatInterval(todayIso, rule.count, rule.unit);
    } else if (parsed.start) {
      nextStart = addRepeatInterval(todayIso, rule.count, rule.unit);
    } else {
      nextDue = addRepeatInterval(todayIso, rule.count, rule.unit);
    }
  } else {
    if (parsed.due) nextDue = addRepeatInterval(parsed.due, rule.count, rule.unit);
    if (parsed.scheduled) nextScheduled = addRepeatInterval(parsed.scheduled, rule.count, rule.unit);
    if (parsed.start) nextStart = addRepeatInterval(parsed.start, rule.count, rule.unit);
    if (!nextDue && !nextScheduled && !nextStart) {
      nextDue = addRepeatInterval(todayIso, rule.count, rule.unit);
    }
  }

  if (parsed.priority) parts.push(formatDataviewField('priority', parsed.priority));
  if (parsed.repeat) parts.push(formatDataviewField('repeat', parsed.repeat));
  if (nextStart) parts.push(formatDataviewField('start', nextStart));
  if (nextScheduled) parts.push(formatDataviewField('scheduled', nextScheduled));
  if (nextDue) parts.push(formatDataviewField('due', nextDue));

  const body = parts.join(' ');
  return `${parsed.indent}${parsed.bullet} [ ] ${body}`.trimEnd();
}

export interface SpliceToggleResult {
  content: string;
  /** 1-based line number of the toggled task in the resulting document. */
  toggledLine: number;
  toggledTask: ParsedNoteTask;
  recurrenceCreated: boolean;
  nextTask: ParsedNoteTask | null;
  warning: string | null;
}

/**
 * Splices a task toggle at 1-based `lineNumber`, changing ONLY that task line
 * (plus inserting the next recurring occurrence immediately above it when
 * completing a task with a parseable `repeat` rule). Always writes metadata
 * using Dataview inline fields (`[completion:: YYYY-MM-DD]`, etc.).
 */
export function spliceToggleTaskInMarkdown(
  markdown: string,
  lineNumber: number,
  todayIso: string,
  targetStatusChar?: string,
): SpliceToggleResult {
  if (!isValidIsoDate(todayIso)) {
    throw new Error(`Invalid today date: ${todayIso}`);
  }
  const lines = splitLinesPreservingEol(markdown);
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) {
    throw new Error(`Task line ${lineNumber} is out of range (file has ${lines.length} lines).`);
  }
  const skipped = computeSkippedLineMask(lines);
  if (skipped[lineNumber - 1]) {
    throw new Error(`Line ${lineNumber} is inside frontmatter or a fenced code block, not a task.`);
  }
  const targetLine = lines[lineNumber - 1]!;
  const parsed = parseTaskLineInternal(targetLine.text, lineNumber);
  if (!parsed) {
    throw new Error(`Line ${lineNumber} is not a Markdown task.`);
  }

  const nextStatusChar =
    targetStatusChar !== undefined
      ? targetStatusChar
      : parsed.status === 'done'
        ? ' '
        : 'x';
  if (nextStatusChar.length !== 1) {
    throw new Error('targetStatusChar must be a single character.');
  }
  const nextStatus = classifyTaskStatus(nextStatusChar);

  const metaUpdates: Partial<Record<TaskMetaField, string | null>> = {};
  if (nextStatus === 'done') {
    metaUpdates.completion = todayIso;
  } else if (nextStatus === 'cancelled') {
    metaUpdates.completion = null;
    metaUpdates.cancelled = todayIso;
  } else {
    metaUpdates.completion = null;
    metaUpdates.cancelled = null;
  }

  const newBody = spliceBodyMetadata(parsed, metaUpdates);
  const prefix = `${targetLine.text.slice(0, parsed.statusBracketStart + 1)}${nextStatusChar}]`;
  const updatedLineText = newBody ? `${prefix} ${newBody}` : prefix;

  let recurrenceCreated = false;
  let nextLineText: string | null = null;
  let warning: string | null = null;

  if (nextStatus === 'done' && parsed.status !== 'done' && parsed.repeat) {
    const rule = parseRepeatRule(parsed.repeat);
    if (rule) {
      nextLineText = buildNextRecurrenceLine(parsed, rule, todayIso);
      recurrenceCreated = true;
    } else {
      warning = `Could not parse repeat rule "${parsed.repeat}"; task completed without creating the next occurrence.`;
    }
  }

  const dominantEol =
    targetLine.eol || lines.find((l) => l.eol.length > 0)?.eol || '\n';

  const outLines = [...lines];
  if (recurrenceCreated && nextLineText !== null) {
    outLines.splice(
      lineNumber - 1,
      1,
      { text: nextLineText, eol: dominantEol },
      { text: updatedLineText, eol: targetLine.eol },
    );
  } else {
    outLines[lineNumber - 1] = { text: updatedLineText, eol: targetLine.eol };
  }

  const content = outLines.map((l) => l.text + l.eol).join('');
  const toggledLine = recurrenceCreated ? lineNumber + 1 : lineNumber;
  const toggledTask = parseTaskLine(updatedLineText, toggledLine)!;
  const nextTask = recurrenceCreated && nextLineText !== null ? parseTaskLine(nextLineText, lineNumber) : null;

  return {
    content,
    toggledLine,
    toggledTask,
    recurrenceCreated,
    nextTask,
    warning,
  };
}

export interface SpliceUpdateResult {
  content: string;
  line: number;
  task: ParsedNoteTask;
}

/**
 * Splices field/text/status updates onto exactly one task line in `markdown`,
 * writing all updated/added fields using Dataview inline fields and leaving
 * every other line in the file byte-for-byte untouched.
 */
export function spliceUpdateTaskInMarkdown(
  markdown: string,
  lineNumber: number,
  patch: UpdateNoteTaskPatch,
): SpliceUpdateResult {
  const lines = splitLinesPreservingEol(markdown);
  if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) {
    throw new Error(`Task line ${lineNumber} is out of range (file has ${lines.length} lines).`);
  }
  const skipped = computeSkippedLineMask(lines);
  if (skipped[lineNumber - 1]) {
    throw new Error(`Line ${lineNumber} is inside frontmatter or a fenced code block, not a task.`);
  }
  const targetLine = lines[lineNumber - 1]!;
  const parsed = parseTaskLineInternal(targetLine.text, lineNumber);
  if (!parsed) {
    throw new Error(`Line ${lineNumber} is not a Markdown task.`);
  }

  const nextStatusChar = patch.statusChar ?? parsed.statusChar;
  if (nextStatusChar.length !== 1) {
    throw new Error('statusChar must be a single character.');
  }

  const metaUpdates: Partial<Record<TaskMetaField, string | null>> = {
    ...(patch.due !== undefined ? { due: patch.due } : {}),
    ...(patch.scheduled !== undefined ? { scheduled: patch.scheduled } : {}),
    ...(patch.start !== undefined ? { start: patch.start } : {}),
    ...(patch.created !== undefined ? { created: patch.created } : {}),
    ...(patch.completion !== undefined ? { completion: patch.completion } : {}),
    ...(patch.cancelled !== undefined ? { cancelled: patch.cancelled } : {}),
    ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
    ...(patch.repeat !== undefined ? { repeat: patch.repeat } : {}),
  };

  let updatedBody: string;
  if (patch.text !== undefined) {
    const cleanNewText = patch.text.replace(/[\r\n]+/g, ' ').trim();
    const finalFields: Record<TaskMetaField, string | null> = {
      due: patch.due !== undefined ? patch.due : parsed.due,
      scheduled: patch.scheduled !== undefined ? patch.scheduled : parsed.scheduled,
      start: patch.start !== undefined ? patch.start : parsed.start,
      created: patch.created !== undefined ? patch.created : parsed.created,
      completion: patch.completion !== undefined ? patch.completion : parsed.completion,
      cancelled: patch.cancelled !== undefined ? patch.cancelled : parsed.cancelled,
      priority: patch.priority !== undefined ? patch.priority : parsed.priority,
      repeat: patch.repeat !== undefined ? patch.repeat : parsed.repeat,
    };
    const parts: string[] = [];
    if (cleanNewText) parts.push(cleanNewText);
    const fieldOrder: TaskMetaField[] = [
      'priority',
      'repeat',
      'created',
      'start',
      'scheduled',
      'due',
      'completion',
      'cancelled',
    ];
    for (const f of fieldOrder) {
      const val = finalFields[f];
      if (val) parts.push(formatDataviewField(f, val));
    }
    if (parsed.blockId) parts.push(`^${parsed.blockId}`);
    updatedBody = parts.join(' ');
  } else {
    updatedBody = spliceBodyMetadata(parsed, metaUpdates);
  }

  const prefix = `${targetLine.text.slice(0, parsed.statusBracketStart + 1)}${nextStatusChar}]`;
  const updatedLineText = updatedBody ? `${prefix} ${updatedBody}` : prefix;

  const outLines = [...lines];
  outLines[lineNumber - 1] = { text: updatedLineText, eol: targetLine.eol };
  const content = outLines.map((l) => l.text + l.eol).join('');
  const task = parseTaskLine(updatedLineText, lineNumber)!;

  return { content, line: lineNumber, task };
}

// ---- Tasks Query Language Parser & Evaluator --------------------------------

export type TaskQueryDateField = 'due' | 'scheduled' | 'start';
export type TaskQueryDateOp = 'before' | 'after' | 'on';
export type TaskQueryDateExpr =
  | { kind: 'date'; date: string }
  | { kind: 'today' }
  | { kind: 'tomorrow' }
  | { kind: 'yesterday' }
  | { kind: 'next_week' };

export type TaskQueryFilter =
  | { kind: 'status'; value: 'done' | 'not_done' }
  | { kind: 'date_cmp'; field: TaskQueryDateField; op: TaskQueryDateOp; expr: TaskQueryDateExpr }
  | { kind: 'has_date'; field: TaskQueryDateField; present: boolean }
  | { kind: 'path_includes'; value: string; negate: boolean }
  | { kind: 'tag_includes'; tag: string; negate: boolean }
  | { kind: 'priority_is'; priority: TaskPriority | 'none' };

export interface TaskQuerySort {
  field: 'due' | 'priority' | 'path';
  reverse: boolean;
}

export interface ParsedTaskQuery {
  filters: TaskQueryFilter[];
  sorts: TaskQuerySort[];
  limit: number | null;
  groupBy: TaskQueryGroupBy | null;
  unsupportedLines: TaskQueryUnsupportedLine[];
}

function unquoteQueryArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseQueryDateExpr(raw: string): { expr: TaskQueryDateExpr } | { error: string } {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (cleaned === 'today') return { expr: { kind: 'today' } };
  if (cleaned === 'tomorrow') return { expr: { kind: 'tomorrow' } };
  if (cleaned === 'yesterday') return { expr: { kind: 'yesterday' } };
  if (cleaned === 'next week') return { expr: { kind: 'next_week' } };
  if (ISO_DATE_RE.test(cleaned)) {
    if (!isValidIsoDate(cleaned)) {
      return { error: `Invalid calendar date "${raw.trim()}".` };
    }
    return { expr: { kind: 'date', date: cleaned } };
  }
  return {
    error: `Unsupported date expression "${raw.trim()}". Use YYYY-MM-DD, today, tomorrow, yesterday, or next week.`,
  };
}

/**
 * Resolves a parsed query date expression to an inclusive `[start, end]` ISO
 * date range relative to `todayIso`. `next week` resolves to next Monday–Sunday
 * (ISO week), matching Obsidian Tasks.
 */
export function resolveTaskQueryDateRange(
  expr: TaskQueryDateExpr,
  todayIso: string,
): { start: string; end: string } {
  switch (expr.kind) {
    case 'date':
      return { start: expr.date, end: expr.date };
    case 'today':
      return { start: todayIso, end: todayIso };
    case 'tomorrow': {
      const d = addDaysIso(todayIso, 1);
      return { start: d, end: d };
    }
    case 'yesterday': {
      const d = addDaysIso(todayIso, -1);
      return { start: d, end: d };
    }
    case 'next_week': {
      const { year, month, day } = parseIsoParts(todayIso);
      const utcDow = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0=Sun..6=Sat
      const isoDow = utcDow === 0 ? 7 : utcDow; // 1=Mon..7=Sun
      const daysUntilNextMonday = 8 - isoDow;
      const start = addDaysIso(todayIso, daysUntilNextMonday);
      const end = addDaysIso(start, 6);
      return { start, end };
    }
  }
}

/**
 * Parses a Tasks plugin query string (newline-separated clauses).
 * Every unrecognized or malformed line is reported in `unsupportedLines` rather
 * than silently ignored.
 */
export function parseTaskQuery(rawQuery: string): ParsedTaskQuery {
  const filters: TaskQueryFilter[] = [];
  const sorts: TaskQuerySort[] = [];
  let limit: number | null = null;
  let groupBy: TaskQueryGroupBy | null = null;
  const unsupportedLines: TaskQueryUnsupportedLine[] = [];

  const lines = rawQuery.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx]!.trim();
    if (!raw || raw.startsWith('#')) continue;
    const lower = raw.toLowerCase().replace(/\s+/g, ' ');

    if (lower === 'not done') {
      filters.push({ kind: 'status', value: 'not_done' });
      continue;
    }
    if (lower === 'done') {
      filters.push({ kind: 'status', value: 'done' });
      continue;
    }

    // `has due/scheduled/start date` / `no due/scheduled/start date`
    const hasNoDate = /^(has|no)\s+(due|scheduled|start)\s+date$/.exec(lower);
    if (hasNoDate) {
      filters.push({
        kind: 'has_date',
        field: hasNoDate[2] as TaskQueryDateField,
        present: hasNoDate[1] === 'has',
      });
      continue;
    }

    // `(due|scheduled|start|starts) (before|after|on) <date-expr>` or shorthand `(due|scheduled|start|starts) (today|tomorrow|yesterday|next week|YYYY-MM-DD)`
    const dateCmp = /^(due|scheduled|starts?)\s+(?:(before|after|on)\s+)?(.+)$/i.exec(raw);
    if (dateCmp) {
      const fieldRaw = dateCmp[1]!.toLowerCase();
      const field: TaskQueryDateField =
        fieldRaw === 'due' ? 'due' : fieldRaw === 'scheduled' ? 'scheduled' : 'start';
      const op = (dateCmp[2]?.toLowerCase() as TaskQueryDateOp | undefined) ?? 'on';
      const parsedDate = parseQueryDateExpr(dateCmp[3]!);
      if ('error' in parsedDate) {
        unsupportedLines.push({ line: lineNum, text: raw, reason: parsedDate.error });
      } else {
        filters.push({ kind: 'date_cmp', field, op, expr: parsedDate.expr });
      }
      continue;
    }

    // `path includes <substring>` / `path does not include <substring>`
    const pathMatch = /^path\s+(includes|does not include)\s+(.+)$/i.exec(raw);
    if (pathMatch) {
      const val = unquoteQueryArg(pathMatch[2]!);
      if (!val) {
        unsupportedLines.push({ line: lineNum, text: raw, reason: 'path filter requires a non-empty value.' });
      } else {
        filters.push({
          kind: 'path_includes',
          value: val,
          negate: pathMatch[1]!.toLowerCase() === 'does not include',
        });
      }
      continue;
    }

    // `tag includes <tag>` / `tags include <tag>` / negated forms
    const tagMatch = /^tags?\s+(includes?|does not include|do not include)\s+(.+)$/i.exec(raw);
    if (tagMatch) {
      const rawTag = unquoteQueryArg(tagMatch[2]!);
      const norm = normalizeTaskTag(rawTag);
      if (!norm) {
        unsupportedLines.push({ line: lineNum, text: raw, reason: `Invalid tag "${rawTag}".` });
      } else {
        const verb = tagMatch[1]!.toLowerCase();
        filters.push({
          kind: 'tag_includes',
          tag: norm,
          negate: verb === 'does not include' || verb === 'do not include',
        });
      }
      continue;
    }

    // `priority is <highest|high|medium|none|low|lowest>`
    const prioMatch = /^priority\s+is\s+(\S+)$/.exec(lower);
    if (prioMatch) {
      const level = prioMatch[1]!;
      if (level === 'none' || PRIORITY_VALUES.has(level)) {
        filters.push({ kind: 'priority_is', priority: level as TaskPriority | 'none' });
      } else {
        unsupportedLines.push({
          line: lineNum,
          text: raw,
          reason: `Unknown priority "${level}". Use highest, high, medium, none, low, or lowest.`,
        });
      }
      continue;
    }

    // `sort by (due|priority|path) [reverse]`
    const sortMatch = /^sort\s+by\s+(due|priority|path)(?:\s+(reverse))?$/.exec(lower);
    if (sortMatch) {
      sorts.push({
        field: sortMatch[1] as 'due' | 'priority' | 'path',
        reverse: Boolean(sortMatch[2]),
      });
      continue;
    }

    // `limit [to] <N> [tasks]`
    const limitMatch = /^limit(?:\s+to)?\s+(\d+)(?:\s+tasks?)?$/.exec(lower);
    if (limitMatch) {
      const n = Number(limitMatch[1]);
      if (!Number.isSafeInteger(n) || n < 1) {
        unsupportedLines.push({ line: lineNum, text: raw, reason: 'Limit must be a positive integer.' });
      } else {
        limit = n;
      }
      continue;
    }

    // `group by (path|due)`
    const groupMatch = /^group\s+by\s+(path|due)$/.exec(lower);
    if (groupMatch) {
      groupBy = groupMatch[1] as TaskQueryGroupBy;
      continue;
    }

    unsupportedLines.push({
      line: lineNum,
      text: raw,
      reason: 'Unsupported task query clause.',
    });
  }

  return { filters, sorts, limit, groupBy, unsupportedLines };
}

const PRIORITY_SORT_RANK: Readonly<Record<TaskPriority | 'none', number>> = {
  highest: 0,
  high: 1,
  medium: 2,
  none: 3,
  low: 4,
  lowest: 5,
};

function matchesTaskFilter(task: NoteTaskItem, filter: TaskQueryFilter, todayIso: string): boolean {
  switch (filter.kind) {
    case 'status':
      if (filter.value === 'done') return task.status === 'done';
      // `not done` includes open (`todo`), `in_progress`, and custom statuses, excluding `done` and `cancelled`.
      return task.status !== 'done' && task.status !== 'cancelled';

    case 'has_date': {
      const val = task[filter.field];
      return filter.present ? val !== null : val === null;
    }

    case 'date_cmp': {
      const val = task[filter.field];
      if (!val) return false;
      const range = resolveTaskQueryDateRange(filter.expr, todayIso);
      if (filter.op === 'before') return val < range.start;
      if (filter.op === 'after') return val > range.end;
      return val >= range.start && val <= range.end;
    }

    case 'path_includes': {
      const hit = task.path.toLowerCase().includes(filter.value.toLowerCase());
      return filter.negate ? !hit : hit;
    }

    case 'tag_includes': {
      const hit = task.tags.some((t) => taskTagMatches(t, filter.tag));
      return filter.negate ? !hit : hit;
    }

    case 'priority_is': {
      if (filter.priority === 'none') return task.priority === null;
      return task.priority === filter.priority;
    }
  }
}

function compareTasksBySort(a: NoteTaskItem, b: NoteTaskItem, sorts: readonly TaskQuerySort[]): number {
  for (const s of sorts) {
    let cmp = 0;
    if (s.field === 'due') {
      if (a.due === null && b.due === null) cmp = 0;
      else if (a.due === null) cmp = 1; // null due sorts last in ascending order
      else if (b.due === null) cmp = -1;
      else cmp = a.due < b.due ? -1 : a.due > b.due ? 1 : 0;
    } else if (s.field === 'priority') {
      const ra = PRIORITY_SORT_RANK[a.priority ?? 'none'];
      const rb = PRIORITY_SORT_RANK[b.priority ?? 'none'];
      cmp = ra - rb;
    } else {
      cmp = a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    }
    if (cmp !== 0) return s.reverse ? -cmp : cmp;
  }
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return a.line - b.line;
}

export interface EvaluatedTaskQuery {
  total: number;
  truncated: boolean;
  tasks: NoteTaskItem[];
  groups?: TaskQueryGroup[];
}

/**
 * Evaluates a `ParsedTaskQuery` against a list of indexed tasks.
 * Shared between server API/tools and client previews so results match identically.
 */
export function evaluateTaskQuery(
  allTasks: readonly NoteTaskItem[],
  parsed: ParsedTaskQuery,
  todayIso: string,
  opts?: { defaultLimit?: number; maxLimit?: number },
): EvaluatedTaskQuery {
  const filtered = allTasks.filter((task) =>
    parsed.filters.every((f) => matchesTaskFilter(task, f, todayIso)),
  );

  filtered.sort((a, b) => compareTasksBySort(a, b, parsed.sorts));

  const total = filtered.length;
  const maxLimit = opts?.maxLimit ?? 500;
  const effectiveLimit =
    parsed.limit !== null
      ? Math.min(parsed.limit, maxLimit)
      : opts?.defaultLimit !== undefined
        ? Math.min(opts.defaultLimit, maxLimit)
        : maxLimit;

  const truncated = total > effectiveLimit;
  const tasks = truncated ? filtered.slice(0, effectiveLimit) : filtered;

  if (!parsed.groupBy) {
    return { total, truncated, tasks };
  }

  const groupMap = new Map<string, TaskQueryGroup>();
  for (const task of tasks) {
    const key = parsed.groupBy === 'path' ? task.path : (task.due ?? 'no-due-date');
    const label = parsed.groupBy === 'path' ? task.path : (task.due ?? 'No due date');
    let group = groupMap.get(key);
    if (!group) {
      group = { key, label, tasks: [] };
      groupMap.set(key, group);
    }
    group.tasks.push(task);
  }

  const groups = [...groupMap.values()];
  if (parsed.groupBy === 'due') {
    groups.sort((a, b) => {
      if (a.key === 'no-due-date') return 1;
      if (b.key === 'no-due-date') return -1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  } else {
    groups.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  return { total, truncated, tasks, groups };
}
