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
  /** Optional Unix epoch milliseconds of the instant (populated by `resolveLocalDateParts`). */
  epochMs?: number;
  /** Optional UTC offset in minutes east of UTC (e.g. -480 for UTC-8). */
  offsetMinutes?: number;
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

function ordinal(n: number): string {
  const abs = Math.abs(Math.trunc(n));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (abs % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/**
 * Resolves calendar date and wall-clock time components for `now` in the
 * caller's timezone (IANA `timeZone`, falling back to `timezoneOffsetMinutes`,
 * then local runtime timezone). Uses `hourCycle: 'h23'` so midnight is always
 * `0` rather than `'24'`.
 */
export function resolveLocalDateParts(now: Date = new Date(), opts?: LocalDateOptions): LocalDateParts {
  const epochMs = now.getTime();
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
        const normalizedHour = hour % 24;
        const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
        const wallAsUtcMs = Date.UTC(year, month - 1, day, normalizedHour, minute, second);
        const offsetMinutes = Math.round((wallAsUtcMs - Math.floor(epochMs / 1000) * 1000) / 60_000);
        return {
          year,
          month,
          day,
          hour: normalizedHour,
          minute,
          second,
          dayOfWeek,
          epochMs,
          offsetMinutes,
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
    const offsetMinutes = Math.trunc(opts.timezoneOffsetMinutes);
    const shifted = new Date(epochMs + offsetMinutes * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      dayOfWeek: shifted.getUTCDay(),
      epochMs,
      offsetMinutes,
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
    epochMs,
    offsetMinutes: -now.getTimezoneOffset(),
  };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365;
}

function dayOfYear(year: number, month: number, day: number): number {
  const start = Date.UTC(year, 0, 1);
  const current = Date.UTC(year, month - 1, day);
  return Math.floor((current - start) / 86_400_000) + 1;
}

/**
 * Exact Moment.js `weekOfYear` algorithm (`src/lib/units/week-calendar-utils.js`),
 * parameterized by `(dow, doy)`:
 * - ISO week (`GGGG`/`WW`/`Wo`/`W`): `dow = 1` (Monday), `doy = 4` (Jan 4 in week 1)
 * - Moment `en` locale week (`gggg`/`ww`/`wo`/`w`): `dow = 0` (Sunday), `doy = 6` (Jan 1 in week 1)
 */
function firstWeekOffset(year: number, dow: number, doy: number): number {
  const fwd = 7 + dow - doy;
  const fwdlw = (7 + new Date(Date.UTC(year, 0, fwd)).getUTCDay() - dow) % 7;
  return -fwdlw + fwd - 1;
}

function weeksInYear(year: number, dow: number, doy: number): number {
  const weekOffset = firstWeekOffset(year, dow, doy);
  const weekOffsetNext = firstWeekOffset(year + 1, dow, doy);
  return (daysInYear(year) - weekOffset + weekOffsetNext) / 7;
}

export function weekOfYear(
  year: number,
  month: number,
  day: number,
  dow: number,
  doy: number,
): { weekYear: number; week: number } {
  const doyVal = dayOfYear(year, month, day);
  const weekOffset = firstWeekOffset(year, dow, doy);
  const week = Math.floor((doyVal - weekOffset - 1) / 7) + 1;
  if (week < 1) {
    const resYear = year - 1;
    return { weekYear: resYear, week: week + weeksInYear(resYear, dow, doy) };
  }
  const totalWeeks = weeksInYear(year, dow, doy);
  if (week > totalWeeks) {
    return { weekYear: year + 1, week: week - totalWeeks };
  }
  return { weekYear: year, week };
}

/** Moment.js `en` localized format shortcuts used by Obsidian Daily Notes / Templates. */
const MOMENT_LOCALIZED_FORMATS: Record<string, string> = {
  LLLL: 'dddd, MMMM D, YYYY h:mm A',
  LLL: 'MMMM D, YYYY h:mm A',
  LL: 'MMMM D, YYYY',
  LTS: 'h:mm:ss A',
  LT: 'h:mm A',
  L: 'MM/DD/YYYY',
  llll: 'ddd, MMM D, YYYY h:mm A',
  lll: 'MMM D, YYYY h:mm A',
  ll: 'MMM D, YYYY',
  l: 'M/D/YYYY',
};

/**
 * Regex matching Moment.js escaped `[literals]` and formatting tokens used by
 * Obsidian's Daily Notes and Templates core plugins (longest tokens first).
 */
const MOMENT_TOKEN_RE =
  /\[([^\]]*)\]|LLLL|LLL|LL|LTS|LT|L|llll|lll|ll|l|YYYYYY|YYYY|YY|Y|GGGG|GG|gggg|gg|NNNNN|NNNN|NNN|NN|N|Qo|Q|MMMM|MMM|MM|Mo|M|DDDD|DDDo|DDD|DD|Do|D|dddd|ddd|dd|do|d|WW|Wo|W|ww|wo|w|HH|H|hh|h|kk|k|mm|m|ss|s|SSS|SS|S|ZZ|Z|E|e|A|a|X|x/g;

export interface FormatMomentDateOptions {
  /** Override locale week calculation (`gggg`/`ww`/`wo`/`w`), e.g. from Calendar plugin `weekStart`. */
  localeWeek?: { dow: number; doy: number } | undefined;
}

/**
 * Formats `parts` with a Moment.js format string (e.g. `YYYY-MM-DD`,
 * `YYYY/MM/YYYY-MM-DD`, `YYYY-[W]WW`, `gggg-[W]ww`, `LL`, `HH:mm`).
 */
export function formatMomentDate(
  format: string,
  parts: LocalDateParts,
  opts?: FormatMomentDateOptions,
): string {
  const isoDay = parts.dayOfWeek === 0 ? 7 : parts.dayOfWeek;
  const hour12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  const hour24k = parts.hour === 0 ? 24 : parts.hour;
  const epochMs =
    parts.epochMs ?? Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const subMs = ((Math.trunc(epochMs) % 1000) + 1000) % 1000;
  const offsetMinutes = Math.trunc(parts.offsetMinutes ?? 0);
  const localeDow = opts?.localeWeek?.dow ?? 0;
  const localeDoy = opts?.localeWeek?.doy ?? 6;

  let cachedIsoWeek: { weekYear: number; week: number } | null = null;
  const getIsoWeek = (): { weekYear: number; week: number } => {
    if (!cachedIsoWeek) {
      cachedIsoWeek = weekOfYear(parts.year, parts.month, parts.day, 1, 4);
    }
    return cachedIsoWeek;
  };

  let cachedLocaleWeek: { weekYear: number; week: number } | null = null;
  const getLocaleWeek = (): { weekYear: number; week: number } => {
    if (!cachedLocaleWeek) {
      cachedLocaleWeek = weekOfYear(parts.year, parts.month, parts.day, localeDow, localeDoy);
    }
    return cachedLocaleWeek;
  };

  const formatOffset = (withColon: boolean): string => {
    const sign = offsetMinutes < 0 ? '-' : '+';
    const abs = Math.abs(offsetMinutes);
    const oh = pad2(Math.floor(abs / 60));
    const om = pad2(abs % 60);
    return withColon ? `${sign}${oh}:${om}` : `${sign}${oh}${om}`;
  };

  return format.replace(MOMENT_TOKEN_RE, (match, escaped: string | undefined) => {
    if (escaped !== undefined) return escaped;
    const localized = MOMENT_LOCALIZED_FORMATS[match];
    if (localized !== undefined) {
      return formatMomentDate(localized, parts, opts);
    }
    switch (match) {
      case 'YYYYYY': {
        const sign = parts.year < 0 ? '-' : '+';
        return `${sign}${String(Math.abs(parts.year)).padStart(6, '0')}`;
      }
      case 'YYYY':
        return pad4(parts.year);
      case 'YY':
        return pad2(parts.year % 100);
      case 'Y':
        return String(parts.year);
      case 'GGGG':
        return pad4(getIsoWeek().weekYear);
      case 'GG':
        return pad2(getIsoWeek().weekYear % 100);
      case 'gggg':
        return pad4(getLocaleWeek().weekYear);
      case 'gg':
        return pad2(getLocaleWeek().weekYear % 100);
      case 'NNNN':
        return parts.year >= 1 ? 'Anno Domini' : 'Before Christ';
      case 'NNNNN':
      case 'NNN':
      case 'NN':
      case 'N':
        return parts.year >= 1 ? 'AD' : 'BC';
      case 'Qo':
        return ordinal(Math.floor((parts.month - 1) / 3) + 1);
      case 'Q':
        return String(Math.floor((parts.month - 1) / 3) + 1);
      case 'MMMM':
        return MONTH_NAMES[parts.month - 1] ?? '';
      case 'MMM':
        return MONTH_SHORT[parts.month - 1] ?? '';
      case 'MM':
        return pad2(parts.month);
      case 'Mo':
        return ordinal(parts.month);
      case 'M':
        return String(parts.month);
      case 'DDDD':
        return pad3(dayOfYear(parts.year, parts.month, parts.day));
      case 'DDDo':
        return ordinal(dayOfYear(parts.year, parts.month, parts.day));
      case 'DDD':
        return String(dayOfYear(parts.year, parts.month, parts.day));
      case 'DD':
        return pad2(parts.day);
      case 'Do':
        return ordinal(parts.day);
      case 'D':
        return String(parts.day);
      case 'dddd':
        return WEEKDAY_NAMES[parts.dayOfWeek] ?? '';
      case 'ddd':
        return WEEKDAY_SHORT[parts.dayOfWeek] ?? '';
      case 'dd':
        return WEEKDAY_MIN[parts.dayOfWeek] ?? '';
      case 'do':
        return ordinal(parts.dayOfWeek);
      case 'd':
      case 'e':
        return String(parts.dayOfWeek);
      case 'E':
        return String(isoDay);
      case 'WW':
        return pad2(getIsoWeek().week);
      case 'Wo':
        return ordinal(getIsoWeek().week);
      case 'W':
        return String(getIsoWeek().week);
      case 'ww':
        return pad2(getLocaleWeek().week);
      case 'wo':
        return ordinal(getLocaleWeek().week);
      case 'w':
        return String(getLocaleWeek().week);
      case 'HH':
        return pad2(parts.hour);
      case 'H':
        return String(parts.hour);
      case 'hh':
        return pad2(hour12);
      case 'h':
        return String(hour12);
      case 'kk':
        return pad2(hour24k);
      case 'k':
        return String(hour24k);
      case 'mm':
        return pad2(parts.minute);
      case 'm':
        return String(parts.minute);
      case 'ss':
        return pad2(parts.second);
      case 's':
        return String(parts.second);
      case 'SSS':
        return pad3(subMs);
      case 'SS':
        return pad2(Math.floor(subMs / 10));
      case 'S':
        return String(Math.floor(subMs / 100));
      case 'A':
        return parts.hour >= 12 ? 'PM' : 'AM';
      case 'a':
        return parts.hour >= 12 ? 'pm' : 'am';
      case 'X':
        return String(Math.floor(epochMs / 1000));
      case 'x':
        return String(Math.trunc(epochMs));
      case 'Z':
        return formatOffset(true);
      case 'ZZ':
        return formatOffset(false);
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
 * Windows NTFS / Win32 reserved device names (case-insensitive, even when
 * followed by `.md` or another extension) that break git checkout on Windows.
 */
const WINDOWS_RESERVED_STEM_RE = /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * Characters that carry no valid filename/folder identity on their own:
 * control bytes, OS-forbidden filename characters (`/ \ : * ? " < > |`),
 * dots, and whitespace. A segment made exclusively of these (e.g. `***`,
 * `???`, control bytes) must sanitize to empty rather than turning into
 * placeholder hyphens or silently redirecting a capture folder.
 */
const STRIPPABLE_SEGMENT_CHARS_RE = /[\u0000-\u001F\u007F-\u009F/\\:*?"<>|.\s]/g;

/**
 * Returns the first hidden/protected/traversal segment in a configured vault
 * folder path (e.g. `.daily`, `.inbox`, `.obsidian`, `.git`, `..`), or `null`
 * if every segment is permitted. Bare `""`, `"/"`, and `"."` denote vault root.
 */
export function findDisallowedFolderSegment(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.') return null;
  for (const part of normalized.split('/')) {
    if (!part) continue;
    const trimmed = part.trim();
    if (trimmed.startsWith('.') || isProtectedSegment(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Sanitizes a single note/folder path segment against OS-forbidden filename
 * characters, control bytes, and Windows reserved device names while preserving
 * spaces and Unicode text.
 */
export function sanitizeNoteFilenameSegment(raw: string, maxChars = 100): string {
  const nfc = raw.normalize('NFC');
  if (!nfc.replace(STRIPPABLE_SEGMENT_CHARS_RE, '')) return '';
  const cleaned = nfc
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();
  if (!cleaned || isProtectedSegment(cleaned)) return '';
  let out = cleaned.slice(0, maxChars).replace(/\.+$/, '').trim();
  if (!out || isProtectedSegment(out)) return '';
  const firstDot = out.indexOf('.');
  const stem = (firstDot >= 0 ? out.slice(0, firstDot) : out).trim();
  if (WINDOWS_RESERVED_STEM_RE.test(stem)) {
    const suffix = firstDot >= 0 ? out.slice(firstDot) : '';
    const safeStem = `${stem}_`;
    out = `${safeStem}${suffix}`.slice(0, maxChars).replace(/\.+$/, '').trim();
  }
  return out;
}

export type CaptureFolderValidationResult =
  | { ok: true; segments: string[]; folder: string }
  | { ok: false; reason: 'disallowed_segment' | 'empty_segment' | 'empty_folder'; segment: string };

/**
 * Validates a configured capture folder path (`inboxDir` or daily-note `folder`).
 * Refuses hidden/protected segments (`.daily`, `.inbox`, `.obsidian`, `.git`, `..`)
 * AND segments that sanitize to nothing (e.g. `***`, `???`, control bytes) so
 * captures never silently redirect to vault root or `inbox/`.
 */
export function validateCaptureFolderPath(
  raw: string,
  opts: { allowEmpty?: boolean } = {},
): CaptureFolderValidationResult {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/' || trimmed === '.' || trimmed === './') {
    if (opts.allowEmpty) {
      return { ok: true, segments: [], folder: '' };
    }
    return { ok: false, reason: 'empty_folder', segment: trimmed || raw };
  }

  const inner = trimmed.replace(/^\/+|\/+$/g, '');
  if (!inner) {
    if (opts.allowEmpty) {
      return { ok: true, segments: [], folder: '' };
    }
    return { ok: false, reason: 'empty_folder', segment: trimmed };
  }

  const segments: string[] = [];
  for (const part of inner.split('/')) {
    if (part === '') continue;
    const seg = part.trim();
    if (!seg) {
      return { ok: false, reason: 'empty_segment', segment: part };
    }
    if (seg.startsWith('.') || isProtectedSegment(seg)) {
      return { ok: false, reason: 'disallowed_segment', segment: seg };
    }
    const safe = sanitizeNoteFilenameSegment(seg, 120);
    if (!safe || isProtectedSegment(safe)) {
      return { ok: false, reason: 'empty_segment', segment: seg };
    }
    segments.push(safe);
  }

  if (segments.length === 0) {
    if (opts.allowEmpty) {
      return { ok: true, segments: [], folder: '' };
    }
    return { ok: false, reason: 'empty_folder', segment: trimmed };
  }
  return { ok: true, segments, folder: segments.join('/') };
}

export type CaptureInboxValidationResult =
  | { ok: true; folder: string }
  | { ok: false; error: string };

/**
 * Validates an inbox capture folder (`doc_workspaces.inbox_dir`) so both server
 * capture/PATCH validation and the web quick-capture preview produce the exact
 * same refusal message instead of silently redirecting to `inbox/`.
 */
export function validateInboxCaptureFolder(inboxDir: string): CaptureInboxValidationResult {
  const res = validateCaptureFolderPath(inboxDir, { allowEmpty: false });
  if (res.ok) {
    return { ok: true, folder: res.folder };
  }
  if (res.reason === 'disallowed_segment') {
    return {
      ok: false,
      error: `Cannot capture to inbox: configured inbox folder ("${inboxDir}") contains a hidden or protected segment ("${res.segment}").`,
    };
  }
  return {
    ok: false,
    error: `Cannot capture to inbox: configured inbox folder ("${inboxDir}") does not contain a valid folder name.`,
  };
}

export type CaptureDailyValidationResult =
  | { ok: true; resolved: ResolvedDailyNotePath }
  | { ok: false; error: string };

/**
 * Validates BOTH `.obsidian/daily-notes.json`'s `folder` AND its expanded
 * `format` path (refusing hidden/protected segments like `folder: ".daily"` or
 * `format: "[.journal]/YYYY-MM-DD"` as well as segments that sanitize to
 * nothing like `folder: "***"` or `format: "[***]/YYYY-MM-DD"`). Shared by
 * server capture and the web quick-capture preview so both always agree.
 */
export function validateDailyNoteDestination(
  dailyNotes: ObsidianDailyNotesConfig | null | undefined,
  parts: LocalDateParts,
  rawFolderOverride?: string | null,
): CaptureDailyValidationResult {
  const rawFolder =
    rawFolderOverride !== undefined
      ? (rawFolderOverride ?? '')
      : (dailyNotes?.invalidFolder ?? dailyNotes?.folder ?? '');

  const folderCheck = validateCaptureFolderPath(rawFolder, { allowEmpty: true });
  if (!folderCheck.ok) {
    if (folderCheck.reason === 'disallowed_segment') {
      return {
        ok: false,
        error: `Cannot capture to daily note: .obsidian/daily-notes.json configures a hidden or protected folder ("${rawFolder}").`,
      };
    }
    return {
      ok: false,
      error: `Cannot capture to daily note: .obsidian/daily-notes.json configures an invalid folder ("${rawFolder}").`,
    };
  }

  const rawFormat = dailyNotes?.format?.trim() || DEFAULT_DAILY_NOTE_FORMAT;
  const formattedRaw = formatMomentDate(rawFormat, parts);
  const trimmedFmt = formattedRaw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmedFmt) {
    return {
      ok: false,
      error: `Cannot capture to daily note: .obsidian/daily-notes.json format ("${rawFormat}") resolves to an empty path.`,
    };
  }

  const rawParts = trimmedFmt.split('/').filter((part) => part !== '');
  if (rawParts.length === 0) {
    return {
      ok: false,
      error: `Cannot capture to daily note: .obsidian/daily-notes.json format ("${rawFormat}") resolves to an empty path.`,
    };
  }

  for (let i = 0; i < rawParts.length; i++) {
    const seg = rawParts[i]!.trim();
    if (!seg) {
      return {
        ok: false,
        error: `Cannot capture to daily note: .obsidian/daily-notes.json format ("${rawFormat}") resolves to an invalid path segment.`,
      };
    }
    if (seg.startsWith('.') || isProtectedSegment(seg)) {
      return {
        ok: false,
        error: `Cannot capture to daily note: .obsidian/daily-notes.json format ("${rawFormat}") resolves to a hidden or protected path segment ("${seg}").`,
      };
    }
    const isLast = i === rawParts.length - 1;
    const candidate = isLast && seg.toLowerCase().endsWith('.md') ? seg.slice(0, -3) : seg;
    const safe = sanitizeNoteFilenameSegment(candidate, 120);
    if (!safe || isProtectedSegment(safe)) {
      return {
        ok: false,
        error: `Cannot capture to daily note: .obsidian/daily-notes.json format ("${rawFormat}") resolves to an invalid path segment ("${seg}").`,
      };
    }
  }

  return {
    ok: true,
    resolved: resolveDailyNoteRelPath(
      {
        folder: folderCheck.folder,
        format: rawFormat,
        template: dailyNotes?.template ?? '',
      },
      parts,
    ),
  };
}

function sanitizeRelativeSegments(raw: string): string[] | null {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized) return [];
  const out: string[] = [];
  for (const part of normalized.split('/')) {
    if (!part) continue;
    const trimmed = part.trim();
    // Reject hidden dot-folders (`.daily`, `.obsidian`, `.git`, `.`, `..`) rather
    // than stripping the leading dot into a different folder name.
    if (trimmed.startsWith('.') || isProtectedSegment(trimmed)) return null;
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

export interface TimestampedCaptureBlock {
  timestampLabel: string;
  text: string;
  embedLines?: readonly string[];
}

/**
 * Appends a timestamped quick-capture entry (`## HH:mm`) to an existing note
 * without modifying any prior bytes and while preserving LF vs CRLF line endings.
 */
export function appendTimestampedCapture(
  existingContent: string,
  opts: TimestampedCaptureBlock,
): string {
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  const normalizedText = opts.text.replace(/\r\n?/g, '\n').trim().replace(/\n/g, eol);
  const embeds = (opts.embedLines ?? []).map((line) => line.trim()).filter(Boolean);

  const sections: string[] = [`## ${opts.timestampLabel}`];
  if (normalizedText) sections.push(normalizedText);
  if (embeds.length > 0) sections.push(embeds.join(eol));
  const entry = `${sections.join(`${eol}${eol}`)}${eol}`;

  if (existingContent.length === 0) {
    return entry;
  }

  // Preserve a lone UTF-8 BOM without inserting stray blank lines before the
  // heading, while never stripping U+FEFF or pre-existing blank lines.
  if (existingContent === '\uFEFF') {
    return `\uFEFF${entry}`;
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
 * Resolves the sanitized vault-relative POSIX folder path for `inbox` captures
 * (from `doc_workspaces.inbox_dir`). Shared by `buildInboxCaptureRelPath` and
 * attachment landing so notes and relative attachments (`./assets`, `.`) always
 * agree on the exact same sanitized folder path.
 */
export function resolveInboxCaptureFolder(inboxDir: string): string {
  const dirSegments = sanitizeRelativeSegments(inboxDir) ?? [];
  return dirSegments.length > 0 ? dirSegments.join('/') : 'inbox';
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
  const safeDir = resolveInboxCaptureFolder(inboxDir);

  const rawTitle = opts.title?.trim() ?? '';
  const strippedMd = rawTitle.toLowerCase().endsWith('.md') ? rawTitle.slice(0, -3) : rawTitle;
  const safeTitle = strippedMd ? sanitizeNoteFilenameSegment(strippedMd, 80) : '';
  const baseStem = safeTitle || formatMomentDate('YYYY-MM-DD HH-mm-ss', opts.parts);
  const suffix = opts.disambiguator ? ` ${sanitizeNoteFilenameSegment(opts.disambiguator, 16)}` : '';
  return `${safeDir}/${baseStem}${suffix}.md`;
}
