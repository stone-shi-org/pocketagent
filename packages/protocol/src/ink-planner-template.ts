import { z } from 'zod';

/**
 * PA-300 (Epic PA-295, Ink Notebooks 5): Pure deterministic generator for:
 * 1. Generated planner templates (year / month / week / day views) with vector
 *    draw ops, computed navigation links (year <-> month <-> week <-> day,
 *    prev/next, month tab strip), and native PA-297 layout regions (`day-cell`,
 *    `week-row`, `month-block`, `time-slot`, `section` with rects + labelRects).
 * 2. Blank / paper notebook templates (`blank`, `lined`, `grid`, `dotted`) in
 *    A4, Letter, iPad, or custom point dimensions.
 *
 * Shared by both browser (Canvas 2D / PDF export / links) and server
 * (`get_planner_layout`, `place_stickers`, `add_notebook_text_box`,
 * `render_ink_page`, handwriting recognition context) so visual geometry and
 * AI placement coordinates are identical by construction.
 */

export const INK_PLANNER_TEMPLATES = ['pro-daily', 'classic'] as const;
export type InkPlannerTemplateStyle = (typeof INK_PLANNER_TEMPLATES)[number];
export const InkPlannerTemplateStyle = z.enum(INK_PLANNER_TEMPLATES);

export const INK_PLANNER_WEEK_STARTS = ['sunday', 'monday'] as const;
export type InkPlannerWeekStart = (typeof INK_PLANNER_WEEK_STARTS)[number];
export const InkPlannerWeekStart = z.enum(INK_PLANNER_WEEK_STARTS);

/** Default iPad landscape paper size in PDF points (matches reporter's ProDigitalPlanner2026). */
export const INK_PLANNER_DEFAULT_SIZE_PT: readonly [number, number] = [2048, 1536];

export const INK_PAPER_TEMPLATES = ['blank', 'lined', 'grid', 'dotted'] as const;
export type InkPaperTemplate = (typeof INK_PAPER_TEMPLATES)[number];
export const InkPaperTemplate = z.enum(INK_PAPER_TEMPLATES);

export const INK_PAPER_SIZE_PRESETS = ['a4', 'letter', 'ipad', 'custom'] as const;
export type InkPaperSizePreset = (typeof INK_PAPER_SIZE_PRESETS)[number];
export const InkPaperSizePreset = z.enum(INK_PAPER_SIZE_PRESETS);

export const INK_PAPER_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type InkPaperOrientation = (typeof INK_PAPER_ORIENTATIONS)[number];
export const InkPaperOrientation = z.enum(INK_PAPER_ORIENTATIONS);

export const INK_PAPER_PRESET_PORTRAIT_PT: Readonly<
  Record<Exclude<InkPaperSizePreset, 'custom'>, readonly [number, number]>
> = {
  a4: [595.28, 841.89],
  letter: [612, 792],
  ipad: [1536, 2048],
};

export function resolvePaperSizePt(opts: {
  preset: InkPaperSizePreset;
  orientation?: InkPaperOrientation;
  customSize?: readonly [number, number];
}): [number, number] {
  if (opts.preset === 'custom' && opts.customSize) {
    const w = Math.max(100, Math.min(20_000, Math.round(opts.customSize[0] * 100) / 100));
    const h = Math.max(100, Math.min(20_000, Math.round(opts.customSize[1] * 100) / 100));
    return [w, h];
  }
  const base =
    opts.preset === 'custom'
      ? INK_PAPER_PRESET_PORTRAIT_PT.a4
      : INK_PAPER_PRESET_PORTRAIT_PT[opts.preset];
  if (opts.orientation === 'landscape') {
    return [base[1], base[0]];
  }
  return [base[0], base[1]];
}

// ---------------------------------------------------------------------------
// Date key validation & open-ended calendar math (pure UTC)

const YEAR_KEY_RE = /^(\d{4})$/;
const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const WEEK_KEY_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;
const DAY_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const PLANNER_MIN_YEAR = 1970;
export const PLANNER_MAX_YEAR = 2100;

const MONTH_NAMES_FULL = [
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

const MONTH_NAMES_SHORT = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
] as const;

const WEEKDAY_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_LETTER = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

export function plannerDaysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

export function plannerFormatYmd(year: number, month1: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month1)}-${pad2(day)}`;
}

export function plannerAddDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export function plannerDayOfWeek(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay(); // 0=Sun..6=Sat
}

function weekStartOffset(dow: number, weekStart: InkPlannerWeekStart): number {
  const startDow = weekStart === 'monday' ? 1 : 0;
  return (dow - startDow + 7) % 7;
}

/**
 * Start date (`YYYY-MM-DD`) of planner week `week` (1-based) in `year`.
 * Week 1 is the Sunday- or Monday-starting week containing Jan 1 of `year`.
 */
export function plannerWeekStartDate(
  year: number,
  week: number,
  weekStart: InkPlannerWeekStart = 'sunday',
): string {
  const jan1 = new Date(Date.UTC(year, 0, 1));
  const offset = weekStartOffset(jan1.getUTCDay(), weekStart);
  const week1Start = new Date(Date.UTC(year, 0, 1 - offset));
  week1Start.setUTCDate(week1Start.getUTCDate() + (week - 1) * 7);
  return week1Start.toISOString().slice(0, 10);
}

/** Number of unique planner weeks belonging to `year` (52 or 53), partitioning all calendar days with zero gaps. */
export function plannerWeeksInYear(
  year: number,
  weekStart: InkPlannerWeekStart = 'sunday',
): number {
  const w53 = plannerWeekStartDate(year, 53, weekStart);
  const nextW1 = plannerWeekStartDate(year + 1, 1, weekStart);
  return w53 < nextW1 ? 53 : 52;
}

/** Maps any `YYYY-MM-DD` date to its unique `YYYY-Www` planner week key. */
export function plannerWeekKeyForDate(
  ymd: string,
  weekStart: InkPlannerWeekStart = 'sunday',
): string {
  const year = Number(ymd.slice(0, 4));
  const nextYearW1 = plannerWeekStartDate(year + 1, 1, weekStart);
  if (ymd >= nextYearW1) {
    return `${year + 1}-W01`;
  }
  const thisYearW1 = plannerWeekStartDate(year, 1, weekStart);
  if (ymd < thisYearW1) {
    const prevWeeks = plannerWeeksInYear(year - 1, weekStart);
    return `${year - 1}-W${pad2(prevWeeks)}`;
  }
  const diffDays = Math.round(
    (Date.parse(`${ymd}T00:00:00Z`) - Date.parse(`${thisYearW1}T00:00:00Z`)) / 86_400_000,
  );
  const wk = Math.floor(diffDays / 7) + 1;
  return `${year}-W${pad2(wk)}`;
}

export interface ParsedPlannerDateKey {
  key: string;
  kind: 'year' | 'month' | 'week' | 'day';
  year: number;
  month?: number;
  week?: number;
  day?: number;
  date: string;
  startDate: string;
  endDate: string;
  label: string;
}

export function parsePlannerDateKey(
  raw: string,
  weekStart: InkPlannerWeekStart = 'sunday',
): ParsedPlannerDateKey | null {
  const key = raw.trim();
  if (!key) return null;

  const ym = YEAR_KEY_RE.exec(key);
  if (ym?.[1]) {
    const year = Number(ym[1]);
    if (year < PLANNER_MIN_YEAR || year > PLANNER_MAX_YEAR) return null;
    return {
      key,
      kind: 'year',
      year,
      date: key,
      startDate: `${key}-01-01`,
      endDate: `${key}-12-31`,
      label: `${year} Calendar`,
    };
  }

  const mm = MONTH_KEY_RE.exec(key);
  if (mm?.[1] && mm[2]) {
    const year = Number(mm[1]);
    const month = Number(mm[2]);
    if (year < PLANNER_MIN_YEAR || year > PLANNER_MAX_YEAR) return null;
    const dim = plannerDaysInMonth(year, month);
    return {
      key,
      kind: 'month',
      year,
      month,
      date: key,
      startDate: plannerFormatYmd(year, month, 1),
      endDate: plannerFormatYmd(year, month, dim),
      label: `${MONTH_NAMES_FULL[month - 1]} ${year}`,
    };
  }

  const wm = WEEK_KEY_RE.exec(key);
  if (wm?.[1] && wm[2]) {
    const year = Number(wm[1]);
    const week = Number(wm[2]);
    if (year < PLANNER_MIN_YEAR || year > PLANNER_MAX_YEAR) return null;
    const maxW = plannerWeeksInYear(year, weekStart);
    if (week < 1 || week > maxW) return null;
    const startDate = plannerWeekStartDate(year, week, weekStart);
    const endDate = plannerAddDaysYmd(startDate, 6);
    const sMonth = MONTH_NAMES_SHORT[Number(startDate.slice(5, 7)) - 1];
    const sDay = Number(startDate.slice(8, 10));
    const eMonth = MONTH_NAMES_SHORT[Number(endDate.slice(5, 7)) - 1];
    const eDay = Number(endDate.slice(8, 10));
    return {
      key,
      kind: 'week',
      year,
      week,
      date: key,
      startDate,
      endDate,
      label: `Week ${week} · ${sMonth} ${sDay} – ${eMonth} ${eDay}, ${year}`,
    };
  }

  const dm = DAY_KEY_RE.exec(key);
  if (dm?.[1] && dm[2] && dm[3]) {
    const year = Number(dm[1]);
    const month = Number(dm[2]);
    const day = Number(dm[3]);
    if (year < PLANNER_MIN_YEAR || year > PLANNER_MAX_YEAR) return null;
    if (day > plannerDaysInMonth(year, month)) return null;
    const dow = plannerDayOfWeek(key);
    return {
      key,
      kind: 'day',
      year,
      month,
      day,
      date: key,
      startDate: key,
      endDate: key,
      label: `${WEEKDAY_FULL[dow]}, ${MONTH_NAMES_FULL[month - 1]} ${day}, ${year}`,
    };
  }

  return null;
}

/** True when `raw` is a syntactically and calendrically valid planner date key (`YYYY`, `YYYY-MM`, `YYYY-Www`, `YYYY-MM-DD`). */
export function isValidPlannerDateKey(
  raw: string,
  weekStart: InkPlannerWeekStart = 'sunday',
): boolean {
  if (parsePlannerDateKey(raw, weekStart) !== null) return true;
  // Week 53 can exist under one weekStart even if parsed generically without config
  if (WEEK_KEY_RE.test(raw.trim())) {
    const alt: InkPlannerWeekStart = weekStart === 'sunday' ? 'monday' : 'sunday';
    return parsePlannerDateKey(raw, alt) !== null;
  }
  return false;
}

/** Resolves a `{ date, view }` query (e.g. from `place_stickers` / `get_planner_layout`) into a planner date key. */
export function resolvePlannerDateKeyForQuery(opts: {
  date?: string;
  view?: 'day' | 'week' | 'month' | 'year' | 'other';
  startYear: number;
  weekStart?: InkPlannerWeekStart;
}): string | null {
  const ws = opts.weekStart ?? 'sunday';
  const rawDate = opts.date?.trim();
  if (!rawDate) {
    return String(opts.startYear);
  }
  const parsed = parsePlannerDateKey(rawDate, ws);
  if (!parsed) return null;

  const view = opts.view;
  if (!view || view === 'other' || view === parsed.kind) {
    return parsed.key;
  }
  if (view === 'year') {
    return String(parsed.year);
  }
  if (view === 'month') {
    if (parsed.kind === 'day') return parsed.key.slice(0, 7);
    if (parsed.kind === 'week') return parsed.startDate.slice(0, 7);
    if (parsed.kind === 'year') return `${parsed.year}-01`;
    return parsed.key;
  }
  if (view === 'week') {
    if (parsed.kind === 'day') return plannerWeekKeyForDate(parsed.key, ws);
    if (parsed.kind === 'month') return plannerWeekKeyForDate(parsed.startDate, ws);
    if (parsed.kind === 'year') return `${parsed.year}-W01`;
    return parsed.key;
  }
  if (view === 'day') {
    return parsed.startDate;
  }
  return parsed.key;
}

/** Steps a planner date key backward (`-1`) or forward (`+1`), rolling smoothly across year boundaries. */
export function stepPlannerDateKey(
  dateKey: string,
  delta: -1 | 1,
  weekStart: InkPlannerWeekStart = 'sunday',
): string {
  const parsed = parsePlannerDateKey(dateKey, weekStart);
  if (!parsed) return dateKey;

  if (parsed.kind === 'year') {
    const nextY = Math.max(PLANNER_MIN_YEAR, Math.min(PLANNER_MAX_YEAR, parsed.year + delta));
    return String(nextY);
  }
  if (parsed.kind === 'month') {
    const dt = new Date(Date.UTC(parsed.year, (parsed.month ?? 1) - 1 + delta, 1));
    const y = Math.max(PLANNER_MIN_YEAR, Math.min(PLANNER_MAX_YEAR, dt.getUTCFullYear()));
    return `${String(y).padStart(4, '0')}-${pad2(dt.getUTCMonth() + 1)}`;
  }
  if (parsed.kind === 'week') {
    const shifted = plannerAddDaysYmd(parsed.startDate, delta * 7);
    const y = Number(shifted.slice(0, 4));
    if (y < PLANNER_MIN_YEAR || y > PLANNER_MAX_YEAR) return dateKey;
    return plannerWeekKeyForDate(shifted, weekStart);
  }
  const shiftedDay = plannerAddDaysYmd(parsed.key, delta);
  const y = Number(shiftedDay.slice(0, 4));
  if (y < PLANNER_MIN_YEAR || y > PLANNER_MAX_YEAR) return dateKey;
  return shiftedDay;
}

// ---------------------------------------------------------------------------
// Vector drawing primitives & native layout region output

export interface TemplateRectPt {
  xPt: number;
  yPt: number;
  widthPt: number;
  heightPt: number;
}

export type TemplateDrawOp =
  | {
      kind: 'rect';
      x: number;
      y: number;
      w: number;
      h: number;
      fill?: string;
      stroke?: string;
      lineWidth?: number;
      radius?: number;
    }
  | {
      kind: 'line';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      stroke: string;
      lineWidth?: number;
      dashed?: boolean;
    }
  | {
      kind: 'circle';
      cx: number;
      cy: number;
      r: number;
      fill?: string;
      stroke?: string;
      lineWidth?: number;
    }
  | {
      kind: 'text';
      text: string;
      x: number;
      y: number;
      size: number;
      color: string;
      bold?: boolean;
      align?: 'left' | 'center' | 'right';
      maxWidth?: number;
    };

export interface PlannerTemplateLink {
  id: string;
  rect: TemplateRectPt;
  targetKey: string;
  label: string;
}

export interface PlannerTemplateLayoutRegion {
  id: string;
  kind: 'day-cell' | 'week-row' | 'month-block' | 'time-slot' | 'section';
  date?: string;
  time?: string;
  label?: string;
  rect: TemplateRectPt;
  labelRect?: TemplateRectPt;
  source: 'template';
}

export interface GeneratedPlannerPageSpec {
  dateKey: string;
  pageDate: {
    kind: 'year' | 'month' | 'week' | 'day';
    date: string;
    startDate: string;
    endDate: string;
    label: string;
    source: 'rule';
  };
  widthPt: number;
  heightPt: number;
  title: string;
  prevKey: string;
  nextKey: string;
  parentKey: string | null;
  drawOps: TemplateDrawOp[];
  links: PlannerTemplateLink[];
  regions: PlannerTemplateLayoutRegion[];
}

export interface GeneratedPaperPageSpec {
  template: InkPaperTemplate;
  widthPt: number;
  heightPt: number;
  drawOps: TemplateDrawOp[];
}

// ---------------------------------------------------------------------------
// Palette

const PALETTE = {
  paperBg: '#fdfcfa',
  cardBg: '#ffffff',
  headerBg: '#f8fafc',
  border: '#d6dce5',
  borderLight: '#e6ebf2',
  accent: '#1e3a8a',
  accentSoft: '#eff6ff',
  accentBorder: '#bfdbfe',
  textPrimary: '#0f172a',
  textSecondary: '#475569',
  textMuted: '#64748b',
  tabBg: '#f1f5f9',
  tabBorder: '#cbd5e1',
  weekendBg: '#f8fafc',
  ruleLine: '#e2e8f0',
  halfHourLine: '#edf2f7',
  marginRose: '#f4c7c3',
  dotSlate: '#94a3b8',
} as const;

// ---------------------------------------------------------------------------
// Generated Planner Page Spec Builder

export interface GeneratePlannerPageOptions {
  template: InkPlannerTemplateStyle;
  weekStart: InkPlannerWeekStart;
  widthPt: number;
  heightPt: number;
}

function addMonthTabStrip(
  ops: TemplateDrawOp[],
  links: PlannerTemplateLink[],
  widthPt: number,
  heightPt: number,
  tabW: number,
  activeYear: number,
  activeMonth: number | null, // null when Year view is active
  sx: number,
  sy: number,
): void {
  const stripX = widthPt - tabW;
  const tabCount = 13;
  const padTop = 14 * sy;
  const padBot = 14 * sy;
  const tabH = (heightPt - padTop - padBot) / tabCount;

  // Vertical spine line separating page content from tabs
  ops.push({
    kind: 'line',
    x1: round2(stripX),
    y1: 0,
    x2: round2(stripX),
    y2: round2(heightPt),
    stroke: PALETTE.tabBorder,
    lineWidth: Math.max(1, round2(1.5 * sx)),
  });

  for (let i = 0; i < tabCount; i++) {
    const isYearTab = i === 0;
    const monthNum = i; // 1..12
    const isActive = isYearTab ? activeMonth === null : activeMonth === monthNum;
    const y = padTop + i * tabH;
    const targetKey = isYearTab ? String(activeYear) : `${activeYear}-${pad2(monthNum)}`;
    const label = isYearTab ? String(activeYear) : MONTH_NAMES_SHORT[monthNum - 1]!;

    ops.push({
      kind: 'rect',
      x: round2(stripX + 3 * sx),
      y: round2(y + 3 * sy),
      w: round2(tabW - 8 * sx),
      h: round2(tabH - 6 * sy),
      fill: isActive ? PALETTE.accent : PALETTE.tabBg,
      stroke: isActive ? PALETTE.accent : PALETTE.tabBorder,
      lineWidth: Math.max(1, round2(1.2 * sx)),
      radius: round2(8 * Math.min(sx, sy)),
    });

    ops.push({
      kind: 'text',
      text: label,
      x: round2(stripX + tabW / 2),
      y: round2(y + tabH / 2 + 6 * sy),
      size: Math.max(8, round2(18 * Math.min(sx, sy))),
      color: isActive ? '#ffffff' : PALETTE.textSecondary,
      bold: true,
      align: 'center',
    });

    links.push({
      id: `tab-${targetKey}`,
      rect: {
        xPt: round2(stripX + 2 * sx),
        yPt: round2(y + 2 * sy),
        widthPt: round2(tabW - 4 * sx),
        heightPt: round2(tabH - 4 * sy),
      },
      targetKey,
      label: isYearTab ? `${activeYear} Year View` : `${MONTH_NAMES_FULL[monthNum - 1]} ${activeYear}`,
    });
  }
}

function addHeaderBar(
  ops: TemplateDrawOp[],
  links: PlannerTemplateLink[],
  opts: {
    padX: number;
    contentRight: number;
    headerH: number;
    title: string;
    breadcrumbs: Array<{ label: string; targetKey: string }>;
    prevKey: string;
    prevLabel: string;
    nextKey: string;
    nextLabel: string;
    sx: number;
    sy: number;
  },
): void {
  const { padX, contentRight, headerH, title, breadcrumbs, prevKey, prevLabel, nextKey, nextLabel, sx, sy } = opts;
  const s = Math.min(sx, sy);

  ops.push({
    kind: 'rect',
    x: 0,
    y: 0,
    w: round2(contentRight + 16 * sx),
    h: round2(headerH),
    fill: PALETTE.headerBg,
  });
  ops.push({
    kind: 'line',
    x1: round2(padX),
    y1: round2(headerH),
    x2: round2(contentRight),
    y2: round2(headerH),
    stroke: PALETTE.border,
    lineWidth: Math.max(1, round2(1.8 * s)),
  });

  // Title on left
  ops.push({
    kind: 'text',
    text: title,
    x: round2(padX),
    y: round2(headerH * 0.56),
    size: Math.max(12, round2(36 * s)),
    color: PALETTE.textPrimary,
    bold: true,
    align: 'left',
  });

  // Breadcrumbs right below title (or inline)
  if (breadcrumbs.length > 0) {
    let bx = padX;
    const by = headerH * 0.66;
    const pillH = Math.max(16, 26 * sy);
    for (const bc of breadcrumbs) {
      const pillW = Math.max(48 * sx, (bc.label.length * 10 + 26) * sx);
      ops.push({
        kind: 'rect',
        x: round2(bx),
        y: round2(by),
        w: round2(pillW),
        h: round2(pillH),
        fill: PALETTE.accentSoft,
        stroke: PALETTE.accentBorder,
        lineWidth: Math.max(0.8, round2(1 * s)),
        radius: round2(6 * s),
      });
      ops.push({
        kind: 'text',
        text: bc.label,
        x: round2(bx + pillW / 2),
        y: round2(by + pillH * 0.7),
        size: Math.max(8, round2(15 * s)),
        color: PALETTE.accent,
        bold: true,
        align: 'center',
      });
      links.push({
        id: `crumb-${bc.targetKey}`,
        rect: { xPt: round2(bx), yPt: round2(by), widthPt: round2(pillW), heightPt: round2(pillH) },
        targetKey: bc.targetKey,
        label: bc.label,
      });
      bx += pillW + 10 * sx;
    }
  }

  // Prev / Next buttons on right of header
  const navW = Math.max(64 * sx, 132 * sx);
  const navH = Math.max(22 * sy, 42 * sy);
  const navY = (headerH - navH) / 2;
  const nextX = contentRight - navW;
  const prevX = nextX - navW - 14 * sx;

  for (const btn of [
    { id: 'nav-prev', x: prevX, targetKey: prevKey, text: `‹ ${prevLabel}` },
    { id: 'nav-next', x: nextX, targetKey: nextKey, text: `${nextLabel} ›` },
  ]) {
    ops.push({
      kind: 'rect',
      x: round2(btn.x),
      y: round2(navY),
      w: round2(navW),
      h: round2(navH),
      fill: PALETTE.cardBg,
      stroke: PALETTE.border,
      lineWidth: Math.max(1, round2(1.4 * s)),
      radius: round2(8 * s),
    });
    ops.push({
      kind: 'text',
      text: btn.text,
      x: round2(btn.x + navW / 2),
      y: round2(navY + navH * 0.65),
      size: Math.max(9, round2(17 * s)),
      color: PALETTE.textPrimary,
      bold: true,
      align: 'center',
    });
    links.push({
      id: btn.id,
      rect: { xPt: round2(btn.x), yPt: round2(navY), widthPt: round2(navW), heightPt: round2(navH) },
      targetKey: btn.targetKey,
      label: btn.text,
    });
  }
}

function orderedWeekdays(weekStart: InkPlannerWeekStart): number[] {
  return weekStart === 'monday' ? [1, 2, 3, 4, 5, 6, 0] : [0, 1, 2, 3, 4, 5, 6];
}

/**
 * Generates the complete vector drawing operations, interactive navigation links,
 * and native PA-297 layout regions for any planner date key (`YYYY`, `YYYY-MM`,
 * `YYYY-Www`, `YYYY-MM-DD`).
 */
export function generatePlannerPageSpec(
  dateKey: string,
  opts: GeneratePlannerPageOptions,
): GeneratedPlannerPageSpec {
  const parsed = parsePlannerDateKey(dateKey, opts.weekStart);
  if (!parsed) {
    throw new Error(`Invalid planner date key: "${dateKey}"`);
  }

  const widthPt = Math.max(200, opts.widthPt);
  const heightPt = Math.max(200, opts.heightPt);
  const sx = widthPt / 2048;
  const sy = heightPt / 1536;
  const s = Math.min(sx, sy);

  const tabW = 92 * sx;
  const padX = 48 * sx;
  const contentRight = widthPt - tabW - 24 * sx;
  const contentW = contentRight - padX;
  const headerH = parsed.kind === 'year' ? 96 * sy : 112 * sy;

  const drawOps: TemplateDrawOp[] = [
    { kind: 'rect', x: 0, y: 0, w: round2(widthPt), h: round2(heightPt), fill: PALETTE.paperBg },
  ];
  const links: PlannerTemplateLink[] = [];
  const regions: PlannerTemplateLayoutRegion[] = [];

  const prevKey = stepPlannerDateKey(parsed.key, -1, opts.weekStart);
  const nextKey = stepPlannerDateKey(parsed.key, 1, opts.weekStart);
  const activeMonth =
    parsed.kind === 'year'
      ? null
      : parsed.kind === 'month' || parsed.kind === 'day'
        ? parsed.month ?? 1
        : Number(parsed.startDate.slice(5, 7));

  addMonthTabStrip(drawOps, links, widthPt, heightPt, tabW, parsed.year, activeMonth, sx, sy);

  const wdOrder = orderedWeekdays(opts.weekStart);
  let parentKey: string | null = null;

  // =========================================================================
  // 1. YEAR VIEW (`YYYY`) — 4x3 months, 365/366 day-cells with labelRects
  // =========================================================================
  if (parsed.kind === 'year') {
    addHeaderBar(drawOps, links, {
      padX,
      contentRight,
      headerH,
      title: `${parsed.year} Year Overview`,
      breadcrumbs: [],
      prevKey,
      prevLabel: prevKey,
      nextKey,
      nextLabel: nextKey,
      sx,
      sy,
    });

    const gridTop = headerH + 20 * sy;
    const gridH = heightPt - gridTop - 28 * sy;
    const cols = 4;
    const rows = 3;
    const gapX = 20 * sx;
    const gapY = 18 * sy;
    const cardW = (contentW - gapX * (cols - 1)) / cols;
    const cardH = (gridH - gapY * (rows - 1)) / rows;

    for (let m = 1; m <= 12; m++) {
      const col = (m - 1) % cols;
      const row = Math.floor((m - 1) / cols);
      const cx = padX + col * (cardW + gapX);
      const cy = gridTop + row * (cardH + gapY);
      const monthKey = `${parsed.year}-${pad2(m)}`;
      const monthName = MONTH_NAMES_FULL[m - 1]!;

      drawOps.push({
        kind: 'rect',
        x: round2(cx),
        y: round2(cy),
        w: round2(cardW),
        h: round2(cardH),
        fill: PALETTE.cardBg,
        stroke: PALETTE.border,
        lineWidth: Math.max(0.8, round2(1.4 * s)),
        radius: round2(10 * s),
      });

      const mHeadH = 38 * sy;
      drawOps.push({
        kind: 'rect',
        x: round2(cx),
        y: round2(cy),
        w: round2(cardW),
        h: round2(mHeadH),
        fill: PALETTE.accentSoft,
        stroke: PALETTE.border,
        lineWidth: Math.max(0.8, round2(1 * s)),
        radius: round2(8 * s),
      });
      drawOps.push({
        kind: 'text',
        text: `${monthName.toUpperCase()} ${parsed.year}`,
        x: round2(cx + 14 * sx),
        y: round2(cy + mHeadH * 0.68),
        size: Math.max(9, round2(18 * s)),
        color: PALETTE.accent,
        bold: true,
        align: 'left',
      });

      links.push({
        id: `month-head-${monthKey}`,
        rect: { xPt: round2(cx), yPt: round2(cy), widthPt: round2(cardW), heightPt: round2(mHeadH) },
        targetKey: monthKey,
        label: `${monthName} ${parsed.year}`,
      });

      regions.push({
        id: `month-block-${monthKey}`,
        kind: 'month-block',
        date: monthKey,
        label: `${monthName} ${parsed.year}`,
        rect: { xPt: round2(cx), yPt: round2(cy), widthPt: round2(cardW), heightPt: round2(cardH) },
        labelRect: { xPt: round2(cx + 10 * sx), yPt: round2(cy + 6 * sy), widthPt: round2(cardW * 0.6), heightPt: round2(mHeadH - 10 * sy) },
        source: 'template',
      });

      const innerPadX = 8 * sx;
      const wkColW = 30 * sx;
      const wdBarY = cy + mHeadH + 4 * sy;
      const wdBarH = 22 * sy;
      const cellW = (cardW - innerPadX * 2 - wkColW) / 7;
      const cellsTop = wdBarY + wdBarH + 2 * sy;
      const cellH = (cy + cardH - cellsTop - 8 * sy) / 6;

      // Weekday letters
      for (let wi = 0; wi < 7; wi++) {
        const dow = wdOrder[wi]!;
        const xMid = cx + innerPadX + wkColW + wi * cellW + cellW / 2;
        drawOps.push({
          kind: 'text',
          text: WEEKDAY_LETTER[dow]!,
          x: round2(xMid),
          y: round2(wdBarY + wdBarH * 0.76),
          size: Math.max(7, round2(13 * s)),
          color: dow === 0 || dow === 6 ? PALETTE.accent : PALETTE.textMuted,
          bold: true,
          align: 'center',
        });
      }

      const firstYmd = plannerFormatYmd(parsed.year, m, 1);
      const leadBlanks = weekStartOffset(plannerDayOfWeek(firstYmd), opts.weekStart);
      const dim = plannerDaysInMonth(parsed.year, m);

      const seenWeekRows = new Set<number>();
      for (let d = 1; d <= dim; d++) {
        const slot = leadBlanks + (d - 1);
        const rIdx = Math.floor(slot / 7);
        const cIdx = slot % 7;
        const ymd = plannerFormatYmd(parsed.year, m, d);
        const cellX = cx + innerPadX + wkColW + cIdx * cellW;
        const cellY = cellsTop + rIdx * cellH;
        const dow = wdOrder[cIdx]!;

        // Week badge on first day encountered in each row
        if (!seenWeekRows.has(rIdx)) {
          seenWeekRows.add(rIdx);
          const wkKey = plannerWeekKeyForDate(ymd, opts.weekStart);
          const wkNum = wkKey.slice(6);
          const wkX = cx + innerPadX;
          drawOps.push({
            kind: 'text',
            text: `W${wkNum}`,
            x: round2(wkX + wkColW / 2 - 2 * sx),
            y: round2(cellY + cellH * 0.56),
            size: Math.max(6, round2(11 * s)),
            color: PALETTE.textMuted,
            align: 'center',
          });
          links.push({
            id: `yr-wk-${monthKey}-${rIdx}`,
            rect: { xPt: round2(wkX), yPt: round2(cellY), widthPt: round2(wkColW), heightPt: round2(cellH) },
            targetKey: wkKey,
            label: wkKey,
          });
        }

        const isWeekend = dow === 0 || dow === 6;
        drawOps.push({
          kind: 'rect',
          x: round2(cellX),
          y: round2(cellY),
          w: round2(cellW),
          h: round2(cellH),
          fill: isWeekend ? PALETTE.weekendBg : PALETTE.cardBg,
          stroke: PALETTE.borderLight,
          lineWidth: Math.max(0.5, round2(0.8 * s)),
        });

        const lblX = round2(cellX + 3 * sx);
        const lblY = round2(cellY + 2 * sy);
        const lblW = round2((d >= 10 ? 18 : 11) * sx);
        const lblH = round2(14 * sy);

        drawOps.push({
          kind: 'text',
          text: String(d),
          x: round2(lblX + 1 * sx),
          y: round2(cellY + 14 * sy),
          size: Math.max(7, round2(13 * s)),
          color: PALETTE.textPrimary,
          bold: false,
          align: 'left',
        });

        const rect: TemplateRectPt = {
          xPt: round2(cellX),
          yPt: round2(cellY),
          widthPt: round2(cellW),
          heightPt: round2(cellH),
        };
        const labelRect: TemplateRectPt = {
          xPt: lblX,
          yPt: lblY,
          widthPt: lblW,
          heightPt: lblH,
        };

        regions.push({
          id: `day-cell-${ymd}`,
          kind: 'day-cell',
          date: ymd,
          label: String(d),
          rect,
          labelRect,
          source: 'template',
        });

        links.push({
          id: `day-link-${ymd}`,
          rect,
          targetKey: ymd,
          label: ymd,
        });
      }
    }
  }

  // =========================================================================
  // 2. MONTH VIEW (`YYYY-MM`) — Full calendar grid + week rows + notes column
  // =========================================================================
  else if (parsed.kind === 'month') {
    const month = parsed.month ?? 1;
    parentKey = String(parsed.year);
    const prevParsed = parsePlannerDateKey(prevKey, opts.weekStart);
    const nextParsed = parsePlannerDateKey(nextKey, opts.weekStart);

    addHeaderBar(drawOps, links, {
      padX,
      contentRight,
      headerH,
      title: `${MONTH_NAMES_FULL[month - 1]} ${parsed.year}`,
      breadcrumbs: [{ label: `${parsed.year} Year`, targetKey: String(parsed.year) }],
      prevKey,
      prevLabel: prevParsed?.month ? MONTH_NAMES_SHORT[prevParsed.month - 1]! : prevKey,
      nextKey,
      nextLabel: nextParsed?.month ? MONTH_NAMES_SHORT[nextParsed.month - 1]! : nextKey,
      sx,
      sy,
    });

    const bodyTop = headerH + 22 * sy;
    const bodyH = heightPt - bodyTop - 32 * sy;
    const notesGap = 24 * sx;
    const notesW = Math.round(contentW * 0.22);
    const calW = contentW - notesW - notesGap;
    const wkColW = 54 * sx;
    const wdHeaderH = 38 * sy;

    const firstYmd = plannerFormatYmd(parsed.year, month, 1);
    const leadBlanks = weekStartOffset(plannerDayOfWeek(firstYmd), opts.weekStart);
    const dim = plannerDaysInMonth(parsed.year, month);
    const numRows = Math.ceil((leadBlanks + dim) / 7);
    const cellW = (calW - wkColW) / 7;
    const cellH = (bodyH - wdHeaderH) / numRows;

    // Weekday header bar
    drawOps.push({
      kind: 'rect',
      x: round2(padX),
      y: round2(bodyTop),
      w: round2(calW),
      h: round2(wdHeaderH),
      fill: PALETTE.accentSoft,
      stroke: PALETTE.border,
      lineWidth: Math.max(1, round2(1.2 * s)),
    });
    drawOps.push({
      kind: 'text',
      text: 'WK',
      x: round2(padX + wkColW / 2),
      y: round2(bodyTop + wdHeaderH * 0.67),
      size: Math.max(8, round2(15 * s)),
      color: PALETTE.textMuted,
      bold: true,
      align: 'center',
    });
    for (let wi = 0; wi < 7; wi++) {
      const dow = wdOrder[wi]!;
      drawOps.push({
        kind: 'text',
        text: WEEKDAY_SHORT[dow]!.toUpperCase(),
        x: round2(padX + wkColW + wi * cellW + cellW / 2),
        y: round2(bodyTop + wdHeaderH * 0.67),
        size: Math.max(9, round2(17 * s)),
        color: dow === 0 || dow === 6 ? PALETTE.accent : PALETTE.textPrimary,
        bold: true,
        align: 'center',
      });
    }

    // Week rows & day cells
    for (let r = 0; r < numRows; r++) {
      const rowY = bodyTop + wdHeaderH + r * cellH;
      const sampleDay = Math.max(1, Math.min(dim, r * 7 - leadBlanks + 1));
      const sampleYmd = plannerFormatYmd(parsed.year, month, sampleDay);
      const wkKey = plannerWeekKeyForDate(sampleYmd, opts.weekStart);
      const wkNum = wkKey.slice(6);

      // Week badge cell
      drawOps.push({
        kind: 'rect',
        x: round2(padX),
        y: round2(rowY),
        w: round2(wkColW),
        h: round2(cellH),
        fill: PALETTE.headerBg,
        stroke: PALETTE.border,
        lineWidth: Math.max(0.8, round2(1 * s)),
      });
      drawOps.push({
        kind: 'text',
        text: `W${wkNum}`,
        x: round2(padX + wkColW / 2),
        y: round2(rowY + cellH / 2 + 6 * sy),
        size: Math.max(8, round2(16 * s)),
        color: PALETTE.accent,
        bold: true,
        align: 'center',
      });
      links.push({
        id: `mo-wk-${wkKey}`,
        rect: { xPt: round2(padX), yPt: round2(rowY), widthPt: round2(wkColW), heightPt: round2(cellH) },
        targetKey: wkKey,
        label: wkKey,
      });
      regions.push({
        id: `week-row-${wkKey}`,
        kind: 'week-row',
        date: wkKey,
        label: wkKey,
        rect: { xPt: round2(padX), yPt: round2(rowY), widthPt: round2(calW), heightPt: round2(cellH) },
        labelRect: { xPt: round2(padX), yPt: round2(rowY), widthPt: round2(wkColW), heightPt: round2(cellH) },
        source: 'template',
      });

      for (let c = 0; c < 7; c++) {
        const d = r * 7 + c - leadBlanks + 1;
        const cellX = padX + wkColW + c * cellW;
        const dow = wdOrder[c]!;
        const inMonth = d >= 1 && d <= dim;
        const isWeekend = dow === 0 || dow === 6;

        drawOps.push({
          kind: 'rect',
          x: round2(cellX),
          y: round2(rowY),
          w: round2(cellW),
          h: round2(cellH),
          fill: !inMonth ? '#f4f6f9' : isWeekend ? PALETTE.weekendBg : PALETTE.cardBg,
          stroke: PALETTE.border,
          lineWidth: Math.max(0.8, round2(1 * s)),
        });

        if (inMonth) {
          const ymd = plannerFormatYmd(parsed.year, month, d);
          const lblX = round2(cellX + 8 * sx);
          const lblY = round2(rowY + 6 * sy);
          const lblW = round2((d >= 10 ? 32 : 22) * sx);
          const lblH = round2(26 * sy);

          drawOps.push({
            kind: 'text',
            text: String(d),
            x: round2(lblX + 2 * sx),
            y: round2(rowY + 26 * sy),
            size: Math.max(10, round2(22 * s)),
            color: PALETTE.textPrimary,
            bold: true,
            align: 'left',
          });

          const cellRect: TemplateRectPt = {
            xPt: round2(cellX),
            yPt: round2(rowY),
            widthPt: round2(cellW),
            heightPt: round2(cellH),
          };
          const labelRect: TemplateRectPt = {
            xPt: lblX,
            yPt: lblY,
            widthPt: lblW,
            heightPt: lblH,
          };

          regions.push({
            id: `day-cell-${ymd}`,
            kind: 'day-cell',
            date: ymd,
            label: String(d),
            rect: cellRect,
            labelRect,
            source: 'template',
          });
          links.push({
            id: `mo-day-${ymd}`,
            rect: cellRect,
            targetKey: ymd,
            label: ymd,
          });
        }
      }
    }

    // Right sidebar: MONTHLY GOALS & NOTES
    const sideX = padX + calW + notesGap;
    drawOps.push({
      kind: 'rect',
      x: round2(sideX),
      y: round2(bodyTop),
      w: round2(notesW),
      h: round2(bodyH),
      fill: PALETTE.cardBg,
      stroke: PALETTE.border,
      lineWidth: Math.max(1, round2(1.4 * s)),
      radius: round2(10 * s),
    });
    drawOps.push({
      kind: 'text',
      text: 'MONTHLY NOTES',
      x: round2(sideX + 18 * sx),
      y: round2(bodyTop + 34 * sy),
      size: Math.max(10, round2(18 * s)),
      color: PALETTE.accent,
      bold: true,
      align: 'left',
    });
    const lineStep = 44 * sy;
    for (let ly = bodyTop + 68 * sy; ly < bodyTop + bodyH - 16 * sy; ly += lineStep) {
      drawOps.push({
        kind: 'line',
        x1: round2(sideX + 16 * sx),
        y1: round2(ly),
        x2: round2(sideX + notesW - 16 * sx),
        y2: round2(ly),
        stroke: PALETTE.ruleLine,
        lineWidth: Math.max(0.7, round2(1 * s)),
      });
    }
    regions.push({
      id: `section-monthly-notes-${parsed.key}`,
      kind: 'section',
      date: parsed.key,
      label: 'MONTHLY NOTES',
      rect: { xPt: round2(sideX), yPt: round2(bodyTop), widthPt: round2(notesW), heightPt: round2(bodyH) },
      labelRect: { xPt: round2(sideX + 14 * sx), yPt: round2(bodyTop + 12 * sy), widthPt: round2(notesW - 28 * sx), heightPt: round2(30 * sy) },
      source: 'template',
    });
  }

  // =========================================================================
  // 3. WEEK VIEW (`YYYY-Www`) — 4x2 grid: 7 day cards + Weekly Goals/Notes
  // =========================================================================
  else if (parsed.kind === 'week') {
    const startMonthKey = parsed.startDate.slice(0, 7);
    parentKey = startMonthKey;

    addHeaderBar(drawOps, links, {
      padX,
      contentRight,
      headerH,
      title: parsed.label,
      breadcrumbs: [
        { label: `${parsed.year}`, targetKey: String(parsed.year) },
        {
          label: MONTH_NAMES_FULL[Number(startMonthKey.slice(5, 7)) - 1]!,
          targetKey: startMonthKey,
        },
      ],
      prevKey,
      prevLabel: `W${prevKey.slice(6)}`,
      nextKey,
      nextLabel: `W${nextKey.slice(6)}`,
      sx,
      sy,
    });

    const bodyTop = headerH + 22 * sy;
    const bodyH = heightPt - bodyTop - 30 * sy;
    const cols = 4;
    const rows = 2;
    const gapX = 20 * sx;
    const gapY = 20 * sy;
    const cardW = (contentW - gapX * (cols - 1)) / cols;
    const cardH = (bodyH - gapY * (rows - 1)) / rows;
    const cardHeadH = 54 * sy;

    for (let i = 0; i < 8; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const cx = padX + col * (cardW + gapX);
      const cy = bodyTop + row * (cardH + gapY);

      drawOps.push({
        kind: 'rect',
        x: round2(cx),
        y: round2(cy),
        w: round2(cardW),
        h: round2(cardH),
        fill: PALETTE.cardBg,
        stroke: PALETTE.border,
        lineWidth: Math.max(1, round2(1.4 * s)),
        radius: round2(10 * s),
      });

      if (i < 7) {
        const ymd = plannerAddDaysYmd(parsed.startDate, i);
        const dow = plannerDayOfWeek(ymd);
        const mNum = Number(ymd.slice(5, 7));
        const dNum = Number(ymd.slice(8, 10));
        const dayTitle = `${WEEKDAY_FULL[dow]} · ${MONTH_NAMES_SHORT[mNum - 1]} ${dNum}`;

        drawOps.push({
          kind: 'rect',
          x: round2(cx),
          y: round2(cy),
          w: round2(cardW),
          h: round2(cardHeadH),
          fill: dow === 0 || dow === 6 ? PALETTE.accentSoft : PALETTE.headerBg,
          stroke: PALETTE.border,
          lineWidth: Math.max(0.8, round2(1 * s)),
          radius: round2(8 * s),
        });
        drawOps.push({
          kind: 'text',
          text: dayTitle,
          x: round2(cx + 16 * sx),
          y: round2(cy + cardHeadH * 0.65),
          size: Math.max(10, round2(20 * s)),
          color: PALETTE.textPrimary,
          bold: true,
          align: 'left',
        });

        const lineStep = 44 * sy;
        for (let ly = cy + cardHeadH + 40 * sy; ly < cy + cardH - 14 * sy; ly += lineStep) {
          drawOps.push({
            kind: 'line',
            x1: round2(cx + 16 * sx),
            y1: round2(ly),
            x2: round2(cx + cardW - 16 * sx),
            y2: round2(ly),
            stroke: PALETTE.ruleLine,
            lineWidth: Math.max(0.7, round2(1 * s)),
          });
        }

        const cardRect: TemplateRectPt = {
          xPt: round2(cx),
          yPt: round2(cy),
          widthPt: round2(cardW),
          heightPt: round2(cardH),
        };
        const headRect: TemplateRectPt = {
          xPt: round2(cx),
          yPt: round2(cy),
          widthPt: round2(cardW),
          heightPt: round2(cardHeadH),
        };
        regions.push({
          id: `day-cell-${ymd}`,
          kind: 'day-cell',
          date: ymd,
          label: dayTitle,
          rect: cardRect,
          labelRect: headRect,
          source: 'template',
        });
        links.push({
          id: `wk-day-${ymd}`,
          rect: headRect,
          targetKey: ymd,
          label: dayTitle,
        });
      } else {
        // 8th card: WEEKLY GOALS & NOTES
        drawOps.push({
          kind: 'rect',
          x: round2(cx),
          y: round2(cy),
          w: round2(cardW),
          h: round2(cardHeadH),
          fill: PALETTE.accentSoft,
          stroke: PALETTE.border,
          lineWidth: Math.max(0.8, round2(1 * s)),
          radius: round2(8 * s),
        });
        drawOps.push({
          kind: 'text',
          text: 'WEEKLY GOALS & NOTES',
          x: round2(cx + 16 * sx),
          y: round2(cy + cardHeadH * 0.65),
          size: Math.max(10, round2(18 * s)),
          color: PALETTE.accent,
          bold: true,
          align: 'left',
        });
        const lineStep = 44 * sy;
        for (let ly = cy + cardHeadH + 40 * sy; ly < cy + cardH - 14 * sy; ly += lineStep) {
          drawOps.push({
            kind: 'rect',
            x: round2(cx + 18 * sx),
            y: round2(ly - 16 * sy),
            w: round2(16 * s),
            h: round2(16 * s),
            stroke: PALETTE.tabBorder,
            lineWidth: Math.max(0.8, round2(1.2 * s)),
            radius: round2(3 * s),
          });
          drawOps.push({
            kind: 'line',
            x1: round2(cx + 44 * sx),
            y1: round2(ly),
            x2: round2(cx + cardW - 16 * sx),
            y2: round2(ly),
            stroke: PALETTE.ruleLine,
            lineWidth: Math.max(0.7, round2(1 * s)),
          });
        }
        regions.push({
          id: `section-weekly-notes-${parsed.key}`,
          kind: 'section',
          date: parsed.key,
          label: 'WEEKLY GOALS & NOTES',
          rect: { xPt: round2(cx), yPt: round2(cy), widthPt: round2(cardW), heightPt: round2(cardH) },
          labelRect: { xPt: round2(cx), yPt: round2(cy), widthPt: round2(cardW), heightPt: round2(cardHeadH) },
          source: 'template',
        });
      }
    }
  }

  // =========================================================================
  // 4. DAY VIEW (`YYYY-MM-DD`) — Pro Daily (SCHEDULE + TOP PRIORITIES + TO DO + NOTES) or Classic
  // =========================================================================
  else {
    const monthKey = parsed.key.slice(0, 7);
    const weekKey = plannerWeekKeyForDate(parsed.key, opts.weekStart);
    parentKey = weekKey;

    addHeaderBar(drawOps, links, {
      padX,
      contentRight,
      headerH,
      title: parsed.label,
      breadcrumbs: [
        { label: `${parsed.year}`, targetKey: String(parsed.year) },
        { label: `${MONTH_NAMES_SHORT[(parsed.month ?? 1) - 1]} ${parsed.year}`, targetKey: monthKey },
        { label: weekKey, targetKey: weekKey },
      ],
      prevKey,
      prevLabel: prevKey.slice(5),
      nextKey,
      nextLabel: nextKey.slice(5),
      sx,
      sy,
    });

    const bodyTop = headerH + 22 * sy;
    const bodyH = heightPt - bodyTop - 30 * sy;
    const colGap = 28 * sx;
    const leftW = Math.round(contentW * (opts.template === 'pro-daily' ? 0.44 : 0.42));
    const rightX = padX + leftW + colGap;
    const rightW = contentW - leftW - colGap;
    const secHeadH = 44 * sy;

    // Left column: SCHEDULE
    drawOps.push({
      kind: 'rect',
      x: round2(padX),
      y: round2(bodyTop),
      w: round2(leftW),
      h: round2(bodyH),
      fill: PALETTE.cardBg,
      stroke: PALETTE.border,
      lineWidth: Math.max(1, round2(1.4 * s)),
      radius: round2(10 * s),
    });
    drawOps.push({
      kind: 'rect',
      x: round2(padX),
      y: round2(bodyTop),
      w: round2(leftW),
      h: round2(secHeadH),
      fill: PALETTE.accentSoft,
      stroke: PALETTE.border,
      lineWidth: Math.max(0.8, round2(1 * s)),
      radius: round2(8 * s),
    });
    drawOps.push({
      kind: 'text',
      text: 'SCHEDULE',
      x: round2(padX + 18 * sx),
      y: round2(bodyTop + secHeadH * 0.68),
      size: Math.max(10, round2(19 * s)),
      color: PALETTE.accent,
      bold: true,
      align: 'left',
    });

    regions.push({
      id: `section-schedule-${parsed.key}`,
      kind: 'section',
      date: parsed.key,
      label: 'SCHEDULE',
      rect: { xPt: round2(padX), yPt: round2(bodyTop), widthPt: round2(leftW), heightPt: round2(bodyH) },
      labelRect: { xPt: round2(padX), yPt: round2(bodyTop), widthPt: round2(leftW), heightPt: round2(secHeadH) },
      source: 'template',
    });

    const startHour = opts.template === 'pro-daily' ? 6 : 7;
    const endHour = opts.template === 'pro-daily' ? 22 : 21;
    const slotCount = endHour - startHour + 1;
    const slotsTop = bodyTop + secHeadH + 8 * sy;
    const slotH = (bodyH - secHeadH - 18 * sy) / slotCount;
    const timeColW = 86 * sx;

    for (let i = 0; i < slotCount; i++) {
      const hour = startHour + i;
      const timeStr = `${pad2(hour)}:00`;
      const y = slotsTop + i * slotH;

      drawOps.push({
        kind: 'line',
        x1: round2(padX + 12 * sx),
        y1: round2(y),
        x2: round2(padX + leftW - 12 * sx),
        y2: round2(y),
        stroke: PALETTE.ruleLine,
        lineWidth: Math.max(0.8, round2(1.1 * s)),
      });
      // Dashed half-hour rule
      drawOps.push({
        kind: 'line',
        x1: round2(padX + timeColW),
        y1: round2(y + slotH / 2),
        x2: round2(padX + leftW - 12 * sx),
        y2: round2(y + slotH / 2),
        stroke: PALETTE.halfHourLine,
        lineWidth: Math.max(0.6, round2(0.9 * s)),
        dashed: true,
      });
      drawOps.push({
        kind: 'text',
        text: timeStr,
        x: round2(padX + 18 * sx),
        y: round2(y + Math.min(slotH * 0.55, 24 * sy)),
        size: Math.max(9, round2(16 * s)),
        color: PALETTE.textMuted,
        bold: true,
        align: 'left',
      });

      regions.push({
        id: `time-slot-${parsed.key}-${timeStr}`,
        kind: 'time-slot',
        date: parsed.key,
        time: timeStr,
        label: timeStr,
        rect: {
          xPt: round2(padX + 8 * sx),
          yPt: round2(y),
          widthPt: round2(leftW - 16 * sx),
          heightPt: round2(slotH),
        },
        labelRect: {
          xPt: round2(padX + 14 * sx),
          yPt: round2(y + 4 * sy),
          widthPt: round2(timeColW - 18 * sx),
          heightPt: round2(Math.min(slotH - 6 * sy, 24 * sy)),
        },
        source: 'template',
      });
    }

    // Right column
    if (opts.template === 'pro-daily') {
      const boxGap = 20 * sy;
      const prioH = Math.round((bodyH - boxGap * 2) * 0.22);
      const todoH = Math.round((bodyH - boxGap * 2) * 0.38);
      const notesH = bodyH - prioH - todoH - boxGap * 2;

      const drawSectionBox = (
        id: string,
        label: string,
        y: number,
        h: number,
        style: 'numbered' | 'checkbox' | 'lined',
      ) => {
        drawOps.push({
          kind: 'rect',
          x: round2(rightX),
          y: round2(y),
          w: round2(rightW),
          h: round2(h),
          fill: PALETTE.cardBg,
          stroke: PALETTE.border,
          lineWidth: Math.max(1, round2(1.4 * s)),
          radius: round2(10 * s),
        });
        drawOps.push({
          kind: 'rect',
          x: round2(rightX),
          y: round2(y),
          w: round2(rightW),
          h: round2(secHeadH),
          fill: PALETTE.accentSoft,
          stroke: PALETTE.border,
          lineWidth: Math.max(0.8, round2(1 * s)),
          radius: round2(8 * s),
        });
        drawOps.push({
          kind: 'text',
          text: label,
          x: round2(rightX + 18 * sx),
          y: round2(y + secHeadH * 0.68),
          size: Math.max(10, round2(19 * s)),
          color: PALETTE.accent,
          bold: true,
          align: 'left',
        });

        const innerTop = y + secHeadH + 14 * sy;
        const innerH = h - secHeadH - 22 * sy;
        if (style === 'numbered') {
          const rowsCount = 3;
          const step = innerH / rowsCount;
          for (let r = 0; r < rowsCount; r++) {
            const ly = innerTop + (r + 0.78) * step;
            drawOps.push({
              kind: 'text',
              text: `${r + 1}.`,
              x: round2(rightX + 20 * sx),
              y: round2(ly - 4 * sy),
              size: Math.max(9, round2(17 * s)),
              color: PALETTE.accent,
              bold: true,
              align: 'left',
            });
            drawOps.push({
              kind: 'line',
              x1: round2(rightX + 52 * sx),
              y1: round2(ly),
              x2: round2(rightX + rightW - 20 * sx),
              y2: round2(ly),
              stroke: PALETTE.ruleLine,
              lineWidth: Math.max(0.8, round2(1.1 * s)),
            });
          }
        } else if (style === 'checkbox') {
          const step = Math.max(36 * sy, innerH / 8);
          for (let ly = innerTop + step * 0.78; ly < y + h - 10 * sy; ly += step) {
            drawOps.push({
              kind: 'rect',
              x: round2(rightX + 20 * sx),
              y: round2(ly - 17 * sy),
              w: round2(18 * s),
              h: round2(18 * s),
              stroke: PALETTE.tabBorder,
              lineWidth: Math.max(0.9, round2(1.3 * s)),
              radius: round2(3 * s),
            });
            drawOps.push({
              kind: 'line',
              x1: round2(rightX + 50 * sx),
              y1: round2(ly),
              x2: round2(rightX + rightW - 20 * sx),
              y2: round2(ly),
              stroke: PALETTE.ruleLine,
              lineWidth: Math.max(0.8, round2(1 * s)),
            });
          }
        } else {
          const step = 44 * sy;
          for (let ly = innerTop + step * 0.78; ly < y + h - 10 * sy; ly += step) {
            drawOps.push({
              kind: 'line',
              x1: round2(rightX + 20 * sx),
              y1: round2(ly),
              x2: round2(rightX + rightW - 20 * sx),
              y2: round2(ly),
              stroke: PALETTE.ruleLine,
              lineWidth: Math.max(0.8, round2(1 * s)),
            });
          }
        }

        regions.push({
          id,
          kind: 'section',
          date: parsed.key,
          label,
          rect: { xPt: round2(rightX), yPt: round2(y), widthPt: round2(rightW), heightPt: round2(h) },
          labelRect: { xPt: round2(rightX), yPt: round2(y), widthPt: round2(rightW), heightPt: round2(secHeadH) },
          source: 'template',
        });
      };

      drawSectionBox(`section-top-priorities-${parsed.key}`, 'TOP PRIORITIES', bodyTop, prioH, 'numbered');
      drawSectionBox(`section-to-do-${parsed.key}`, 'TO DO', bodyTop + prioH + boxGap, todoH, 'checkbox');
      drawSectionBox(
        `section-notes-${parsed.key}`,
        'NOTES',
        bodyTop + prioH + todoH + boxGap * 2,
        notesH,
        'lined',
      );
    } else {
      // Classic template: full-height NOTES card on right
      drawOps.push({
        kind: 'rect',
        x: round2(rightX),
        y: round2(bodyTop),
        w: round2(rightW),
        h: round2(bodyH),
        fill: PALETTE.cardBg,
        stroke: PALETTE.border,
        lineWidth: Math.max(1, round2(1.4 * s)),
        radius: round2(10 * s),
      });
      drawOps.push({
        kind: 'rect',
        x: round2(rightX),
        y: round2(bodyTop),
        w: round2(rightW),
        h: round2(secHeadH),
        fill: PALETTE.accentSoft,
        stroke: PALETTE.border,
        lineWidth: Math.max(0.8, round2(1 * s)),
        radius: round2(8 * s),
      });
      drawOps.push({
        kind: 'text',
        text: 'NOTES',
        x: round2(rightX + 18 * sx),
        y: round2(bodyTop + secHeadH * 0.68),
        size: Math.max(10, round2(19 * s)),
        color: PALETTE.accent,
        bold: true,
        align: 'left',
      });
      const step = 46 * sy;
      for (let ly = bodyTop + secHeadH + 42 * sy; ly < bodyTop + bodyH - 14 * sy; ly += step) {
        drawOps.push({
          kind: 'line',
          x1: round2(rightX + 20 * sx),
          y1: round2(ly),
          x2: round2(rightX + rightW - 20 * sx),
          y2: round2(ly),
          stroke: PALETTE.ruleLine,
          lineWidth: Math.max(0.8, round2(1 * s)),
        });
      }
      regions.push({
        id: `section-notes-${parsed.key}`,
        kind: 'section',
        date: parsed.key,
        label: 'NOTES',
        rect: { xPt: round2(rightX), yPt: round2(bodyTop), widthPt: round2(rightW), heightPt: round2(bodyH) },
        labelRect: { xPt: round2(rightX), yPt: round2(bodyTop), widthPt: round2(rightW), heightPt: round2(secHeadH) },
        source: 'template',
      });
    }
  }

  return {
    dateKey: parsed.key,
    pageDate: {
      kind: parsed.kind,
      date: parsed.date,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
      label: parsed.label,
      source: 'rule',
    },
    widthPt,
    heightPt,
    title: parsed.label,
    prevKey,
    nextKey,
    parentKey,
    drawOps,
    links,
    regions,
  };
}

// ---------------------------------------------------------------------------
// Blank & Paper Page Spec Builder (blank / lined / grid / dotted)

export function generatePaperPageSpec(opts: {
  template: InkPaperTemplate;
  widthPt: number;
  heightPt: number;
  lineSpacingPt?: number;
}): GeneratedPaperPageSpec {
  const widthPt = Math.max(100, opts.widthPt);
  const heightPt = Math.max(100, opts.heightPt);
  const drawOps: TemplateDrawOp[] = [
    { kind: 'rect', x: 0, y: 0, w: round2(widthPt), h: round2(heightPt), fill: '#ffffff' },
  ];

  if (opts.template === 'blank') {
    return { template: opts.template, widthPt, heightPt, drawOps };
  }

  // Scale ruling spacing gently with page width so both A4 (~595pt) and iPad (~2048pt) feel natural
  const scaleFactor = Math.max(0.8, Math.min(2.4, Math.min(widthPt, heightPt) / 595));

  if (opts.template === 'lined') {
    const step = opts.lineSpacingPt ?? round2(24 * scaleFactor);
    const topMargin = round2(Math.min(heightPt * 0.1, 64 * scaleFactor));
    const botMargin = round2(Math.min(heightPt * 0.05, 36 * scaleFactor));
    const marginX = round2(Math.min(widthPt * 0.14, 68 * scaleFactor));
    const padRight = round2(Math.min(widthPt * 0.04, 28 * scaleFactor));

    for (let y = topMargin; y <= heightPt - botMargin; y += step) {
      drawOps.push({
        kind: 'line',
        x1: round2(padRight),
        y1: round2(y),
        x2: round2(widthPt - padRight),
        y2: round2(y),
        stroke: '#dbe4f0',
        lineWidth: round2(0.9 * Math.max(1, scaleFactor * 0.7)),
      });
    }
    // Subtle vertical margin rule
    drawOps.push({
      kind: 'line',
      x1: marginX,
      y1: 0,
      x2: marginX,
      y2: round2(heightPt),
      stroke: PALETTE.marginRose,
      lineWidth: round2(1.1 * Math.max(1, scaleFactor * 0.7)),
    });
  } else if (opts.template === 'grid') {
    const step = opts.lineSpacingPt ?? round2(20 * scaleFactor);
    const margin = round2(Math.min(widthPt, heightPt) * 0.035);
    const startX = margin;
    const endX = widthPt - margin;
    const startY = margin;
    const endY = heightPt - margin;

    let colIdx = 0;
    for (let x = startX; x <= endX + 0.5; x += step, colIdx++) {
      const major = colIdx % 5 === 0;
      drawOps.push({
        kind: 'line',
        x1: round2(x),
        y1: round2(startY),
        x2: round2(x),
        y2: round2(endY),
        stroke: major ? '#cbd5e1' : '#e2e8f0',
        lineWidth: round2((major ? 1.1 : 0.7) * Math.max(1, scaleFactor * 0.65)),
      });
    }
    let rowIdx = 0;
    for (let y = startY; y <= endY + 0.5; y += step, rowIdx++) {
      const major = rowIdx % 5 === 0;
      drawOps.push({
        kind: 'line',
        x1: round2(startX),
        y1: round2(y),
        x2: round2(endX),
        y2: round2(y),
        stroke: major ? '#cbd5e1' : '#e2e8f0',
        lineWidth: round2((major ? 1.1 : 0.7) * Math.max(1, scaleFactor * 0.65)),
      });
    }
  } else if (opts.template === 'dotted') {
    const step = opts.lineSpacingPt ?? round2(20 * scaleFactor);
    const margin = round2(Math.min(widthPt, heightPt) * 0.045);
    const dotR = round2(Math.max(1.1, 1.35 * Math.sqrt(scaleFactor)));
    for (let y = margin; y <= heightPt - margin + 0.5; y += step) {
      for (let x = margin; x <= widthPt - margin + 0.5; x += step) {
        drawOps.push({
          kind: 'circle',
          cx: round2(x),
          cy: round2(y),
          r: dotR,
          fill: PALETTE.dotSlate,
        });
      }
    }
  }

  return { template: opts.template, widthPt, heightPt, drawOps };
}
