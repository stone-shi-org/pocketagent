import { z } from 'zod';
import {
  CalendarTaskDragDateField,
  DayPlannerEventFormat,
  type VaultCalendarConfig,
} from './notes-config.js';
import {
  DEFAULT_DAILY_NOTE_FORMAT,
  formatMomentDate,
  sanitizeNoteFilenameSegment,
  validateCaptureFolderPath,
  weekOfYear,
  type LocalDateParts,
  type ResolvedDailyNotePath,
} from './notes-daily.js';
import { addDaysIso, isValidIsoDate, IsoDateString, NoteTaskItem } from './notes-tasks.js';
import { ObsidianDailyNotesConfig } from './notes.js';

/**
 * PA-207 (Notes v2 5): Calendar views (year, month, week, day) and Day Planner
 * timeline schemas, periodic note path resolvers (Calendar plugin v1.5.10),
 * Day Planner v0.35.1 time-block parser, and byte-preserving line splicers.
 *
 * All calendar data stays text in the vault; this module introduces no new
 * vault file format.
 */

export const CALENDAR_VIRTUAL_PATH = 'calendar' as const;

export const DEFAULT_WEEKLY_NOTE_FORMAT = 'gggg-[W]ww';
export const DEFAULT_MONTHLY_NOTE_FORMAT = 'YYYY-MM';
export const DEFAULT_YEARLY_NOTE_FORMAT = 'YYYY';

export const CALENDAR_WEEK_START_OPTIONS = [
  'locale',
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

export const CalendarWeekStart = z.enum(CALENDAR_WEEK_START_OPTIONS);
export type CalendarWeekStart = z.infer<typeof CalendarWeekStart>;

/**
 * Strictly read-only projection of Liam Cain's Calendar plugin v1.5.10
 * (`.obsidian/plugins/calendar/data.json`).
 */
export const ObsidianCalendarPluginConfig = z.object({
  present: z.boolean(),
  weekStart: CalendarWeekStart,
  showWeeklyNote: z.boolean(),
  weeklyNoteFormat: z.string(),
  weeklyNoteFolder: z.string(),
  weeklyNoteTemplate: z.string(),
  wordsPerDot: z.number().int().positive(),
  shouldConfirmBeforeCreate: z.boolean(),
  localeOverride: z.string(),
});
export type ObsidianCalendarPluginConfig = z.infer<typeof ObsidianCalendarPluginConfig>;

export const DEFAULT_OBSIDIAN_CALENDAR_PLUGIN_CONFIG: ObsidianCalendarPluginConfig = {
  present: false,
  weekStart: 'locale',
  showWeeklyNote: false,
  weeklyNoteFormat: DEFAULT_WEEKLY_NOTE_FORMAT,
  weeklyNoteFolder: '',
  weeklyNoteTemplate: '',
  wordsPerDot: 250,
  shouldConfirmBeforeCreate: true,
  localeOverride: 'system-default',
};

export const DayPlannerFirstDayOfWeek = z.enum(['monday', 'sunday', 'saturday', 'friday']);
export type DayPlannerFirstDayOfWeek = z.infer<typeof DayPlannerFirstDayOfWeek>;

/**
 * Strictly read-only projection of Ivan Lednev's Day Planner plugin v0.35.1
 * (`.obsidian/plugins/obsidian-day-planner/data.json`).
 */
export const ObsidianDayPlannerConfig = z.object({
  present: z.boolean(),
  plannerHeading: z.string(),
  plannerHeadingLevel: z.number().int().min(1).max(6),
  startHour: z.number().int().min(0).max(23),
  timestampFormat: z.string(),
  defaultDurationMinutes: z.number().int().min(5).max(720),
  minimalDurationMinutes: z.number().int().min(5).max(240),
  snapStepMinutes: z.number().int().min(1).max(60),
  extendDurationUntilNext: z.boolean(),
  eventFormatOnCreation: DayPlannerEventFormat,
  taskStatusOnCreation: z.string().length(1),
  showCompletedTasks: z.boolean(),
  firstDayOfWeek: DayPlannerFirstDayOfWeek,
});
export type ObsidianDayPlannerConfig = z.infer<typeof ObsidianDayPlannerConfig>;

export const DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG: ObsidianDayPlannerConfig = {
  present: false,
  plannerHeading: 'Day planner',
  plannerHeadingLevel: 1,
  startHour: 6,
  timestampFormat: 'HH:mm',
  defaultDurationMinutes: 30,
  minimalDurationMinutes: 10,
  snapStepMinutes: 10,
  extendDurationUntilNext: false,
  // Default new timeline blocks to plain calendar bullets (`- HH:mm - HH:mm ...`)
  // so meetings/events do not require checking off or pollute the Tasks view;
  // vaults with an explicit Obsidian Day Planner config or vault.json override
  // can still opt into `'task'`.
  eventFormatOnCreation: 'bullet',
  taskStatusOnCreation: ' ',
  showCompletedTasks: true,
  firstDayOfWeek: 'monday',
};

export const CalendarPeriodicNoteKind = z.enum(['daily', 'weekly', 'monthly', 'yearly']);
export type CalendarPeriodicNoteKind = z.infer<typeof CalendarPeriodicNoteKind>;

export const CalendarPeriodicNoteRule = z.object({
  enabled: z.boolean(),
  format: z.string(),
  folder: z.string(),
  template: z.string(),
});
export type CalendarPeriodicNoteRule = z.infer<typeof CalendarPeriodicNoteRule>;

export const DayPlannerBlock = z.object({
  /** Stable identifier (`<path>:<line>`). */
  id: z.string(),
  /** Vault-relative POSIX path to the daily note containing this block. */
  path: z.string(),
  /** Calendar day (`YYYY-MM-DD`) owning this block. */
  date: IsoDateString,
  /** 1-based line number in the daily note. */
  line: z.number().int().positive(),
  /** Minutes since midnight (`0..1439`). */
  startMinutes: z.number().int().min(0).max(1439),
  /** Minutes since midnight (`1..1440`). */
  endMinutes: z.number().int().min(1).max(1440),
  durationMinutes: z.number().int().positive(),
  hasExplicitEnd: z.boolean(),
  /** Exact matched time-range substring inside `rawLine`. */
  rawTimeRange: z.string(),
  /** 0-based inclusive start column of `rawTimeRange` inside `rawLine`. */
  timeStartCol: z.number().int().nonnegative(),
  /** 0-based exclusive end column of `rawTimeRange` inside `rawLine`. */
  timeEndCol: z.number().int().nonnegative(),
  /** True when the list item carries an Obsidian checkbox `[.]`. */
  isTask: z.boolean(),
  /** Checkbox status character (e.g. `' '`, `'x'`, `'-'`), or `null` for plain bullets. */
  statusChar: z.string().length(1).nullable(),
  completed: z.boolean(),
  /** Cleaned display title (bullet, checkbox, time range, and trailing block id removed). */
  title: z.string(),
  /** Exact line from disk (without line terminator). */
  rawLine: z.string(),
  /** Current SHA-256 of the daily note (`baseVersion` for drag/resize/toggle). */
  fileVersion: z.string(),
});
export type DayPlannerBlock = z.infer<typeof DayPlannerBlock>;

export const CalendarDaySummary = z.object({
  date: IsoDateString,
  dailyNotePath: z.string().nullable(),
  expectedDailyNotePath: z.string(),
  dailyNoteExists: z.boolean(),
  dailyNoteVersion: z.string().nullable(),
  taskCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
  completedTaskCount: z.number().int().nonnegative(),
  blockCount: z.number().int().nonnegative(),
});
export type CalendarDaySummary = z.infer<typeof CalendarDaySummary>;

export const CalendarPeriodicNotePresence = z.object({
  key: z.string(),
  date: IsoDateString,
  path: z.string(),
  exists: z.boolean(),
  weekNumber: z.number().int().positive().optional(),
  weekYear: z.number().int().optional(),
});
export type CalendarPeriodicNotePresence = z.infer<typeof CalendarPeriodicNotePresence>;

export const CalendarRangeResponse = z.object({
  vaultId: z.string(),
  from: IsoDateString,
  to: IsoDateString,
  today: IsoDateString,
  /** Effective week start day-of-week (`0` = Sunday .. `6` = Saturday). */
  weekStartDow: z.number().int().min(0).max(6),
  dailyNotes: ObsidianDailyNotesConfig,
  calendarPlugin: ObsidianCalendarPluginConfig,
  dayPlanner: ObsidianDayPlannerConfig,
  monthlyNote: CalendarPeriodicNoteRule,
  yearlyNote: CalendarPeriodicNoteRule,
  taskDragDateField: CalendarTaskDragDateField,
  /** Non-empty day summaries (days having a daily note, tasks, or Day Planner blocks). */
  days: z.array(CalendarDaySummary),
  weeklyNotes: z.array(CalendarPeriodicNotePresence),
  monthlyNotes: z.array(CalendarPeriodicNotePresence),
  yearlyNotes: z.array(CalendarPeriodicNotePresence),
  tasks: z.array(NoteTaskItem),
  blocks: z.array(DayPlannerBlock),
});
export type CalendarRangeResponse = z.infer<typeof CalendarRangeResponse>;

export const OpenPeriodicNoteRequest = z.object({
  kind: CalendarPeriodicNoteKind,
  date: IsoDateString,
  createIfMissing: z.boolean().default(true),
  timeZone: z.string().trim().min(1).max(120).optional(),
  timezoneOffsetMinutes: z.number().int().min(-840).max(840).optional(),
});
export type OpenPeriodicNoteRequest = z.infer<typeof OpenPeriodicNoteRequest>;

export const OpenPeriodicNoteResponse = z.object({
  ok: z.literal(true),
  kind: CalendarPeriodicNoteKind,
  date: IsoDateString,
  path: z.string(),
  exists: z.boolean(),
  created: z.boolean(),
  createdFromTemplate: z.boolean(),
  version: z.string().nullable(),
});
export type OpenPeriodicNoteResponse = z.infer<typeof OpenPeriodicNoteResponse>;

export const CreateDayPlannerBlockRequest = z.object({
  date: IsoDateString,
  startMinutes: z.number().int().min(0).max(1439),
  endMinutes: z.number().int().min(1).max(1440),
  title: z.string().trim().min(1).max(1000),
  /** Optional per-block creation format override (`'bullet'` = event, `'task'` = checkbox). */
  format: DayPlannerEventFormat.optional(),
  /**
   * Required SHA-256 of the daily note when it already exists (missing or stale
   * values return 409). May only be `null`/omitted when creating a missing daily note.
   */
  baseVersion: z.string().trim().min(8).max(128).nullable().optional(),
  timeZone: z.string().trim().min(1).max(120).optional(),
  timezoneOffsetMinutes: z.number().int().min(-840).max(840).optional(),
});
export type CreateDayPlannerBlockRequest = z.infer<typeof CreateDayPlannerBlockRequest>;

export const CreateDayPlannerBlockResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  createdNote: z.boolean(),
  createdFromTemplate: z.boolean(),
  version: z.string(),
  block: DayPlannerBlock,
});
export type CreateDayPlannerBlockResponse = z.infer<typeof CreateDayPlannerBlockResponse>;

export const UpdateDayPlannerBlockRequest = z.object({
  path: z.string().trim().min(1).max(1024),
  line: z.number().int().positive(),
  /** Required SHA-256 of the daily note; stale writes are rejected with 409. */
  baseVersion: z.string().trim().min(8).max(128),
  /** Optional calendar date (`YYYY-MM-DD`) owning this daily note (for non-ISO daily note formats). */
  date: IsoDateString.optional(),
  startMinutes: z.number().int().min(0).max(1439).optional(),
  endMinutes: z.number().int().min(1).max(1440).optional(),
  toggleCompleted: z.boolean().optional(),
  targetStatusChar: z.string().length(1).optional(),
});
export type UpdateDayPlannerBlockRequest = z.infer<typeof UpdateDayPlannerBlockRequest>;

export const UpdateDayPlannerBlockResponse = z.object({
  ok: z.literal(true),
  path: z.string(),
  version: z.string(),
  line: z.number().int().positive(),
  block: DayPlannerBlock,
});
export type UpdateDayPlannerBlockResponse = z.infer<typeof UpdateDayPlannerBlockResponse>;

// ---- Date & Week Helpers ----------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Converts a `YYYY-MM-DD` date string into pure calendar `LocalDateParts`
 * computed via UTC calendar math so host timezone / DST never shifts the day.
 * Optional clock time (`hour`, `minute`, `second`) can be supplied when
 * expanding `{{time}}` template variables.
 */
export function isoDateToLocalDateParts(
  isoDate: string,
  clock?: Pick<LocalDateParts, 'hour' | 'minute' | 'second' | 'offsetMinutes'>,
): LocalDateParts {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const hour = clock?.hour ?? 0;
  const minute = clock?.minute ?? 0;
  const second = clock?.second ?? 0;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek,
    epochMs: Date.UTC(year, month - 1, day, hour, minute, second),
    offsetMinutes: clock?.offsetMinutes ?? 0,
  };
}

export function daysInCalendarMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export function compareIsoDates(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function diffIsoDays(fromIso: string, toIso: string): number {
  const a = Date.UTC(
    Number(fromIso.slice(0, 4)),
    Number(fromIso.slice(5, 7)) - 1,
    Number(fromIso.slice(8, 10)),
  );
  const b = Date.UTC(
    Number(toIso.slice(0, 4)),
    Number(toIso.slice(5, 7)) - 1,
    Number(toIso.slice(8, 10)),
  );
  return Math.round((b - a) / 86_400_000);
}

const WEEKDAY_TO_DOW: Readonly<Record<string, number>> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

/**
 * Resolves Calendar plugin's `weekStart` option into a numeric day-of-week
 * (`0` = Sunday .. `6` = Saturday).
 *
 * Matches Liam Cain's Calendar v1.5.10 (`src/settings.ts` + `obsidian-calendar-ui`):
 * explicit weekday names map directly; `'locale'` respects `localeOverride`
 * when set or defaults to Sunday (`0`) for US/en locales and Monday (`1`) for
 * ISO/European locales.
 */
export function resolveCalendarWeekStartDow(
  weekStart: CalendarWeekStart,
  localeHint?: string,
): number {
  if (weekStart !== 'locale') {
    return WEEKDAY_TO_DOW[weekStart] ?? 0;
  }
  const normalized = (localeHint ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (normalized && normalized !== 'system-default') {
    // Use Intl.Locale weekInfo when available in the runtime (modern Node & browsers).
    try {
      const loc = new Intl.Locale(normalized) as Intl.Locale & {
        weekInfo?: { firstDay: number };
        getWeekInfo?: () => { firstDay: number };
      };
      const info = typeof loc.getWeekInfo === 'function' ? loc.getWeekInfo() : loc.weekInfo;
      if (info && typeof info.firstDay === 'number') {
        // Intl.Locale uses 1=Mon..7=Sun; convert to 0=Sun..6=Sat.
        return info.firstDay % 7;
      }
    } catch {
      // Fall through to region heuristic.
    }
    if (
      normalized === 'en' ||
      normalized.endsWith('-us') ||
      normalized.endsWith('-ca') ||
      normalized.endsWith('-jp') ||
      normalized.endsWith('-il') ||
      normalized.endsWith('-br')
    ) {
      return 0;
    }
    return 1;
  }
  // Moment.js default bundled `en` locale starts weeks on Sunday (dow = 0).
  return 0;
}

/**
 * Moment.js locale week spec `(dow, doy)` matching `obsidian-calendar-ui`:
 * Monday starts use ISO `doy = 4` (Jan 4 in week 1); Sunday and other starts
 * use `doy = 6` (Jan 1 in week 1).
 */
export function localeWeekSpecForDow(weekStartDow: number): { dow: number; doy: number } {
  const dow = ((Math.trunc(weekStartDow) % 7) + 7) % 7;
  return { dow, doy: dow === 1 ? 4 : 6 };
}

/**
 * Returns the `YYYY-MM-DD` start date of the calendar week containing `isoDate`
 * given `weekStartDow` (`0` = Sunday .. `6` = Saturday).
 */
export function startOfWeekIso(isoDate: string, weekStartDow: number): string {
  const parts = isoDateToLocalDateParts(isoDate);
  const dow = ((Math.trunc(weekStartDow) % 7) + 7) % 7;
  const delta = (parts.dayOfWeek - dow + 7) % 7;
  return addDaysIso(isoDate, -delta);
}

/**
 * Returns the week number, week year, and week start date for `isoDate` under
 * `weekStartDow` (matching Moment.js / Calendar v1.5.10).
 */
export function getCalendarWeekInfo(
  isoDate: string,
  weekStartDow: number,
): { weekYear: number; week: number; weekStartIso: string } {
  const parts = isoDateToLocalDateParts(isoDate);
  const spec = localeWeekSpecForDow(weekStartDow);
  const res = weekOfYear(parts.year, parts.month, parts.day, spec.dow, spec.doy);
  return {
    weekYear: res.weekYear,
    week: res.week,
    weekStartIso: startOfWeekIso(isoDate, spec.dow),
  };
}

/**
 * Builds the 6×7 (or 4..6×7) month grid of `YYYY-MM-DD` dates for `(year, month1To12)`
 * aligned to `weekStartDow`, returning an array of week rows (each with 7 ISO dates
 * and its week number / weekStartIso).
 */
export interface CalendarMonthGridWeek {
  weekYear: number;
  weekNumber: number;
  weekStartIso: string;
  /** Representative date inside this week used when formatting weekly note filenames. */
  referenceDate: string;
  days: Array<{
    date: string;
    inCurrentMonth: boolean;
    dayOfMonth: number;
  }>;
}

export function buildMonthCalendarGrid(
  year: number,
  month1To12: number,
  weekStartDow: number,
): CalendarMonthGridWeek[] {
  const firstOfMonth = formatIsoDateParts(year, month1To12, 1);
  const lastDay = daysInCalendarMonth(year, month1To12);
  const lastOfMonth = formatIsoDateParts(year, month1To12, lastDay);
  const gridStart = startOfWeekIso(firstOfMonth, weekStartDow);
  const lastWeekStart = startOfWeekIso(lastOfMonth, weekStartDow);
  const totalWeeks = Math.floor(diffIsoDays(gridStart, lastWeekStart) / 7) + 1;

  const weeks: CalendarMonthGridWeek[] = [];
  for (let w = 0; w < totalWeeks; w++) {
    const weekStart = addDaysIso(gridStart, w * 7);
    const days: CalendarMonthGridWeek['days'] = [];
    for (let d = 0; d < 7; d++) {
      const date = addDaysIso(weekStart, d);
      const m = Number(date.slice(5, 7));
      const dayOfMonth = Number(date.slice(8, 10));
      days.push({
        date,
        inCurrentMonth: m === month1To12,
        dayOfMonth,
      });
    }
    // Use the first day of the week to compute week number & weekly note format,
    // matching Obsidian Calendar plugin (`obsidian-calendar-ui` passes week[0]).
    const info = getCalendarWeekInfo(weekStart, weekStartDow);
    weeks.push({
      weekYear: info.weekYear,
      weekNumber: info.week,
      weekStartIso: weekStart,
      referenceDate: weekStart,
      days,
    });
  }
  return weeks;
}

// ---- Periodic Note Resolution (Daily / Weekly / Monthly / Yearly) -----------

export function resolveVaultPeriodicNoteRules(calendarConfig: VaultCalendarConfig | undefined): {
  monthlyNote: CalendarPeriodicNoteRule;
  yearlyNote: CalendarPeriodicNoteRule;
  taskDragDateField: CalendarTaskDragDateField;
  dayPlannerEventFormat: DayPlannerEventFormat | null;
} {
  const monthly = calendarConfig?.monthlyNote;
  const yearly = calendarConfig?.yearlyNote;
  const rawBlockFmt = calendarConfig?.dayPlannerEventFormat;
  return {
    monthlyNote: {
      enabled: monthly?.enabled === true,
      format: monthly?.format?.trim() || DEFAULT_MONTHLY_NOTE_FORMAT,
      folder: monthly?.folder?.trim() || '',
      template: monthly?.template?.trim() || '',
    },
    yearlyNote: {
      enabled: yearly?.enabled === true,
      format: yearly?.format?.trim() || DEFAULT_YEARLY_NOTE_FORMAT,
      folder: yearly?.folder?.trim() || '',
      template: yearly?.template?.trim() || '',
    },
    taskDragDateField: calendarConfig?.taskDragDateField === 'scheduled' ? 'scheduled' : 'due',
    dayPlannerEventFormat:
      rawBlockFmt === 'bullet' || rawBlockFmt === 'task' ? rawBlockFmt : null,
  };
}

export function defaultFormatForPeriodicKind(kind: CalendarPeriodicNoteKind): string {
  switch (kind) {
    case 'daily':
      return DEFAULT_DAILY_NOTE_FORMAT;
    case 'weekly':
      return DEFAULT_WEEKLY_NOTE_FORMAT;
    case 'monthly':
      return DEFAULT_MONTHLY_NOTE_FORMAT;
    case 'yearly':
      return DEFAULT_YEARLY_NOTE_FORMAT;
  }
}

export type PeriodicNoteDestinationResult =
  | { ok: true; resolved: ResolvedDailyNotePath }
  | { ok: false; error: string };

/**
 * Validates and resolves a periodic note path (`daily`, `weekly`, `monthly`,
 * or `yearly`) from its configured `{ folder, format }`, refusing hidden or
 * protected path segments (`.obsidian`, `.git`, `.pocketagent*`, `..`).
 */
export function resolvePeriodicNoteDestination(
  kind: CalendarPeriodicNoteKind,
  rule: { folder?: string | null; format?: string | null },
  parts: LocalDateParts,
  opts?: { weekStartDow?: number },
): PeriodicNoteDestinationResult {
  const label = `${kind} note`;
  const rawFolder = rule.folder ?? '';
  const folderCheck = validateCaptureFolderPath(rawFolder, { allowEmpty: true });
  if (!folderCheck.ok) {
    return {
      ok: false,
      error: `Cannot resolve ${label}: configured folder ("${rawFolder}") is invalid or protected.`,
    };
  }

  const defaultFmt = defaultFormatForPeriodicKind(kind);
  const rawFormat = rule.format?.trim() || defaultFmt;
  const localeWeek = opts?.weekStartDow !== undefined ? localeWeekSpecForDow(opts.weekStartDow) : undefined;
  const formattedRaw = formatMomentDate(rawFormat, parts, localeWeek ? { localeWeek } : undefined);
  const trimmedFmt = formattedRaw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmedFmt) {
    return {
      ok: false,
      error: `Cannot resolve ${label}: format ("${rawFormat}") resolves to an empty path.`,
    };
  }

  const rawParts = trimmedFmt.split('/').filter((p) => p !== '');
  if (rawParts.length === 0) {
    return {
      ok: false,
      error: `Cannot resolve ${label}: format ("${rawFormat}") resolves to an empty path.`,
    };
  }

  const safeFormattedSegments: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const seg = rawParts[i]!.trim();
    if (!seg || seg.startsWith('.')) {
      return {
        ok: false,
        error: `Cannot resolve ${label}: format ("${rawFormat}") resolves to a hidden or invalid segment ("${seg}").`,
      };
    }
    const isLast = i === rawParts.length - 1;
    const candidate = isLast && seg.toLowerCase().endsWith('.md') ? seg.slice(0, -3) : seg;
    const safe = sanitizeNoteFilenameSegment(candidate, 120);
    if (!safe) {
      return {
        ok: false,
        error: `Cannot resolve ${label}: format ("${rawFormat}") resolves to an invalid segment ("${seg}").`,
      };
    }
    safeFormattedSegments.push(safe);
  }

  const allSegments = [...folderCheck.segments, ...safeFormattedSegments];
  const lastIdx = allSegments.length - 1;
  const title = allSegments[lastIdx]!;
  allSegments[lastIdx] = `${title}.md`;
  const relPath = allSegments.join('/');
  const folder = allSegments.length > 1 ? allSegments.slice(0, -1).join('/') : '';

  return {
    ok: true,
    resolved: {
      relPath,
      title,
      folder,
      format: rawFormat,
    },
  };
}

// ---- Day Planner v0.35.1 Parser & Byte-Preserving Line Splicer --------------

/**
 * Matches Ivan Lednev's `obsidian-day-planner` v0.35.1 `src/regexp.ts`:
 * - List tokens: `-`, `*`, `+`, `1.`, `1)` with arbitrary leading indentation/blockquotes
 *   and one or more spaces (including `-   09:00 - 10:30 Meeting`).
 * - Optional checkbox `[.]` followed by whitespace.
 * - Time syntax:
 *   - 12h: `9:00am`, `09:00 AM`, `9.30pm`, `0930am` (minutes required, `:` or `.` or omitted before am/pm)
 *   - 24h: `09:00`, `9:00`, `14.30` (`:` or `.` required)
 * - Optional range separator: `\s?[-–]\s?` (upstream uses `\s?-\s?`; we also read en-dash `–`).
 */
const DP_LIST_ITEM_RE =
  /^([ \t]*(?:>[ \t]*)*)(\d+\.|\d+\)|\*|-|\+)([ \t]+)(?:(\[(.)\])([ \t]+))?(.*)$/;

const DP_HOURS_12 = '[0-1]?\\d';
const DP_HOURS_24 = '[0-2]?\\d';
const DP_MINUTES = '[0-5]\\d';
const DP_SEP = '[:.]';
const DP_AMPM = '\\s?[apAP][mM](?!\\w)';
const DP_TIME_12 = `(${DP_HOURS_12})(?:${DP_SEP}?(${DP_MINUTES}))(${DP_AMPM})`;
const DP_TIME_24 = `(${DP_HOURS_24})(?:${DP_SEP}(${DP_MINUTES}))`;
const DP_TIME = `(?:${DP_TIME_12}|${DP_TIME_24})`;
const DP_RANGE_SEP = '\\s?[-–]\\s?';
const DP_TIME_RANGE = `(?<start>${DP_TIME})(?:${DP_RANGE_SEP}(?<end>${DP_TIME}))?`;

// Lookbehind guard prevents matching version numbers (`v1.05`) or digits (`123:45`).
const DP_TIME_RANGE_RE = new RegExp(`(?<![\\w:.])${DP_TIME_RANGE}`, 'i');
const DP_SINGLE_TIME_RE = new RegExp(`^${DP_TIME}$`, 'i');
const DP_HEADING_RE = /^(#+)[ \t]+(.*)$/;
const DP_BLOCK_ID_RE = /\s\^[a-z0-9-]+$/i;
const DP_INLINE_PROP_RE = /\[[^\]]+::[^\]]+\]/g;

interface ParsedTimeToken {
  minutes: number;
}

export function parseDayPlannerTimeToken(raw: string): ParsedTimeToken | null {
  const m = DP_SINGLE_TIME_RE.exec(raw.trim());
  if (!m) return null;
  const [, h12, m12, ampm, h24, m24] = m;
  const hoursStr = h12 ?? h24;
  const minutesStr = m12 ?? m24;
  if (hoursStr === undefined || minutesStr === undefined) return null;
  let hours = Number.parseInt(hoursStr, 10);
  const mins = Number.parseInt(minutesStr, 10);
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || mins < 0 || mins > 59) return null;

  if (ampm) {
    if (hours < 1 || hours > 12) return null;
    const norm = ampm.trim().toLowerCase();
    if (norm === 'pm' && hours < 12) {
      hours += 12;
    } else if (norm === 'am' && hours === 12) {
      hours = 0;
    }
  } else {
    // Allow 24:00 as end-of-day, reject >= 24:01 or >= 25.
    if (hours < 0 || hours > 24 || (hours === 24 && mins > 0)) return null;
  }

  return { minutes: hours * 60 + mins };
}

interface MatchedDayPlannerTimeRange {
  startMinutes: number;
  endMinutes: number | null;
  hasExplicitEnd: boolean;
  rawTimeRange: string;
  /** Offset relative to the `text` portion passed in. */
  index: number;
  length: number;
}

/**
 * Finds the first Day Planner v0.35.1 time or time-range token in `text`.
 */
export function matchDayPlannerTimeRange(text: string): MatchedDayPlannerTimeRange | null {
  const m = DP_TIME_RANGE_RE.exec(text);
  if (!m || !m.groups || m.index === undefined) return null;
  const rawStart = m.groups.start;
  if (!rawStart) return null;
  const start = parseDayPlannerTimeToken(rawStart);
  if (!start || start.minutes >= 1440) return null;

  const rawEnd = m.groups.end;
  if (rawEnd) {
    const end = parseDayPlannerTimeToken(rawEnd);
    if (end) {
      // Day Planner treats an end time earlier than or equal to start as wrapping/invalid;
      // clamp to end of day (1440) when end <= start, or take exact end when end > start.
      const resolvedEnd = end.minutes > start.minutes ? Math.min(1440, end.minutes) : 1440;
      return {
        startMinutes: start.minutes,
        endMinutes: resolvedEnd,
        hasExplicitEnd: true,
        rawTimeRange: m[0],
        index: m.index,
        length: m[0].length,
      };
    }
  }

  return {
    startMinutes: start.minutes,
    endMinutes: null,
    hasExplicitEnd: false,
    rawTimeRange: rawStart,
    index: m.index,
    length: rawStart.length,
  };
}

interface HeadingSectionSpan {
  /** 0-based inclusive line index of the heading itself. */
  startLineIdx: number;
  /** 0-based exclusive end line index of the section. */
  endLineIdx: number;
  level: number;
}

function splitLinesPreservingEol(content: string): {
  lines: string[];
  eols: string[];
  defaultEol: '\r\n' | '\n';
} {
  const lines: string[] = [];
  const eols: string[] = [];
  const defaultEol: '\r\n' | '\n' = content.includes('\r\n') ? '\r\n' : '\n';
  let pos = 0;
  while (pos <= content.length) {
    const lf = content.indexOf('\n', pos);
    if (lf === -1) {
      lines.push(content.slice(pos));
      eols.push('');
      break;
    }
    if (lf > pos && content.charCodeAt(lf - 1) === 13) {
      lines.push(content.slice(pos, lf - 1));
      eols.push('\r\n');
    } else {
      lines.push(content.slice(pos, lf));
      eols.push('\n');
    }
    pos = lf + 1;
    if (pos === content.length) {
      // Preserve trailing newline without adding an extra phantom line entry.
      break;
    }
  }
  return { lines, eols, defaultEol };
}

function joinLinesPreservingEol(lines: readonly string[], eols: readonly string[]): string {
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    out += lines[i]!;
    out += eols[i] ?? '';
  }
  return out;
}

function findFrontmatterEndLineIdx(lines: readonly string[]): number {
  if (lines.length === 0) return -1;
  const first = lines[0]!.replace(/^\uFEFF/, '');
  if (first !== '---') return -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---' || lines[i] === '...') {
      return i;
    }
  }
  return -1;
}

/**
 * Locates the planner heading section using Day Planner v0.35.1's `findHeading`
 * semantics (`heading && line.includes(headingText)`), skipping YAML frontmatter
 * and fenced code blocks.
 */
export function findDayPlannerHeadingSection(
  lines: readonly string[],
  plannerHeading: string,
): HeadingSectionSpan | null {
  const needle = plannerHeading.trim();
  if (!needle) return null;

  const fmEnd = findFrontmatterEndLineIdx(lines);
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let found: HeadingSectionSpan | null = null;

  for (let i = Math.max(0, fmEnd + 1); i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      const closeRe =
        activeFence.char === '`'
          ? new RegExp(`^[ ]{0,3}\`{${activeFence.len},}[ \\t]*$`)
          : new RegExp(`^[ ]{0,3}~{${activeFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
      continue;
    }
    const openFence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (openFence) {
      const marker = openFence[1]!;
      activeFence = { char: marker[0] as '`' | '~', len: marker.length };
      continue;
    }

    const hm = DP_HEADING_RE.exec(line);
    if (!hm) continue;
    const level = hm[1]!.length;

    if (found) {
      if (level <= found.level) {
        found.endLineIdx = i;
        return found;
      }
    } else if (line.includes(needle)) {
      found = {
        startLineIdx: i,
        endLineIdx: lines.length,
        level,
      };
    }
  }

  return found;
}

function cleanBlockTitle(textWithoutListTokens: string, timeMatch: MatchedDayPlannerTimeRange): string {
  const withoutTime =
    textWithoutListTokens.slice(0, timeMatch.index) +
    textWithoutListTokens.slice(timeMatch.index + timeMatch.length);
  return withoutTime
    .replace(DP_BLOCK_ID_RE, '')
    .replace(DP_INLINE_PROP_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses Day Planner v0.35.1 time-block lines from a daily note's markdown.
 *
 * Matches upstream `DailyNoteExtensionService`:
 * - When `settings.plannerHeading` is non-empty, scopes parsing to list items
 *   under that heading (until the next heading of same or higher level).
 * - When `settings.plannerHeading` is empty, scans all list items in the note.
 * - Supports both plain bullets (`-   09:00 - 10:30 Meeting`, `- 14:00 Call`)
 *   and task checkboxes (`- [ ] 09:00 - 10:30 Meeting`, `- [x] 14:00 Call`).
 * - Applies `defaultDurationMinutes` or `extendDurationUntilNext` when a block
 *   has only a start time.
 */
export function parseDayPlannerBlocksFromMarkdown(
  markdown: string,
  opts: {
    date: string;
    path: string;
    fileVersion: string;
    settings?: Partial<ObsidianDayPlannerConfig>;
  },
): DayPlannerBlock[] {
  if (!isValidIsoDate(opts.date)) return [];
  const settings: ObsidianDayPlannerConfig = {
    ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
    ...(opts.settings ?? {}),
  };

  const { lines } = splitLinesPreservingEol(markdown);
  const fmEnd = findFrontmatterEndLineIdx(lines);

  let scanStart = Math.max(0, fmEnd + 1);
  let scanEnd = lines.length;
  if (settings.plannerHeading.trim().length > 0) {
    const section = findDayPlannerHeadingSection(lines, settings.plannerHeading);
    if (!section) return [];
    scanStart = section.startLineIdx + 1;
    scanEnd = section.endLineIdx;
  }

  let activeFence: { char: '`' | '~'; len: number } | null = null;
  const rawBlocks: Array<{
    line: number;
    startMinutes: number;
    endMinutes: number | null;
    hasExplicitEnd: boolean;
    rawTimeRange: string;
    timeStartCol: number;
    timeEndCol: number;
    isTask: boolean;
    statusChar: string | null;
    completed: boolean;
    title: string;
    rawLine: string;
  }> = [];

  for (let i = scanStart; i < scanEnd; i++) {
    const rawLine = lines[i]!;
    if (activeFence) {
      const closeRe =
        activeFence.char === '`'
          ? new RegExp(`^[ ]{0,3}\`{${activeFence.len},}[ \\t]*$`)
          : new RegExp(`^[ ]{0,3}~{${activeFence.len},}[ \\t]*$`);
      if (closeRe.test(rawLine)) {
        activeFence = null;
      }
      continue;
    }
    const openFence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (openFence) {
      const marker = openFence[1]!;
      activeFence = { char: marker[0] as '`' | '~', len: marker.length };
      continue;
    }

    const listMatch = DP_LIST_ITEM_RE.exec(rawLine);
    if (!listMatch) continue;
    const prefixIndent = listMatch[1] ?? '';
    const bulletSymbol = listMatch[2] ?? '';
    const afterBulletSpaces = listMatch[3] ?? '';
    const checkboxToken = listMatch[4] ?? '';
    const statusCharRaw = listMatch[5];
    const afterCheckboxSpaces = listMatch[6] ?? '';
    const textPart = listMatch[7] ?? '';

    const timeMatch = matchDayPlannerTimeRange(textPart);
    if (!timeMatch) continue;

    const textOffset =
      prefixIndent.length +
      bulletSymbol.length +
      afterBulletSpaces.length +
      checkboxToken.length +
      afterCheckboxSpaces.length;

    const isTask = statusCharRaw !== undefined;
    const statusChar = isTask ? statusCharRaw : null;
    const completed = statusChar !== null && statusChar.toLowerCase() === 'x';

    rawBlocks.push({
      line: i + 1,
      startMinutes: timeMatch.startMinutes,
      endMinutes: timeMatch.endMinutes,
      hasExplicitEnd: timeMatch.hasExplicitEnd,
      rawTimeRange: timeMatch.rawTimeRange,
      timeStartCol: textOffset + timeMatch.index,
      timeEndCol: textOffset + timeMatch.index + timeMatch.length,
      isTask,
      statusChar,
      completed,
      title: cleanBlockTitle(textPart, timeMatch) || 'Untitled',
      rawLine,
    });
  }

  // Resolve implicit durations (start-only lines like `- 14:00 Call`).
  const sortedStarts = rawBlocks.map((b) => b.startMinutes).sort((a, b) => a - b);

  return rawBlocks.map((b) => {
    let endMinutes: number;
    if (b.endMinutes !== null) {
      endMinutes = b.endMinutes;
    } else if (settings.extendDurationUntilNext) {
      const nextStart = sortedStarts.find((s) => s > b.startMinutes);
      if (nextStart !== undefined) {
        endMinutes = Math.min(1440, Math.max(b.startMinutes + settings.minimalDurationMinutes, nextStart));
      } else {
        endMinutes = Math.min(1440, b.startMinutes + settings.defaultDurationMinutes);
      }
    } else {
      endMinutes = Math.min(1440, b.startMinutes + settings.defaultDurationMinutes);
    }

    const durationMinutes = Math.max(1, endMinutes - b.startMinutes);
    return {
      id: `${opts.path}:${b.line}`,
      path: opts.path,
      date: opts.date,
      line: b.line,
      startMinutes: b.startMinutes,
      endMinutes,
      durationMinutes,
      hasExplicitEnd: b.hasExplicitEnd,
      rawTimeRange: b.rawTimeRange,
      timeStartCol: b.timeStartCol,
      timeEndCol: b.timeEndCol,
      isTask: b.isTask,
      statusChar: b.statusChar,
      completed: b.completed,
      title: b.title,
      rawLine: b.rawLine,
      fileVersion: opts.fileVersion,
    };
  });
}

/**
 * Formats minutes since midnight (`0..1440`) using a Moment timestamp format
 * string (default `'HH:mm'`).
 */
export function formatDayPlannerTime(totalMinutes: number, timestampFormat = 'HH:mm'): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMinutes)));
  const fmt = timestampFormat.trim() || 'HH:mm';
  if (clamped === 1440) {
    if (fmt === 'HH:mm' || fmt === 'H:mm') return '24:00';
    if (fmt === 'HH.mm' || fmt === 'H.mm') return '24.00';
    // For 12h formats, clamp to 23:59 so Moment doesn't wrap to 12:00 AM.
    return formatMomentDate(fmt, {
      year: 2026,
      month: 1,
      day: 1,
      hour: 23,
      minute: 59,
      second: 0,
      dayOfWeek: 4,
    });
  }
  const hour = Math.floor(clamped / 60);
  const minute = clamped % 60;
  return formatMomentDate(fmt, {
    year: 2026,
    month: 1,
    day: 1,
    hour,
    minute,
    second: 0,
    dayOfWeek: 4,
  });
}

export function formatDayPlannerTimeRange(
  startMinutes: number,
  endMinutes: number,
  timestampFormat = 'HH:mm',
): string {
  const startStr = formatDayPlannerTime(startMinutes, timestampFormat);
  const endStr = formatDayPlannerTime(endMinutes, timestampFormat);
  return `${startStr} - ${endStr}`;
}

/**
 * Minimal byte-preserving splice that replaces ONLY the time-range text on the
 * specified 1-based line in `markdown`. Every character before/after the time
 * substring and every other line (including LF/CRLF line endings) stays
 * byte-for-byte identical.
 */
export function spliceDayPlannerBlockTimeInMarkdown(
  markdown: string,
  opts: {
    line: number;
    startMinutes: number;
    endMinutes: number;
    timestampFormat?: string;
  },
): { content: string; changed: boolean; updatedLine: string } {
  if (opts.endMinutes <= opts.startMinutes) {
    throw new Error('Block end time must be after start time.');
  }
  const { lines, eols } = splitLinesPreservingEol(markdown);
  const idx = opts.line - 1;
  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Line ${opts.line} is out of range (note has ${lines.length} lines).`);
  }

  const originalLine = lines[idx]!;
  const listMatch = DP_LIST_ITEM_RE.exec(originalLine);
  if (!listMatch) {
    throw new Error(`Line ${opts.line} is not a Day Planner list item.`);
  }

  const prefixIndent = listMatch[1] ?? '';
  const bulletSymbol = listMatch[2] ?? '';
  const afterBulletSpaces = listMatch[3] ?? '';
  const checkboxToken = listMatch[4] ?? '';
  const afterCheckboxSpaces = listMatch[6] ?? '';
  const textPart = listMatch[7] ?? '';

  const timeMatch = matchDayPlannerTimeRange(textPart);
  if (!timeMatch) {
    throw new Error(`Line ${opts.line} does not contain a Day Planner time block.`);
  }

  const textOffset =
    prefixIndent.length +
    bulletSymbol.length +
    afterBulletSpaces.length +
    checkboxToken.length +
    afterCheckboxSpaces.length;
  const spanStart = textOffset + timeMatch.index;
  const spanEnd = spanStart + timeMatch.length;

  const replacement = formatDayPlannerTimeRange(
    opts.startMinutes,
    opts.endMinutes,
    opts.timestampFormat || 'HH:mm',
  );

  const updatedLine = originalLine.slice(0, spanStart) + replacement + originalLine.slice(spanEnd);
  if (updatedLine === originalLine) {
    return { content: markdown, changed: false, updatedLine };
  }

  lines[idx] = updatedLine;
  return {
    content: joinLinesPreservingEol(lines, eols),
    changed: true,
    updatedLine,
  };
}

/**
 * Minimal byte-preserving splice that checks off (or unchecks) a Day Planner
 * block in place. For checkbox items (`- [ ] ...`), only the single status
 * character inside `[...]` changes; for plain bullet blocks (`- 09:00 ...`),
 * inserts `[x] ` right after the bullet token's single space.
 */
export function spliceDayPlannerBlockToggleInMarkdown(
  markdown: string,
  opts: {
    line: number;
    targetStatusChar?: string;
  },
): { content: string; changed: boolean; updatedLine: string; statusChar: string } {
  const { lines, eols } = splitLinesPreservingEol(markdown);
  const idx = opts.line - 1;
  if (idx < 0 || idx >= lines.length) {
    throw new Error(`Line ${opts.line} is out of range (note has ${lines.length} lines).`);
  }

  const originalLine = lines[idx]!;
  const listMatch = DP_LIST_ITEM_RE.exec(originalLine);
  if (!listMatch) {
    throw new Error(`Line ${opts.line} is not a Day Planner list item.`);
  }

  const prefixIndent = listMatch[1] ?? '';
  const bulletSymbol = listMatch[2] ?? '';
  const afterBulletSpaces = listMatch[3] ?? '';
  const checkboxToken = listMatch[4];
  const existingStatus = listMatch[5];

  if (checkboxToken !== undefined && existingStatus !== undefined) {
    const nextChar =
      opts.targetStatusChar !== undefined
        ? opts.targetStatusChar
        : existingStatus.toLowerCase() === 'x'
          ? ' '
          : 'x';
    const charPos = prefixIndent.length + bulletSymbol.length + afterBulletSpaces.length + 1;
    const updatedLine = originalLine.slice(0, charPos) + nextChar + originalLine.slice(charPos + 1);
    if (updatedLine === originalLine) {
      return { content: markdown, changed: false, updatedLine, statusChar: nextChar };
    }
    lines[idx] = updatedLine;
    return {
      content: joinLinesPreservingEol(lines, eols),
      changed: true,
      updatedLine,
      statusChar: nextChar,
    };
  }

  // Plain bullet without checkbox (e.g. `-   09:00 - 10:30 Meeting`):
  // insert `[x] ` right after the bullet symbol and a single space.
  const nextChar = opts.targetStatusChar ?? 'x';
  const insertPos = prefixIndent.length + bulletSymbol.length + 1;
  const updatedLine =
    originalLine.slice(0, insertPos) + `[${nextChar}] ` + originalLine.slice(insertPos);
  lines[idx] = updatedLine;
  return {
    content: joinLinesPreservingEol(lines, eols),
    changed: true,
    updatedLine,
    statusChar: nextChar,
  };
}

/**
 * Formats a newly created Day Planner block line matching `obsidian-day-planner`
 * v0.35.1 settings (`eventFormatOnCreation`, `taskStatusOnCreation`, `timestampFormat`).
 */
export function formatNewDayPlannerBlockLine(opts: {
  startMinutes: number;
  endMinutes: number;
  title: string;
  settings?: Partial<ObsidianDayPlannerConfig>;
}): string {
  const settings: ObsidianDayPlannerConfig = {
    ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
    ...(opts.settings ?? {}),
  };
  const cleanTitle = opts.title.replace(/\r?\n/g, ' ').trim();
  const timeRange = formatDayPlannerTimeRange(
    opts.startMinutes,
    opts.endMinutes,
    settings.timestampFormat,
  );
  if (settings.eventFormatOnCreation === 'bullet') {
    return `- ${timeRange} ${cleanTitle}`;
  }
  const status = settings.taskStatusOnCreation.length === 1 ? settings.taskStatusOnCreation : ' ';
  return `- [${status}] ${timeRange} ${cleanTitle}`;
}

/**
 * Inserts a new Day Planner block line under `settings.plannerHeading` (creating
 * the heading if missing, matching Day Planner v0.35.1) while preserving all
 * existing bytes and line endings verbatim.
 */
export function spliceInsertDayPlannerBlockInMarkdown(
  markdown: string,
  opts: {
    startMinutes: number;
    endMinutes: number;
    title: string;
    settings?: Partial<ObsidianDayPlannerConfig>;
  },
): { content: string; insertedLine: number; lineText: string } {
  const settings: ObsidianDayPlannerConfig = {
    ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
    ...(opts.settings ?? {}),
  };
  const lineText = formatNewDayPlannerBlockLine(opts);
  const eol: '\r\n' | '\n' = markdown.includes('\r\n') ? '\r\n' : '\n';
  const headingText = settings.plannerHeading.trim();
  const headingLine = headingText
    ? `${'#'.repeat(Math.max(1, Math.min(6, settings.plannerHeadingLevel)))} ${headingText}`
    : '';

  if (markdown.length === 0) {
    if (headingLine) {
      return {
        content: `${headingLine}${eol}${eol}${lineText}${eol}`,
        insertedLine: 3,
        lineText,
      };
    }
    return {
      content: `${lineText}${eol}`,
      insertedLine: 1,
      lineText,
    };
  }

  const { lines, eols } = splitLinesPreservingEol(markdown);

  if (headingText) {
    const section = findDayPlannerHeadingSection(lines, headingText);
    if (section) {
      // Find last non-blank line inside the section so we insert right after
      // existing planner items without disturbing blank lines before the next heading.
      let lastContentIdx = section.startLineIdx;
      for (let i = section.endLineIdx - 1; i > section.startLineIdx; i--) {
        if (lines[i]!.trim().length > 0) {
          lastContentIdx = i;
          break;
        }
      }

      // Ensure the line we insert after ends with an EOL.
      if (eols[lastContentIdx] === '') {
        eols[lastContentIdx] = eol;
      }

      const insertIdx = lastContentIdx + 1;
      const insertedEol = insertIdx < lines.length || eols[lastContentIdx] !== '' ? eol : '';
      lines.splice(insertIdx, 0, lineText);
      eols.splice(insertIdx, 0, insertedEol);
      return {
        content: joinLinesPreservingEol(lines, eols),
        insertedLine: insertIdx + 1,
        lineText,
      };
    }

    // Heading missing: append heading + blank line + block at end of note.
    let prefix = markdown;
    let addedLines = 0;
    if (prefix.endsWith(`${eol}${eol}`)) {
      // Already has blank separator line.
    } else if (prefix.endsWith(eol)) {
      prefix += eol;
      addedLines += 1;
    } else {
      prefix += `${eol}${eol}`;
      addedLines += 1;
    }
    const existingLineCount = lines.length;
    const insertedLine = existingLineCount + addedLines + 3;
    const content = `${prefix}${headingLine}${eol}${eol}${lineText}${eol}`;
    // Recalculate exact 1-based line number of `lineText` so callers never drift.
    const finalLines = splitLinesPreservingEol(content).lines;
    return {
      content,
      insertedLine: finalLines.length >= insertedLine ? finalLines.length : insertedLine,
      lineText,
    };
  }

  // No plannerHeading configured: append at end of note.
  const lastIdx = lines.length - 1;
  if (eols[lastIdx] === '') {
    eols[lastIdx] = eol;
  }
  lines.push(lineText);
  eols.push(eol);
  return {
    content: joinLinesPreservingEol(lines, eols),
    insertedLine: lines.length,
    lineText,
  };
}
