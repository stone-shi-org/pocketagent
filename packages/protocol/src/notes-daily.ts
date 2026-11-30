import type { ObsidianDailyNotesConfig } from './notes.js';

/**
 * PA-195 (Notes 8): Pure, zero-dependency Obsidian Daily Notes & Quick Capture
 * helpers shared between `apps/server` (authoritative path/content generation)
 * and `apps/web` (live destination preview in the Quick Capture sheet).
 */

export interface LocalDateParts {
  year: number;
  /** 1..12 */
  month: number;
  /** 1..31 */
  day: number;
  /** 0..23 */
  hour: number;
  /** 0..59 */
  minute: number;
  /** 0..59 */
  second: number;
  /** 0 (Sunday)..6 (Saturday) */
  dayOfWeek: number;
}

export interface LocalDateOptions {
  /** Optional IANA timezone (e.g. `America/Los_Angeles`) from the client browser. */
  timeZone?: string | undefined;
  /** Optional fallback offset in minutes east of UTC (`-new Date().getTimezoneOffset()`). */
  timezoneOffsetMinutes?: number | undefined;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_MIN = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function ordinalDay(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

/**
 * Resolves calendar date and wall-clock time components for `now` in the
 * caller's timezone (IANA `timeZone`, falling back to `timezoneOffsetMinutes`,
 * then local runtime timezone). Uses `hourCycle: 'h23'` so midnight is always
 * `0` rather than `'24'`.
 */
export function resolveLocalDateParts(now: Date = new Date(), opts?: LocalDateOptions): LocalDateParts {
  const tz = opts?.timeZone?.trim();
  if (tz) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      });
      const parts = fmt.formatToParts(now);
      const getNum = (type: Intl.DateTimeFormatPartTypes): number | null => {
        const raw = parts.find((p) => p.type === type)?.value;
        if (raw === undefined) return null;
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const year = getNum('year');
      const month = getNum('month');
      const day = getNum('day');
      const hour = getNum('hour');
      const minute = getNum('minute');
      const second = getNum('second');
      if (
        year !== null &&
        month !== null &&
        day !== null &&
        hour !== null &&
        minute !== null &&
        second !== null
      ) {
        const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
        return {
          year,
          month,
          day,
          hour: hour % 24,
          minute,
          second,
          dayOfWeek,
        };
      }
    } catch {
      // Invalid or unsupported IANA timezone name — fall through to offset/local.
    }
  }

  if (
    opts?.timezoneOffsetMinutes !== undefined &&
    Number.isFinite(opts.timezoneOffsetMinutes) &&
    opts.timezoneOffsetMinutes >= -840 &&
    opts.timezoneOffsetMinutes <= 840
  ) {
    const shifted = new Date(now.getTime() + Math.trunc(opts.timezoneOffsetMinutes) * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      dayOfWeek: shifted.getUTCDay(),
    };
  }

  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
    hour: now.getHours(),
    minute: now.getMinutes(),
    second: now.getSeconds(),
    dayOfWeek: now.getDay(),
  };
}

function dayOfYear(year: number, month: number, day: number): number {
  const start = Date.UTC(year, 0, 1);
  const current = Date.UTC(year, month - 1, day);
  return Math.floor((current - start) / 86_400_000) + 1;
}

function isoWeekInfo(year: number, month: number, day: number): { weekYear: number; week: number } {
  const d = new Date(Date.UTC(year, month - 1, day));
  const isoDay = d.getUTCDay() || 7;
  // Move to nearest Thursday: ISO week year is the year containing that Thursday.
  d.setUTCDate(d.getUTCDate() + 4 - isoDay);
  const weekYear = d.getUTCFullYear();
  const yearStart = Date.UTC(weekYear, 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return { weekYear, week };
}

/**
 * Regex matching Moment.js escaped `[literals]` and formatting tokens used by
 * Obsidian's Daily Notes and Templates core plugins (longest tokens first).
 */
const MOMENT_TOKEN_RE =
  /\[([^\]]*)\]|YYYY|YY|GGGG|GG|MMMM|MMM|MM|M|DDDD|DDD|DD|Do|D|dddd|ddd|dd|d|E|WW|W|Q|HH|H|hh|h|mm|m|ss|s|A|a/g;

/**
 * Formats `parts` with a Moment.js format string (e.g. `YYYY-MM-DD`,
 * `YYYY/MM/YYYY-MM-DD`, `YYYY-[W]WW`, `HH:mm`).
 */
export function formatMomentDate(format: string, parts: LocalDateParts): string {
  const isoDay = parts.dayOfWeek === 0 ? 7 : parts.dayOfWeek;
  const hour12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  let cachedIsoWeek: { weekYear: number; week: number } | null = null;
  const getIsoWeek = (): { weekYear: number; week: number } => {
    if (!cachedIsoWeek) {
      cachedIsoWeek = isoWeekInfo(parts.year, parts.month, parts.day);
    }
    return cachedIsoWeek;
  };

  return format.replace(MOMENT_TOKEN_RE, (match, escaped: string | undefined) => {
    if (escaped !== undefined) return escaped;
    switch (match) {
      case 'YYYY':
        return pad4(parts.year);
      case 'YY':
        return pad2(parts.year % 100);
      case 'GGGG':
        return pad4(getIsoWeek().weekYear);
      case 'GG':
        return pad2(getIsoWeek().weekYear % 100);
      case 'Q':
        return String(Math.floor((parts.month - 1) / 3) + 1);
      case 'MMMM':
        return MONTH_NAMES[parts.month - 1] ?? '';
      case 'MMM':
        return MONTH_SHORT[parts.month - 1] ?? '';
      case 'MM':
        return pad2(parts.month);
      case 'M':
        return String(parts.month);
      case 'DDDD':
        return pad3(dayOfYear(parts.year, parts.month, parts.day));
      case 'DDD':
        return String(dayOfYear(parts.year, parts.month, parts.day));
      case 'DD':
        return pad2(parts.day);
      case 'Do':
        return ordinalDay(parts.day);
      case 'D':
        return String(parts.day);
      case 'dddd':
        return WEEKDAY_NAMES[parts.dayOfWeek] ?? '';
      case 'ddd':
        return WEEKDAY_SHORT[parts.dayOfWeek] ?? '';
      case 'dd':
        return WEEKDAY_MIN[parts.dayOfWeek] ?? '';
      case 'd':
        return String(parts.dayOfWeek);
      case 'E':
        return String(isoDay);
      case 'WW':
        return pad2(getIsoWeek().week);
      case 'W':
        return String(getIsoWeek().week);
      case 'HH':
        return pad2(parts.hour);
      case 'H':
        return String(parts.hour);
      case 'hh':
        return pad2(hour12);
      case 'h':
        return String(hour12);
      case 'mm':
        return pad2(parts.minute);
      case 'm':
        return String(parts.minute);
      case 'ss':
        return pad2(parts.second);
      case 's':
        return String(parts.second);
      case 'A':
        return parts.hour >= 12 ? 'PM' : 'AM';
      case 'a':
        return parts.hour >= 12 ? 'pm' : 'am';
      default:
        return match;
    }
  });
}

function isProtectedSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === '.' ||
    lower === '..' ||
    lower === '.obsidian' ||
    lower === '.git' ||
    lower === '.worktrees' ||
    lower.startsWith('.pocketagent')
  );
}

/**
 * Sanitizes a single note/folder path segment against OS-forbidden filename
 * characters and control bytes while preserving spaces and Unicode text.
 */
export function sanitizeNoteFilenameSegment(raw: string, maxChars = 100): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();
  if (!cleaned || isProtectedSegment(cleaned)) return '';
  return cleaned.slice(0, maxChars).replace(/\.+$/, '').trim();
}

function sanitizeRelativeSegments(raw: string): string[] | null {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return [];
  const out: string[] = [];
  for (const part of normalized.split('/')) {
    if (!part) continue;
    const trimmed = part.trim();
    if (isProtectedSegment(trimmed)) return null;
    const safe = sanitizeNoteFilenameSegment(trimmed, 120);
    if (!safe || isProtectedSegment(safe)) return null;
    out.push(safe);
  }
  return out;
}

export interface ResolvedDailyNotePath {
  /** Vault-relative POSIX path ending with `.md` (e.g. `Daily/2026-11-30.md`). */
  relPath: string;
  /** Basename without `.md` (Obsidian's `{{title}}`). */
  title: string;
  /** Folder portion of `relPath`, or `''` at vault root. */
  folder: string;
  /** Effective Moment format string used. */
  format: string;
}

export const DEFAULT_DAILY_NOTE_FORMAT = 'YYYY-MM-DD';

/**
 * Resolves today's Obsidian daily note path from `.obsidian/daily-notes.json`
 * (or Obsidian's built-in default `YYYY-MM-DD` at vault root when absent).
 *
 * Handles subfolders inside `format` (e.g. `YYYY/MM/YYYY-MM-DD`) and rejects
 * any traversal or protected metadata segment (`.obsidian`, `.git`, `.worktrees`),
 * falling back to `YYYY-MM-DD` if a malformed format would escape or empty out.
 */
export function resolveDailyNoteRelPath(
  dailyNotes: ObsidianDailyNotesConfig | null | undefined,
  parts: LocalDateParts,
): ResolvedDailyNotePath {
  const rawFormat = dailyNotes?.format?.trim() || DEFAULT_DAILY_NOTE_FORMAT;
  const folderSegments = sanitizeRelativeSegments(dailyNotes?.folder ?? '') ?? [];

  const formattedRaw = formatMomentDate(rawFormat, parts);
  let formattedSegments = sanitizeRelativeSegments(formattedRaw);
  let effectiveFormat = rawFormat;
  if (!formattedSegments || formattedSegments.length === 0) {
    effectiveFormat = DEFAULT_DAILY_NOTE_FORMAT;
    formattedSegments = [formatMomentDate(DEFAULT_DAILY_NOTE_FORMAT, parts)];
  }

  const allSegments = [...folderSegments, ...formattedSegments];
  const lastIdx = allSegments.length - 1;
  const lastSeg = allSegments[lastIdx]!;
  const hasMdExt = lastSeg.toLowerCase().endsWith('.md');
  const title = hasMdExt ? lastSeg.slice(0, -3) : lastSeg;
  const safeTitle = title || formatMomentDate(DEFAULT_DAILY_NOTE_FORMAT, parts);
  allSegments[lastIdx] = `${safeTitle}.md`;

  const relPath = allSegments.join('/');
  const folder = allSegments.length > 1 ? allSegments.slice(0, -1).join('/') : '';
  return {
    relPath,
    title: safeTitle,
    folder,
    format: effectiveFormat,
  };
}

/**
 * Expands Obsidian Core Daily Notes / Templates variables in a daily-note
 * template: `{{title}}`, `{{date}}`, `{{date:FORMAT}}`, `{{time}}`, and
 * `{{time:FORMAT}}`. Leaves all other text and LF/CRLF endings verbatim.
 */
export function expandObsidianTemplate(
  templateContent: string,
  opts: { title: string; format: string; parts: LocalDateParts },
): string {
  return templateContent.replace(/\{\{(title|date|time)(?::([^}]+))?\}\}/g, (full, kind: string, customFmt?: string) => {
    if (kind === 'title') {
      return customFmt === undefined ? opts.title : full;
    }
    if (kind === 'date') {
      const fmt = customFmt?.trim() || opts.format || DEFAULT_DAILY_NOTE_FORMAT;
      return formatMomentDate(fmt, opts.parts);
    }
    if (kind === 'time') {
      const fmt = customFmt?.trim() || 'HH:mm';
      return formatMomentDate(fmt, opts.parts);
    }
    return full;
  });
}

/**
 * Builds the markdown body for a newly created Inbox capture note (plain text
 * plus optional `![[...]]` attachment embed lines, ending with `\n`).
 */
export function buildInboxCaptureContent(opts: {
  text: string;
  embedLines?: readonly string[];
}): string {
  const normalizedText = opts.text.replace(/\r\n?/g, '\n').trim();
  const embeds = (opts.embedLines ?? []).map((line) => line.trim()).filter(Boolean);
  const parts: string[] = [];
  if (normalizedText) parts.push(normalizedText);
  if (embeds.length > 0) parts.push(embeds.join('\n'));
  return parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
}

/**
 * Appends a timestamped quick-capture entry (`## HH:mm`) to an existing note
 * without modifying any prior bytes and while preserving LF vs CRLF line endings.
 */
export function appendTimestampedCapture(
  existingContent: string,
  opts: {
    timestampLabel: string;
    text: string;
    embedLines?: readonly string[];
  },
): string {
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const normalizedText = opts.text.replace(/\r\n?/g, '\n').trim().replace(/\n/g, eol);
  const embeds = (opts.embedLines ?? []).map((line) => line.trim()).filter(Boolean);

  const sections: string[] = [`## ${opts.timestampLabel}`];
  if (normalizedText) sections.push(normalizedText);
  if (embeds.length > 0) sections.push(embeds.join(eol));
  const entry = `${sections.join(`${eol}${eol}`)}${eol}`;

  if (existingContent.trim().length === 0) {
    return entry;
  }

  if (existingContent.endsWith(`${eol}${eol}`)) {
    return `${existingContent}${entry}`;
  }
  if (existingContent.endsWith(eol)) {
    return `${existingContent}${eol}${entry}`;
  }
  return `${existingContent}${eol}${eol}${entry}`;
}

/**
 * Resolves a new Inbox note path inside `inboxDir` (from `doc_workspaces.inbox_dir`).
 * Uses a sanitized optional title when supplied, or `YYYY-MM-DD HH-mm-ss` otherwise.
 * `disambiguator` (e.g. `'2'`, `'3'`, or a short random hex) prevents collisions.
 */
export function buildInboxCaptureRelPath(
  inboxDir: string,
  opts: {
    title?: string | undefined;
    parts: LocalDateParts;
    disambiguator?: string | undefined;
  },
): string {
  const dirSegments = sanitizeRelativeSegments(inboxDir) ?? [];
  const safeDir = dirSegments.length > 0 ? dirSegments.join('/') : 'inbox';

  const rawTitle = opts.title?.trim() ?? '';
  const strippedMd = rawTitle.toLowerCase().endsWith('.md') ? rawTitle.slice(0, -3) : rawTitle;
  const safeTitle = strippedMd ? sanitizeNoteFilenameSegment(strippedMd, 80) : '';
  const baseStem = safeTitle || formatMomentDate('YYYY-MM-DD HH-mm-ss', opts.parts);
  const suffix = opts.disambiguator ? ` ${sanitizeNoteFilenameSegment(opts.disambiguator, 16)}` : '';
  return `${safeDir}/${baseStem}${suffix}.md`;
}
