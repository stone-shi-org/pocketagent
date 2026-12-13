import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_INK_NOTEBOOK_PAGES,
  type InkNotebookDateDetectionSummary,
  type InkNotebookDateManualRule,
  type InkNotebookLayoutRegion,
  type InkNotebookPageDate,
  type InkNotebookPageKind,
  type InkNotebookRectPt,
} from '@pocketagent/protocol';

/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Planner page date detection and
 * layout region derivation for PDF-backed ink notebooks.
 *
 * - Page date detection priority:
 *   1. PDF page labels via extensible profile registry (`yc_N`, `M<m>_<yy>_1`,
 *      `W<w>_<yy>_1..8` for ProDigitalPlanner, plus ISO profiles)
 *   2. Locale-aware text layer regexes (day, week, month, year headings)
 *   3. Link graph propagation (year <-> month <-> week <-> day)
 *   4. Fallback (manual sequence rule, or optional opt-in vision callback)
 *
 * - Layout regions:
 *   - Primary: PDF internal link rects whose target page has a detected date
 *     (e.g. 365/365 day-cells on a year calendar, plus printed label bbox)
 *   - Secondary: text-layer month day grids, time slots (`06:00..22:00`), and
 *     section headings (`TO DO`, `TOP PRIORITIES`, etc.)
 *   - Deterministic from PDF + `pageDates`; cached under `dataDir` (never synced
 *     into the vault). Manual overrides in `.ink.md` frontmatter merge on top.
 */

export interface PdfPlannerTextItem {
  str: string;
  rect: InkNotebookRectPt;
}

export interface PdfPlannerLinkItem {
  targetPage: number;
  rect: InkNotebookRectPt;
}

export interface PdfPlannerPageFact {
  page: number;
  widthPt: number;
  heightPt: number;
  pageLabel: string | null;
  textItems: PdfPlannerTextItem[];
  links: PdfPlannerLinkItem[];
}

export interface PlannerPageLabelProfile {
  id: string;
  match: (label: string) => {
    kind: InkNotebookPageKind;
    date?: string;
    startDate?: string;
    endDate?: string;
    yearHint?: number;
    weekKey?: string;
  } | null;
}

// ---------------------------------------------------------------------------
// Calendar date helpers (pure UTC YYYY-MM-DD math)

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/**
 * Returns the Sunday `YYYY-MM-DD` starting Sunday-based week `week` of `year`,
 * where week 1 is the Sunday-to-Saturday week containing January 1 of `year`
 * (verified against ProDigitalPlanner2026: `W45_25_3` -> 2025-11-03 Monday,
 * `W50_26_2` -> 2026-12-06 Sunday).
 */
export function sundayOfPlannerWeek(year: number, week: number): string {
  const jan1 = new Date(Date.UTC(year, 0, 1));
  const jan1Dow = jan1.getUTCDay(); // 0 = Sun .. 6 = Sat
  const week1Sunday = new Date(Date.UTC(year, 0, 1 - jan1Dow));
  week1Sunday.setUTCDate(week1Sunday.getUTCDate() + (week - 1) * 7);
  return week1Sunday.toISOString().slice(0, 10);
}

export function isoWeekKeyFromDate(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${pad2(weekNo)}`;
}

// ---------------------------------------------------------------------------
// Priority 1: Extensible PDF Page Label Profiles

const PRO_DIGITAL_YC_RE = /^yc_(\d+)$/i;
const PRO_DIGITAL_MONTH_RE = /^M(\d{1,2})_(\d{2})_(\d+)$/i;
const PRO_DIGITAL_WEEK_RE = /^W(\d{1,2})_(\d{2})_(\d+)$/i;

export const PRO_DIGITAL_PLANNER_PROFILE: PlannerPageLabelProfile = {
  id: 'prodigitalplanner',
  match(rawLabel) {
    const label = rawLabel.trim();
    if (!label) return null;

    const yc = PRO_DIGITAL_YC_RE.exec(label);
    if (yc) {
      return { kind: 'year' };
    }

    const mm = PRO_DIGITAL_MONTH_RE.exec(label);
    if (mm?.[1] && mm[2]) {
      const month = Number(mm[1]);
      const yy = Number(mm[2]);
      if (month >= 1 && month <= 12 && yy >= 0 && yy <= 99) {
        const year = 2000 + yy;
        const dim = daysInMonth(year, month);
        return {
          kind: 'month',
          date: `${year}-${pad2(month)}`,
          startDate: formatYmd(year, month, 1),
          endDate: formatYmd(year, month, dim),
        };
      }
    }

    const ww = PRO_DIGITAL_WEEK_RE.exec(label);
    if (ww?.[1] && ww[2] && ww[3]) {
      const week = Number(ww[1]);
      const yy = Number(ww[2]);
      const slot = Number(ww[3]);
      if (week >= 1 && week <= 54 && yy >= 0 && yy <= 99) {
        const year = 2000 + yy;
        const sun = sundayOfPlannerWeek(year, week);
        const sat = addDaysYmd(sun, 6);
        const weekKey = `${year}-W${pad2(week)}`;
        if (slot === 1) {
          return {
            kind: 'week',
            date: weekKey,
            startDate: sun,
            endDate: sat,
            weekKey,
          };
        }
        if (slot >= 2 && slot <= 8) {
          const dayDate = addDaysYmd(sun, slot - 2);
          return {
            kind: 'day',
            date: dayDate,
            startDate: dayDate,
            endDate: dayDate,
            weekKey,
          };
        }
      }
    }

    return null;
  },
};

export const ISO_LABEL_PROFILE: PlannerPageLabelProfile = {
  id: 'iso-labels',
  match(rawLabel) {
    const label = rawLabel.trim();
    const dayM = /^(?:day[_:\s-])?(\d{4})-(\d{2})-(\d{2})$/i.exec(label);
    if (dayM) {
      const ymd = `${dayM[1]}-${dayM[2]}-${dayM[3]}`;
      return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd };
    }
    const wkM = /^(?:week[_:\s-])?(\d{4})-W(\d{2})$/i.exec(label);
    if (wkM) {
      const y = Number(wkM[1]);
      const w = Number(wkM[2]);
      const sun = sundayOfPlannerWeek(y, w);
      return { kind: 'week', date: `${y}-W${pad2(w)}`, startDate: sun, endDate: addDaysYmd(sun, 6) };
    }
    const moM = /^(?:month[_:\s-])?(\d{4})-(\d{2})$/i.exec(label);
    if (moM) {
      const y = Number(moM[1]);
      const m = Number(moM[2]);
      if (m >= 1 && m <= 12) {
        return {
          kind: 'month',
          date: `${y}-${pad2(m)}`,
          startDate: formatYmd(y, m, 1),
          endDate: formatYmd(y, m, daysInMonth(y, m)),
        };
      }
    }
    const yrM = /^(?:year[_:\s-])?(20\d{2})$/i.exec(label);
    if (yrM) {
      const y = yrM[1]!;
      return { kind: 'year', date: y, startDate: `${y}-01-01`, endDate: `${y}-12-31` };
    }
    return null;
  },
};

export const PLANNER_PAGE_LABEL_PROFILES: readonly PlannerPageLabelProfile[] = [
  PRO_DIGITAL_PLANNER_PROFILE,
  ISO_LABEL_PROFILE,
];

// ---------------------------------------------------------------------------
// Priority 2: Text layer regexes (locale-aware month & weekday parsing)

const MONTH_NAME_MAP: Readonly<Record<string, number>> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
  // French / Spanish / German common month names
  janvier: 1,
  enero: 1,
  januar: 1,
  fevrier: 2,
  février: 2,
  febrero: 2,
  februar: 2,
  mars: 3,
  marzo: 3,
  märz: 3,
  avril: 4,
  abril: 4,
  mai: 5,
  mayo: 5,
  juin: 6,
  junio: 6,
  juni: 6,
  juillet: 7,
  julio: 7,
  juli: 7,
  aout: 8,
  août: 8,
  agosto: 8,
  septembre: 9,
  septiembre: 9,
  octobre: 10,
  octubre: 10,
  oktober: 10,
  novembre: 11,
  noviembre: 11,
  decembre: 12,
  décembre: 12,
  diciembre: 12,
  dezember: 12,
};

const WEEKDAY_PREFIX_RE =
  /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Lundi|Mardi|Mercredi|Jeudi|Vendredi|Samedi|Dimanche|Lunes|Martes|Miércoles|Jueves|Viernes|Sábado|Domingo|Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonntag)/i;

const MONTH_NAMES_ALT = Object.keys(MONTH_NAME_MAP)
  .sort((a, b) => b.length - a.length)
  .join('|');

const DAY_HEADING_WEEKDAY_MONTH_RE = new RegExp(
  `${WEEKDAY_PREFIX_RE.source},?\\s+(${MONTH_NAMES_ALT})\\s+(\\d{1,2}),?\\s+(20\\d{2})`,
  'i',
);
const DAY_HEADING_DAY_MONTH_YEAR_RE = new RegExp(
  `(?:${WEEKDAY_PREFIX_RE.source},?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES_ALT}),?\\s+(20\\d{2})`,
  'i',
);
const DAY_HEADING_MONTH_DAY_YEAR_RE = new RegExp(
  `\\b(${MONTH_NAMES_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`,
  'i',
);
const DAY_HEADING_ZH_RE = /(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/;
const DAY_HEADING_ISO_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/;

const WEEK_HEADING_RE = /\b(?:Week|Woche|Semaine|Semana)\s+(\d{1,2})\b(?:\s*[,·\-/|]?\s*(20\d{2}))?/i;
const WEEK_HEADING_ZH_RE = /(20\d{2})\s*年?\s*第?\s*(\d{1,2})\s*周/;
const WEEK_CODE_RE = /\b(20\d{2})\s*[-·]?\s*W(\d{1,2})\b/i;

const MONTH_HEADING_RE = new RegExp(`\\b(${MONTH_NAMES_ALT})\\s+(20\\d{2})\\b`, 'i');
const MONTH_HEADING_ZH_RE = /(20\d{2})\s*年\s*(\d{1,2})\s*月(?!\s*\d{1,2}\s*日)/;

const YEAR_HEADING_RE = /\b(20\d{2})\s+(?:Calendar|Year(?:ly)?(?:\s+Overview|\s+View)?|Overview|Planner)\b/i;
const YEAR_HEADING_REV_RE = /\b(?:Calendar|Year(?:ly)?(?:\s+Overview|\s+View)?|Overview)\s+(20\d{2})\b/i;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/**
 * Parses a page's combined text layer items (sorted top-to-bottom, left-to-right)
 * for day, week, month, or year headings.
 */
export function detectPageDateFromTextItems(
  textItems: readonly PdfPlannerTextItem[],
): InkNotebookPageDate | null {
  if (textItems.length === 0) return null;

  // Focus primarily on top-of-page items + full joined lines
  const sorted = [...textItems].sort((a, b) => {
    const dy = a.rect.yPt - b.rect.yPt;
    return Math.abs(dy) > 4 ? dy : a.rect.xPt - b.rect.xPt;
  });

  // Group items on close y coordinates into visual lines
  const lines: string[] = [];
  let curLineY = Number.NEGATIVE_INFINITY;
  let curParts: string[] = [];
  for (const item of sorted) {
    const t = item.str.trim();
    if (!t) continue;
    if (Math.abs(item.rect.yPt - curLineY) > 8) {
      if (curParts.length > 0) lines.push(curParts.join(' '));
      curLineY = item.rect.yPt;
      curParts = [t];
    } else {
      curParts.push(t);
    }
  }
  if (curParts.length > 0) lines.push(curParts.join(' '));

  const fullText = lines.join('\n');
  const headText = lines.slice(0, 12).join('\n');

  // Check if the page looks like a year view (many month names or explicit year calendar heading)
  const monthHits = new Set<number>();
  for (const line of lines) {
    for (const key of Object.keys(MONTH_NAME_MAP)) {
      if (new RegExp(`\\b${key}\\b`, 'i').test(line)) {
        monthHits.add(MONTH_NAME_MAP[key]!);
      }
    }
  }
  const yrHead = YEAR_HEADING_RE.exec(headText) ?? YEAR_HEADING_REV_RE.exec(headText);
  if (yrHead?.[1] && monthHits.size >= 4) {
    const y = yrHead[1];
    return { kind: 'year', date: y, startDate: `${y}-01-01`, endDate: `${y}-12-31`, source: 'text' };
  }

  // Day headings (require top lines or weekday prefix so stray mentions in notes don't override)
  for (const text of [headText, fullText]) {
    const m1 = DAY_HEADING_WEEKDAY_MONTH_RE.exec(text);
    if (m1?.[1] && m1[2] && m1[3]) {
      const month = MONTH_NAME_MAP[m1[1].toLowerCase()];
      const day = Number(m1[2]);
      const year = Number(m1[3]);
      if (month && isValidCalendarDate(year, month, day)) {
        const ymd = formatYmd(year, month, day);
        return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'text' };
      }
    }
    const m2 = DAY_HEADING_DAY_MONTH_YEAR_RE.exec(text);
    if (m2?.[1] && m2[2] && m2[3]) {
      const day = Number(m2[1]);
      const month = MONTH_NAME_MAP[m2[2].toLowerCase()];
      const year = Number(m2[3]);
      if (month && isValidCalendarDate(year, month, day)) {
        const ymd = formatYmd(year, month, day);
        return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'text' };
      }
    }
    const mZh = DAY_HEADING_ZH_RE.exec(text);
    if (mZh?.[1] && mZh[2] && mZh[3]) {
      const year = Number(mZh[1]);
      const month = Number(mZh[2]);
      const day = Number(mZh[3]);
      if (isValidCalendarDate(year, month, day)) {
        const ymd = formatYmd(year, month, day);
        return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'text' };
      }
    }
  }

  // Month-Day-Year or ISO in header region only (avoid matching random body dates on year/month pages)
  if (monthHits.size < 4) {
    const m3 = DAY_HEADING_MONTH_DAY_YEAR_RE.exec(headText);
    if (m3?.[1] && m3[2] && m3[3]) {
      const month = MONTH_NAME_MAP[m3[1].toLowerCase()];
      const day = Number(m3[2]);
      const year = Number(m3[3]);
      if (month && isValidCalendarDate(year, month, day)) {
        const ymd = formatYmd(year, month, day);
        return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'text' };
      }
    }
    const mIso = DAY_HEADING_ISO_RE.exec(headText);
    if (mIso?.[1] && mIso[2] && mIso[3]) {
      const year = Number(mIso[1]);
      const month = Number(mIso[2]);
      const day = Number(mIso[3]);
      if (isValidCalendarDate(year, month, day)) {
        const ymd = formatYmd(year, month, day);
        return { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'text' };
      }
    }
  }

  // Week headings
  const wkCode = WEEK_CODE_RE.exec(headText);
  if (wkCode?.[1] && wkCode[2]) {
    const year = Number(wkCode[1]);
    const week = Number(wkCode[2]);
    if (week >= 1 && week <= 53) {
      const sun = sundayOfPlannerWeek(year, week);
      return {
        kind: 'week',
        date: `${year}-W${pad2(week)}`,
        startDate: sun,
        endDate: addDaysYmd(sun, 6),
        source: 'text',
      };
    }
  }
  const wkZh = WEEK_HEADING_ZH_RE.exec(headText);
  if (wkZh?.[1] && wkZh[2]) {
    const year = Number(wkZh[1]);
    const week = Number(wkZh[2]);
    if (week >= 1 && week <= 53) {
      const sun = sundayOfPlannerWeek(year, week);
      return {
        kind: 'week',
        date: `${year}-W${pad2(week)}`,
        startDate: sun,
        endDate: addDaysYmd(sun, 6),
        source: 'text',
      };
    }
  }
  const wk = WEEK_HEADING_RE.exec(headText);
  if (wk?.[1]) {
    const week = Number(wk[1]);
    let year = wk[2] ? Number(wk[2]) : null;
    if (!year) {
      const yrFallback = /\b(20\d{2})\b/.exec(headText);
      if (yrFallback?.[1]) year = Number(yrFallback[1]);
    }
    if (year && week >= 1 && week <= 53) {
      const sun = sundayOfPlannerWeek(year, week);
      return {
        kind: 'week',
        date: `${year}-W${pad2(week)}`,
        startDate: sun,
        endDate: addDaysYmd(sun, 6),
        source: 'text',
      };
    }
  }

  // Month headings (only when not a year overview with many months)
  if (monthHits.size <= 3) {
    const mo = MONTH_HEADING_RE.exec(headText);
    if (mo?.[1] && mo[2]) {
      const month = MONTH_NAME_MAP[mo[1].toLowerCase()];
      const year = Number(mo[2]);
      if (month) {
        return {
          kind: 'month',
          date: `${year}-${pad2(month)}`,
          startDate: formatYmd(year, month, 1),
          endDate: formatYmd(year, month, daysInMonth(year, month)),
          source: 'text',
        };
      }
    }
    const moZh = MONTH_HEADING_ZH_RE.exec(headText);
    if (moZh?.[1] && moZh[2]) {
      const year = Number(moZh[1]);
      const month = Number(moZh[2]);
      if (month >= 1 && month <= 12) {
        return {
          kind: 'month',
          date: `${year}-${pad2(month)}`,
          startDate: formatYmd(year, month, 1),
          endDate: formatYmd(year, month, daysInMonth(year, month)),
          source: 'text',
        };
      }
    }
  }

  if (yrHead?.[1]) {
    const y = yrHead[1];
    return { kind: 'year', date: y, startDate: `${y}-01-01`, endDate: `${y}-12-31`, source: 'text' };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Combined 4-stage date detector

export function summarizePageDates(
  totalPages: number,
  pageDates: Record<string, InkNotebookPageDate>,
  profileId: string | null,
  confirmed?: boolean,
): InkNotebookDateDetectionSummary {
  let dayPages = 0;
  let weekPages = 0;
  let monthPages = 0;
  let yearPages = 0;
  let otherPages = 0;
  let detectedCount = 0;

  for (let p = 1; p <= totalPages; p++) {
    const entry = pageDates[String(p)];
    if (!entry) {
      otherPages += 1;
      continue;
    }
    if (entry.kind === 'day') dayPages += 1;
    else if (entry.kind === 'week') weekPages += 1;
    else if (entry.kind === 'month') monthPages += 1;
    else if (entry.kind === 'year') yearPages += 1;
    else otherPages += 1;
    if (entry.kind !== 'other' && entry.date) detectedCount += 1;
  }

  const parts: string[] = [];
  if (dayPages > 0) parts.push(`${dayPages} day ${dayPages === 1 ? 'page' : 'pages'}`);
  if (weekPages > 0) parts.push(`${weekPages} ${weekPages === 1 ? 'week' : 'weeks'}`);
  if (monthPages > 0) parts.push(`${monthPages} ${monthPages === 1 ? 'month' : 'months'}`);
  if (yearPages > 0) parts.push(`${yearPages} year ${yearPages === 1 ? 'view' : 'views'}`);

  const message =
    parts.length > 0
      ? `Found ${parts.join(', ')} — looks right?`
      : `No planner dates detected across ${totalPages} pages — you can apply a manual rule or set dates per page.`;

  return {
    totalPages,
    dayPages,
    weekPages,
    monthPages,
    yearPages,
    otherPages,
    detectedCount,
    profileId,
    message,
    ...(confirmed !== undefined ? { confirmed } : {}),
  };
}

/**
 * Runs the 4-priority date detection pipeline over PDF facts:
 * 1. Page labels (`PLANNER_PAGE_LABEL_PROFILES`)
 * 2. Text layer (`detectPageDateFromTextItems`)
 * 3. Link graph propagation (year/month/week/day relationships)
 * 4. Optional fallback (`manualRule`, preserving manual entries unless `overwriteManual`)
 */
export function detectPlannerPageDates(
  facts: readonly PdfPlannerPageFact[],
  opts?: {
    existingPageDates?: Record<string, InkNotebookPageDate>;
    overwriteManual?: boolean;
    manualRule?: InkNotebookDateManualRule;
    profiles?: readonly PlannerPageLabelProfile[];
  },
): {
  pageDates: Record<string, InkNotebookPageDate>;
  profileId: string | null;
  summary: InkNotebookDateDetectionSummary;
} {
  const totalPages = facts.length;
  const profiles = opts?.profiles ?? PLANNER_PAGE_LABEL_PROFILES;
  const pageDates: Record<string, InkNotebookPageDate> = {};

  // Preserve manual edits unless overwriteManual is true
  if (opts?.existingPageDates && !opts.overwriteManual) {
    for (const [k, v] of Object.entries(opts.existingPageDates)) {
      if (v.source === 'manual') {
        pageDates[k] = v;
      }
    }
  }

  // Priority 1: PDF page labels (choose profile with most matches across document)
  let bestProfile: PlannerPageLabelProfile | null = null;
  let bestMatchCount = 0;
  for (const profile of profiles) {
    let matches = 0;
    for (const f of facts) {
      if (f.pageLabel && profile.match(f.pageLabel)) matches += 1;
    }
    if (matches > bestMatchCount) {
      bestMatchCount = matches;
      bestProfile = profile;
    }
  }

  if (bestProfile && bestMatchCount > 0) {
    for (const f of facts) {
      const key = String(f.page);
      if (pageDates[key]?.source === 'manual') continue;
      if (!f.pageLabel) continue;
      const m = bestProfile.match(f.pageLabel);
      if (!m) continue;
      pageDates[key] = {
        kind: m.kind,
        ...(m.date ? { date: m.date } : {}),
        ...(m.startDate ? { startDate: m.startDate } : {}),
        ...(m.endDate ? { endDate: m.endDate } : {}),
        label: f.pageLabel,
        source: 'label',
      };
    }
  }

  // Priority 2: Text layer (fills undated pages AND enriches year views lacking year digits)
  for (const f of facts) {
    const key = String(f.page);
    const existing = pageDates[key];
    if (existing?.source === 'manual') continue;
    if (existing && existing.date) continue;

    const textDate = detectPageDateFromTextItems(f.textItems);
    if (!textDate) continue;

    if (existing && existing.kind === 'year' && !existing.date) {
      // Label said `yc_N` (year view); text layer supplies the exact year or let link graph confirm
      if (textDate.kind === 'year' && textDate.date) {
        pageDates[key] = {
          ...existing,
          date: textDate.date,
          startDate: `${textDate.date}-01-01`,
          endDate: `${textDate.date}-12-31`,
        };
      } else if (textDate.date && /^\d{4}/.test(textDate.date)) {
        const y = textDate.date.slice(0, 4);
        pageDates[key] = {
          ...existing,
          date: y,
          startDate: `${y}-01-01`,
          endDate: `${y}-12-31`,
        };
      }
      continue;
    }

    if (!existing) {
      pageDates[key] = {
        ...textDate,
        ...(f.pageLabel ? { label: f.pageLabel } : {}),
      };
    }
  }

  // Priority 3: Link graph propagation (up to 3 passes)
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const f of facts) {
      const key = String(f.page);
      const cur = pageDates[key];
      if (cur?.source === 'manual') continue;

      // 3a. Year page lacking year -> count target day/month page years
      if (cur && cur.kind === 'year' && !cur.date && f.links.length > 0) {
        const yearCounts = new Map<string, number>();
        for (const lnk of f.links) {
          const target = pageDates[String(lnk.targetPage)];
          if (target?.date && /^\d{4}/.test(target.date)) {
            const yr = target.date.slice(0, 4);
            yearCounts.set(yr, (yearCounts.get(yr) ?? 0) + 1);
          }
        }
        let topYear: string | null = null;
        let topCount = 0;
        for (const [yr, count] of yearCounts) {
          if (count > topCount) {
            topCount = count;
            topYear = yr;
          }
        }
        if (topYear) {
          pageDates[key] = {
            ...cur,
            date: topYear,
            startDate: `${topYear}-01-01`,
            endDate: `${topYear}-12-31`,
            source: cur.source ?? 'link',
          };
          changed = true;
        }
      }

      // 3b. Undated page with links -> infer year/month/week from target day pages
      if (!cur && f.links.length > 0) {
        const linkedDays: string[] = [];
        for (const lnk of f.links) {
          const target = pageDates[String(lnk.targetPage)];
          if (target?.kind === 'day' && target.date && /^\d{4}-\d{2}-\d{2}$/.test(target.date)) {
            linkedDays.push(target.date);
          }
        }
        const uniqueDays = [...new Set(linkedDays)].sort();
        if (uniqueDays.length >= 200) {
          // Year calendar linking to hundreds of day pages
          const yrCounts = new Map<string, number>();
          for (const d of uniqueDays) {
            const yr = d.slice(0, 4);
            yrCounts.set(yr, (yrCounts.get(yr) ?? 0) + 1);
          }
          const topYr = [...yrCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
          if (topYr) {
            pageDates[key] = {
              kind: 'year',
              date: topYr,
              startDate: `${topYr}-01-01`,
              endDate: `${topYr}-12-31`,
              ...(f.pageLabel ? { label: f.pageLabel } : {}),
              source: 'link',
            };
            changed = true;
          }
        } else if (uniqueDays.length >= 20 && uniqueDays.length <= 35) {
          // Month page linking to day pages of a month
          const moCounts = new Map<string, number>();
          for (const d of uniqueDays) {
            const ym = d.slice(0, 7);
            moCounts.set(ym, (moCounts.get(ym) ?? 0) + 1);
          }
          const topMo = [...moCounts.entries()].sort((a, b) => b[1] - a[1])[0];
          if (topMo && topMo[1] >= 18) {
            const [yStr, mStr] = topMo[0].split('-');
            const y = Number(yStr);
            const m = Number(mStr);
            pageDates[key] = {
              kind: 'month',
              date: topMo[0],
              startDate: formatYmd(y, m, 1),
              endDate: formatYmd(y, m, daysInMonth(y, m)),
              ...(f.pageLabel ? { label: f.pageLabel } : {}),
              source: 'link',
            };
            changed = true;
          }
        } else if (uniqueDays.length >= 5 && uniqueDays.length <= 7) {
          // Week page linking to 5..7 consecutive day pages
          const first = uniqueDays[0]!;
          const last = uniqueDays[uniqueDays.length - 1]!;
          const spanDays = Math.round(
            (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000,
          );
          if (spanDays >= 4 && spanDays <= 6) {
            pageDates[key] = {
              kind: 'week',
              date: isoWeekKeyFromDate(first),
              startDate: first,
              endDate: last,
              ...(f.pageLabel ? { label: f.pageLabel } : {}),
              source: 'link',
            };
            changed = true;
          }
        }
      }

      // 3c. Week page with startDate/endDate -> propagate dates to undated target day pages in a 7-link row
      const curAfter = pageDates[key];
      if (curAfter?.kind === 'week' && curAfter.startDate && curAfter.endDate) {
        const undatedTargets = f.links.filter((l) => !pageDates[String(l.targetPage)]);
        if (undatedTargets.length > 0 && f.links.length >= 7) {
          // Check if there is a clean horizontal/vertical group of 7 links whose targetPages are distinct
          const seenTargets = new Set<number>();
          const distinctLinks: PdfPlannerLinkItem[] = [];
          for (const lnk of f.links) {
            if (!seenTargets.has(lnk.targetPage) && lnk.targetPage !== f.page) {
              seenTargets.add(lnk.targetPage);
              distinctLinks.push(lnk);
            }
          }
          // Look for 7 consecutive page numbers (common in planners: week overview followed by 7 day pages)
          for (let i = 0; i <= distinctLinks.length - 7; i++) {
            const slice = distinctLinks.slice(i, i + 7);
            const sortedByPage = [...slice].sort((a, b) => a.targetPage - b.targetPage);
            const isSequential = sortedByPage.every(
              (item, idx) => idx === 0 || item.targetPage === sortedByPage[idx - 1]!.targetPage + 1,
            );
            if (isSequential) {
              for (let dIdx = 0; dIdx < 7; dIdx++) {
                const tKey = String(sortedByPage[dIdx]!.targetPage);
                if (!pageDates[tKey]) {
                  const dDate = addDaysYmd(curAfter.startDate, dIdx);
                  if (dDate <= curAfter.endDate) {
                    pageDates[tKey] = {
                      kind: 'day',
                      date: dDate,
                      startDate: dDate,
                      endDate: dDate,
                      source: 'link',
                    };
                    changed = true;
                  }
                }
              }
              break;
            }
          }
        }
      }
    }
    if (!changed) break;
  }

  // Priority 4: Optional manual sequence rule fallback
  if (opts?.manualRule) {
    const rule = opts.manualRule;
    const count = rule.count ?? Math.max(0, totalPages - rule.startPage + 1);
    for (let i = 0; i < count; i++) {
      const pageNum = rule.startPage + i;
      if (pageNum > totalPages) break;
      const key = String(pageNum);
      if (pageDates[key]?.source === 'manual') continue;

      if (rule.unit === 'day') {
        const ymd = addDaysYmd(rule.startDate, i);
        pageDates[key] = { kind: 'day', date: ymd, startDate: ymd, endDate: ymd, source: 'rule' };
      } else if (rule.unit === 'week') {
        const start = addDaysYmd(rule.startDate, i * 7);
        const end = addDaysYmd(start, 6);
        pageDates[key] = {
          kind: 'week',
          date: isoWeekKeyFromDate(start),
          startDate: start,
          endDate: end,
          source: 'rule',
        };
      } else {
        const [sy, sm] = rule.startDate.split('-').map(Number);
        const totalMonths = sy! * 12 + (sm! - 1) + i;
        const y = Math.floor(totalMonths / 12);
        const m = (totalMonths % 12) + 1;
        pageDates[key] = {
          kind: 'month',
          date: `${y}-${pad2(m)}`,
          startDate: formatYmd(y, m, 1),
          endDate: formatYmd(y, m, daysInMonth(y, m)),
          source: 'rule',
        };
      }
    }
  }

  const profileId = bestProfile?.id ?? null;
  return {
    pageDates,
    profileId,
    summary: summarizePageDates(totalPages, pageDates, profileId),
  };
}

// ---------------------------------------------------------------------------
// Section B: Layout region derivation

function findLabelRectInside(
  cellRect: InkNotebookRectPt,
  textItems: readonly PdfPlannerTextItem[],
  expectedTokens: readonly string[],
): InkNotebookRectPt | undefined {
  const pad = 2;
  const minX = cellRect.xPt - pad;
  const maxX = cellRect.xPt + cellRect.widthPt + pad;
  const minY = cellRect.yPt - pad;
  const maxY = cellRect.yPt + cellRect.heightPt + pad;

  const tokenSet = new Set(expectedTokens.map((t) => t.trim().toLowerCase()).filter(Boolean));
  let best: InkNotebookRectPt | undefined;
  let fallback: InkNotebookRectPt | undefined;

  for (const item of textItems) {
    const trimmed = item.str.trim();
    if (!trimmed) continue;
    const cx = item.rect.xPt + item.rect.widthPt / 2;
    const cy = item.rect.yPt + item.rect.heightPt / 2;
    if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue;

    if (!fallback) fallback = item.rect;
    if (tokenSet.has(trimmed.toLowerCase())) {
      best = item.rect;
      break;
    }
    // Check if cell text contains the day number as a standalone token
    for (const tok of tokenSet) {
      if (/^\d{1,2}$/.test(tok) && new RegExp(`(?:^|\\D)${tok}(?:$|\\D)`).test(trimmed)) {
        best = item.rect;
        break;
      }
    }
    if (best) break;
  }

  return best ?? fallback;
}

const TIME_LABEL_RE = /^([01]?\d|2[0-3]):(00|30)(?:\s*(am|pm))?$|^([1-9]|1[0-2])\s*(am|pm)$/i;
const SECTION_HEADING_KEYWORDS = new Set([
  'TO DO',
  'TODO',
  'TOP PRIORITIES',
  'PRIORITIES',
  'NOTES',
  'SCHEDULE',
  'GOALS',
  'HABITS',
  'APPOINTMENTS',
  'MEALS',
  'GRATITUDE',
  'FOCUS',
  'REMINDERS',
  'DAILY FOCUS',
  'THIS WEEK',
]);

function normalizeTimeLabel(raw: string): string | null {
  const m = TIME_LABEL_RE.exec(raw.trim());
  if (!m) return null;
  if (m[1] !== undefined) {
    let h = Number(m[1]);
    const min = m[2] ?? '00';
    const mer = m[3]?.toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    return `${pad2(h)}:${min}`;
  }
  if (m[4] !== undefined && m[5]) {
    let h = Number(m[4]);
    const mer = m[5].toLowerCase();
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
    return `${pad2(h)}:00`;
  }
  return null;
}

/**
 * Derives deterministic layout regions (`day-cell`, `week-row`, `month-block`,
 * `time-slot`, `section`) for one page from PDF links + text layer, then
 * merges any manual overrides.
 */
export function deriveRegionsForPage(
  fact: PdfPlannerPageFact,
  pageDates: Record<string, InkNotebookPageDate>,
  manualOverride?: readonly InkNotebookLayoutRegion[],
): InkNotebookLayoutRegion[] {
  const pageDate = pageDates[String(fact.page)] ?? null;
  const regions: InkNotebookLayoutRegion[] = [];
  const seenKeys = new Set<string>();

  // 1. Primary source: Link rects pointing to dated pages
  let linkSeq = 0;
  for (const lnk of fact.links) {
    const targetMeta = pageDates[String(lnk.targetPage)];
    if (!targetMeta || !targetMeta.date) continue;

    if (targetMeta.kind === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(targetMeta.date)) {
      const dayNum = String(Number(targetMeta.date.slice(8, 10)));
      const dayPadded = targetMeta.date.slice(8, 10);
      const labelRect = findLabelRectInside(lnk.rect, fact.textItems, [dayNum, dayPadded]);
      const dedupKey = `day-cell:${targetMeta.date}:${Math.round(lnk.rect.xPt)}:${Math.round(lnk.rect.yPt)}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      regions.push({
        id: `r-${fact.page}-day-${targetMeta.date}-${linkSeq++}`,
        kind: 'day-cell',
        date: targetMeta.date,
        label: dayNum,
        rect: lnk.rect,
        ...(labelRect ? { labelRect } : {}),
        source: 'link',
      });
    } else if (targetMeta.kind === 'week' && lnk.rect.widthPt >= 16 && lnk.rect.heightPt >= 12) {
      const dedupKey = `week-row:${targetMeta.date}:${Math.round(lnk.rect.xPt)}:${Math.round(lnk.rect.yPt)}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      regions.push({
        id: `r-${fact.page}-week-${targetMeta.date}-${linkSeq++}`,
        kind: 'week-row',
        date: targetMeta.date,
        rect: lnk.rect,
        source: 'link',
      });
    } else if (targetMeta.kind === 'month' && lnk.rect.widthPt >= 60 && lnk.rect.heightPt >= 50) {
      const dedupKey = `month-block:${targetMeta.date}:${Math.round(lnk.rect.xPt)}:${Math.round(lnk.rect.yPt)}`;
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
      regions.push({
        id: `r-${fact.page}-month-${targetMeta.date}-${linkSeq++}`,
        kind: 'month-block',
        date: targetMeta.date,
        rect: lnk.rect,
        source: 'link',
      });
    }
  }

  // 2. Secondary source: Text layer
  // 2a. Month grid day numbers when link rects didn't already populate day-cells
  const dayCellCount = regions.filter((r) => r.kind === 'day-cell').length;
  if (pageDate?.kind === 'month' && pageDate.date && /^\d{4}-\d{2}$/.test(pageDate.date) && dayCellCount < 20) {
    const [yStr, mStr] = pageDate.date.split('-');
    const year = Number(yStr);
    const month = Number(mStr);
    const dim = daysInMonth(year, month);

    const numCandidates: Array<{ day: number; item: PdfPlannerTextItem }> = [];
    for (const item of fact.textItems) {
      const t = item.str.trim();
      if (!/^\d{1,2}$/.test(t)) continue;
      const n = Number(t);
      if (n >= 1 && n <= dim && item.rect.yPt > fact.heightPt * 0.12) {
        numCandidates.push({ day: n, item });
      }
    }

    // Estimate cell dimensions from distinct x/y clusters if >= 14 day numbers found
    if (numCandidates.length >= 14) {
      const cellW = Math.max(36, Math.min(fact.widthPt / 7, fact.widthPt * 0.13));
      const cellH = Math.max(32, Math.min(fact.heightPt / 6, fact.heightPt * 0.14));
      const usedDays = new Set<number>();
      for (const c of numCandidates) {
        if (usedDays.has(c.day)) continue;
        usedDays.add(c.day);
        const ymd = formatYmd(year, month, c.day);
        if (regions.some((r) => r.kind === 'day-cell' && r.date === ymd)) continue;
        regions.push({
          id: `r-${fact.page}-textday-${ymd}`,
          kind: 'day-cell',
          date: ymd,
          label: String(c.day),
          rect: {
            xPt: Math.max(0, c.item.rect.xPt - 4),
            yPt: Math.max(0, c.item.rect.yPt - 4),
            widthPt: Math.min(fact.widthPt - Math.max(0, c.item.rect.xPt - 4), cellW),
            heightPt: Math.min(fact.heightPt - Math.max(0, c.item.rect.yPt - 4), cellH),
          },
          labelRect: c.item.rect,
          source: 'text',
        });
      }
    }
  }

  // 2b. Time slots (`06:00`..`22:00`, etc.)
  const timeItems: Array<{ time: string; item: PdfPlannerTextItem }> = [];
  for (const item of fact.textItems) {
    const normalizedTime = normalizeTimeLabel(item.str);
    if (normalizedTime) {
      timeItems.push({ time: normalizedTime, item });
    }
  }
  if (timeItems.length >= 3) {
    timeItems.sort((a, b) => a.item.rect.yPt - b.item.rect.yPt);
    const diffs: number[] = [];
    for (let i = 1; i < timeItems.length; i++) {
      const dy = timeItems[i]!.item.rect.yPt - timeItems[i - 1]!.item.rect.yPt;
      if (dy > 8 && dy < 120) diffs.push(dy);
    }
    diffs.sort((a, b) => a - b);
    const defaultRowH = diffs.length > 0 ? diffs[Math.floor(diffs.length / 2)]! : 32;

    for (let i = 0; i < timeItems.length; i++) {
      const cur = timeItems[i]!;
      const next = timeItems[i + 1];
      const dy = next ? next.item.rect.yPt - cur.item.rect.yPt : defaultRowH;
      const rowH = dy > 8 && dy <= defaultRowH * 1.8 ? dy : defaultRowH;
      const slotW = Math.max(80, Math.min(fact.widthPt * 0.45, fact.widthPt - cur.item.rect.xPt - 24));
      regions.push({
        id: `r-${fact.page}-time-${cur.time}-${i}`,
        kind: 'time-slot',
        ...(pageDate?.kind === 'day' && pageDate.date ? { date: pageDate.date } : {}),
        time: cur.time,
        label: cur.item.str.trim(),
        rect: {
          xPt: cur.item.rect.xPt,
          yPt: Math.max(0, cur.item.rect.yPt - 2),
          widthPt: slotW,
          heightPt: Math.max(12, rowH),
        },
        labelRect: cur.item.rect,
        source: 'text',
      });
    }
  }

  // 2c. Printed sections (`TO DO`, `TOP PRIORITIES`, `NOTES`, etc.)
  let secSeq = 0;
  for (const item of fact.textItems) {
    const clean = item.str.trim().replace(/[:]+$/, '').trim();
    if (!clean || clean.length < 3 || clean.length > 40) continue;
    const upper = clean.toUpperCase();
    if (!SECTION_HEADING_KEYWORDS.has(upper)) continue;
    const secW = Math.max(100, Math.min(fact.widthPt * 0.42, fact.widthPt - item.rect.xPt - 20));
    const secH = Math.max(60, Math.min(fact.heightPt * 0.35, fact.heightPt - item.rect.yPt - 20));
    regions.push({
      id: `r-${fact.page}-section-${secSeq++}`,
      kind: 'section',
      ...(pageDate?.date ? { date: pageDate.date } : {}),
      label: clean,
      rect: {
        xPt: item.rect.xPt,
        yPt: item.rect.yPt,
        widthPt: secW,
        heightPt: secH,
      },
      labelRect: item.rect,
      source: 'text',
    });
  }

  // 3. Apply manual frontmatter overrides (if any for this page)
  if (manualOverride && manualOverride.length > 0) {
    const overrideIds = new Set(manualOverride.map((r) => r.id));
    const kept = regions.filter((r) => !overrideIds.has(r.id));
    return [...kept, ...manualOverride];
  }

  return regions;
}

/**
 * Derives regions for every page in `facts` in one pass.
 */
export function deriveAllPlannerLayoutRegions(
  facts: readonly PdfPlannerPageFact[],
  pageDates: Record<string, InkNotebookPageDate>,
  regionOverrides?: Record<string, InkNotebookLayoutRegion[]>,
): Record<string, InkNotebookLayoutRegion[]> {
  const out: Record<string, InkNotebookLayoutRegion[]> = {};
  for (const fact of facts) {
    const key = String(fact.page);
    const regions = deriveRegionsForPage(fact, pageDates, regionOverrides?.[key]);
    if (regions.length > 0) {
      out[key] = regions;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// PDF fact extraction via `unpdf` (single pass, memoized destinations)

function convertUserRectToTopLeftPt(
  rect: readonly number[],
  viewport: { convertToViewportPoint?: (x: number, y: number) => number[]; height: number },
): InkNotebookRectPt | null {
  if (rect.length < 4) return null;
  const [r0, r1, r2, r3] = rect;
  if (
    r0 === undefined ||
    r1 === undefined ||
    r2 === undefined ||
    r3 === undefined ||
    !Number.isFinite(r0) ||
    !Number.isFinite(r1) ||
    !Number.isFinite(r2) ||
    !Number.isFinite(r3)
  ) {
    return null;
  }
  let minX: number;
  let maxX: number;
  let minY: number;
  let maxY: number;
  if (typeof viewport.convertToViewportPoint === 'function') {
    const p1 = viewport.convertToViewportPoint(r0, r1);
    const p2 = viewport.convertToViewportPoint(r2, r1);
    const p3 = viewport.convertToViewportPoint(r2, r3);
    const p4 = viewport.convertToViewportPoint(r0, r3);
    minX = Math.min(p1[0]!, p2[0]!, p3[0]!, p4[0]!);
    maxX = Math.max(p1[0]!, p2[0]!, p3[0]!, p4[0]!);
    minY = Math.min(p1[1]!, p2[1]!, p3[1]!, p4[1]!);
    maxY = Math.max(p1[1]!, p2[1]!, p3[1]!, p4[1]!);
  } else {
    minX = Math.min(r0, r2);
    maxX = Math.max(r0, r2);
    minY = viewport.height - Math.max(r1, r3);
    maxY = viewport.height - Math.min(r1, r3);
  }
  const widthPt = maxX - minX;
  const heightPt = maxY - minY;
  if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0.5 || heightPt <= 0.5) {
    return null;
  }
  return { xPt: minX, yPt: minY, widthPt, heightPt };
}

export async function extractPdfPlannerFacts(pdfBytes: Uint8Array): Promise<PdfPlannerPageFact[]> {
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(pdfBytes), {
    disableFontFace: true,
    enableXfa: false,
    useSystemFonts: false,
    stopAtErrors: false,
  });

  try {
    const numPages = Math.min(doc.numPages, MAX_INK_NOTEBOOK_PAGES);
    const labelsRaw = await doc.getPageLabels().catch(() => null);
    const namedDestCache = new Map<string, number | null>();
    const refCache = new Map<string, number | null>();

    const resolveDestArray = async (dest: readonly unknown[]): Promise<number | null> => {
      const first = dest[0];
      if (typeof first === 'number' && Number.isInteger(first)) {
        const oneBased = first + 1;
        return oneBased >= 1 && oneBased <= numPages ? oneBased : null;
      }
      if (first && typeof first === 'object' && 'num' in first && 'gen' in first) {
        const ref = first as { num: number; gen: number };
        const key = `${ref.num}:${ref.gen}`;
        if (refCache.has(key)) return refCache.get(key) ?? null;
        try {
          const idx = await doc.getPageIndex(ref);
          const oneBased = Number.isInteger(idx) && idx >= 0 && idx < numPages ? idx + 1 : null;
          refCache.set(key, oneBased);
          return oneBased;
        } catch {
          refCache.set(key, null);
          return null;
        }
      }
      return null;
    };

    const resolveDest = async (dest: string | readonly unknown[]): Promise<number | null> => {
      if (typeof dest === 'string') {
        if (namedDestCache.has(dest)) return namedDestCache.get(dest) ?? null;
        try {
          const explicit = await doc.getDestination(dest);
          const page = Array.isArray(explicit) ? await resolveDestArray(explicit) : null;
          namedDestCache.set(dest, page);
          return page;
        } catch {
          namedDestCache.set(dest, null);
          return null;
        }
      }
      if (Array.isArray(dest)) return resolveDestArray(dest);
      return null;
    };

    const facts: PdfPlannerPageFact[] = [];
    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      try {
        const vp = page.getViewport({ scale: 1 });
        const pageLabel =
          Array.isArray(labelsRaw) && typeof labelsRaw[pageNum - 1] === 'string' && labelsRaw[pageNum - 1]!.trim()
            ? labelsRaw[pageNum - 1]!.trim()
            : null;

        const textItems: PdfPlannerTextItem[] = [];
        try {
          const tc = await page.getTextContent();
          for (const rawItem of tc.items) {
            if (!rawItem || typeof rawItem !== 'object' || !('str' in rawItem)) continue;
            const item = rawItem as { str: string; transform?: number[]; width?: number; height?: number };
            if (!item.str || !item.str.trim()) continue;
            const tr = item.transform;
            if (!Array.isArray(tr) || tr.length < 6) {
              textItems.push({ str: item.str, rect: { xPt: 0, yPt: 0, widthPt: 10, heightPt: 10 } });
              continue;
            }
            const x = tr[4] ?? 0;
            const y = tr[5] ?? 0;
            const fontH = Math.max(4, Math.hypot(tr[2] ?? 0, tr[3] ?? 0) || item.height || 10);
            const itemW = Math.max(2, item.width ?? fontH * item.str.length * 0.5);
            const pt = vp.convertToViewportPoint(x, y);
            const topY = Math.max(0, (pt[1] ?? 0) - fontH * 0.85);
            textItems.push({
              str: item.str,
              rect: {
                xPt: Math.max(0, pt[0] ?? 0),
                yPt: topY,
                widthPt: itemW,
                heightPt: fontH,
              },
            });
          }
        } catch {
          // Ignore malformed text streams on individual pages
        }

        const links: PdfPlannerLinkItem[] = [];
        try {
          const anns = await page.getAnnotations({ intent: 'display' });
          for (const raw of anns) {
            if (!raw || typeof raw !== 'object') continue;
            const ann = raw as { subtype?: string; rect?: number[]; dest?: string | unknown[]; action?: string };
            if (ann.subtype !== 'Link' || !Array.isArray(ann.rect)) continue;
            const rect = convertUserRectToTopLeftPt(ann.rect, vp);
            if (!rect) continue;
            let targetPage: number | null = null;
            if (ann.dest) {
              targetPage = await resolveDest(ann.dest);
            } else if (typeof ann.action === 'string') {
              if (ann.action === 'NextPage') targetPage = Math.min(numPages, pageNum + 1);
              else if (ann.action === 'PrevPage') targetPage = Math.max(1, pageNum - 1);
              else if (ann.action === 'FirstPage') targetPage = 1;
              else if (ann.action === 'LastPage') targetPage = numPages;
            }
            if (targetPage !== null) {
              links.push({ targetPage, rect });
            }
          }
        } catch {
          // Ignore malformed annotation lists
        }

        facts.push({
          page: pageNum,
          widthPt: Number.isFinite(vp.width) && vp.width > 0 ? vp.width : 612,
          heightPt: Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 792,
          pageLabel,
          textItems,
          links,
        });
      } finally {
        page.cleanup();
      }
    }

    return facts;
  } finally {
    const cleanupFn =
      (doc as { destroy?: () => Promise<void>; cleanup?: () => Promise<void> }).destroy ??
      (doc as { cleanup?: () => Promise<void> }).cleanup;
    if (typeof cleanupFn === 'function') {
      await cleanupFn.call(doc).catch(() => undefined);
    }
  }
}

// ---------------------------------------------------------------------------
// Derived layout cache (stored under dataDir, never inside the vault)

export interface PlannerRegionCachePayload {
  version: 1;
  pdfFingerprint: string;
  pageDatesHash: string;
  pages: Record<string, InkNotebookLayoutRegion[]>;
}

export function hashPageDatesMap(pageDates: Record<string, InkNotebookPageDate>): string {
  const keys = Object.keys(pageDates).sort((a, b) => Number(a) - Number(b));
  const ordered = keys.map((k) => [k, pageDates[k]]);
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

export function plannerCacheFilePath(dataDir: string, vaultId: string, notebookRelPath: string): string {
  const keyHash = crypto.createHash('sha256').update(notebookRelPath).digest('hex').slice(0, 24);
  return path.join(path.resolve(dataDir), 'doc-workspaces', vaultId, 'ink-planner-cache', `${keyHash}.json`);
}

export function readPlannerRegionCache(
  cachePath: string,
  pdfFingerprint: string,
  pageDatesHash: string,
): Record<string, InkNotebookLayoutRegion[]> | null {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PlannerRegionCachePayload>;
    if (
      parsed.version !== 1 ||
      parsed.pdfFingerprint !== pdfFingerprint ||
      parsed.pageDatesHash !== pageDatesHash ||
      !parsed.pages ||
      typeof parsed.pages !== 'object'
    ) {
      return null;
    }
    return parsed.pages;
  } catch {
    return null;
  }
}

export async function writePlannerRegionCache(
  cachePath: string,
  payload: PlannerRegionCachePayload,
): Promise<void> {
  const dir = path.dirname(cachePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
  await fsp.rename(tmp, cachePath);
}
