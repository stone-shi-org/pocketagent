import Holidays from 'date-holidays';
import { Lunar, Solar } from 'lunar-javascript';
import {
  DEFAULT_HOLIDAY_REGIONS,
  type HolidayItem,
  type HolidayType,
  type ListHolidaysResponse,
  type StickerOccasion,
} from '@pocketagent/protocol';

/**
 * PA-297 (Epic PA-295, Ink Notebooks 2): Deterministic offline holiday dataset
 * combining `date-holidays` (ISC + CC-BY-SA-4.0) for national/regional calendars
 * and `lunar-javascript` (MIT) for Chinese traditional lunisolar & solar-term
 * festivals (see `NOTICE.md` for full attributions).
 *
 * Default regions: `['US', 'CN-TRAD']` (US federal + planner observances, plus
 * Chinese traditional lunisolar holidays).
 */

const CN_TRAD_REGION_ALIASES = new Set([
  'cn-trad',
  'chinese-traditional',
  'chinese',
  'cn-traditional',
  'lunar',
]);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatSolarYmd(s: { getYear(): number; getMonth(): number; getDay(): number }): string {
  return `${s.getYear()}-${pad2(s.getMonth())}-${pad2(s.getDay())}`;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

/**
 * Maps a holiday name (English or localized) to its controlled `StickerOccasion` slug.
 */
export function mapHolidayNameToOccasion(name: string): StickerOccasion | null {
  const lower = name.toLowerCase();
  if (/lunar new year'?s eve|除夕/.test(lower)) return 'lunar-new-year-eve';
  if (/lunar new year|spring festival|chinese new year|春节/.test(lower)) return 'lunar-new-year';
  if (/lantern festival|元宵/.test(lower)) return 'lantern-festival';
  if (/qingming|tomb[- ]sweeping|清明/.test(lower)) return 'qingming';
  if (/dragon boat|duanwu|端午/.test(lower)) return 'dragon-boat';
  if (/qixi|七夕/.test(lower)) return 'qixi';
  if (/mid-autumn|moon festival|中秋/.test(lower)) return 'mid-autumn';
  if (/double ninth|chongyang|重阳/.test(lower)) return 'double-ninth';
  if (/laba|腊八/.test(lower)) return 'laba';
  if (/dongzhi|winter solstice|冬至/.test(lower)) return 'dongzhi';

  if (/new year.?s day/.test(lower) && !/eve|substitute/.test(lower)) return 'new-year';
  if (/martin luther king|mlk/.test(lower)) return 'mlk-day';
  if (/valentine/.test(lower)) return 'valentines';
  if (/washington.?s birthday|president.?s day/.test(lower)) return 'presidents-day';
  if (/easter/.test(lower) && !/monday/.test(lower)) return 'easter';
  if (/mother.?s day/.test(lower)) return 'mothers-day';
  if (/memorial day/.test(lower)) return 'memorial-day';
  if (/juneteenth/.test(lower) && !/substitute/.test(lower)) return 'juneteenth';
  if (/father.?s day/.test(lower)) return 'fathers-day';
  if (/independence day/.test(lower) && !/substitute/.test(lower)) return 'independence-day-us';
  if (/labor day|labour day/.test(lower)) return 'labor-day';
  if (/columbus day|indigenous peoples/.test(lower)) return 'columbus-day';
  if (/halloween/.test(lower)) return 'halloween';
  if (/veterans day/.test(lower)) return 'veterans-day';
  if (/thanksgiving/.test(lower) && !/day after/.test(lower)) return 'thanksgiving-us';
  if (/christmas day/.test(lower) && !/substitute/.test(lower)) return 'christmas';
  return null;
}

const US_INCLUDED_OBSERVANCE_OCCASIONS = new Set<StickerOccasion>([
  'valentines',
  'easter',
  'mothers-day',
  'fathers-day',
  'halloween',
]);

function mapDateHolidaysType(rawType: string | undefined): HolidayType {
  if (rawType === 'public' || rawType === 'observance' || rawType === 'bank' || rawType === 'school' || rawType === 'optional') {
    return rawType;
  }
  return 'observance';
}

function listChineseTraditionalHolidays(year: number): HolidayItem[] {
  const items: HolidayItem[] = [];
  const pushIfInYear = (
    date: string,
    name: string,
    localName: string,
    type: HolidayType,
    occasion: StickerOccasion,
  ): void => {
    if (!date.startsWith(`${year}-`)) return;
    items.push({
      date,
      name,
      localName,
      region: 'CN-TRAD',
      type,
      occasion,
      observance: type !== 'public',
    });
  };

  // Check lunar years (year - 1) and (year) because Laba (12/08) of lunar year Y-1
  // frequently lands in January of Gregorian year Y.
  for (const ly of [year - 1, year]) {
    try {
      const cnyYmd = formatSolarYmd(Lunar.fromYmd(ly, 1, 1).getSolar());
      pushIfInYear(addDaysYmd(cnyYmd, -1), "Lunar New Year's Eve", '除夕', 'public', 'lunar-new-year-eve');
      pushIfInYear(cnyYmd, 'Lunar New Year (Spring Festival)', '春节', 'public', 'lunar-new-year');

      const lanternYmd = formatSolarYmd(Lunar.fromYmd(ly, 1, 15).getSolar());
      pushIfInYear(lanternYmd, 'Lantern Festival', '元宵节', 'observance', 'lantern-festival');

      const dragonBoatYmd = formatSolarYmd(Lunar.fromYmd(ly, 5, 5).getSolar());
      pushIfInYear(dragonBoatYmd, 'Dragon Boat Festival', '端午节', 'public', 'dragon-boat');

      const qixiYmd = formatSolarYmd(Lunar.fromYmd(ly, 7, 7).getSolar());
      pushIfInYear(qixiYmd, 'Qixi Festival', '七夕节', 'observance', 'qixi');

      const midAutumnYmd = formatSolarYmd(Lunar.fromYmd(ly, 8, 15).getSolar());
      pushIfInYear(midAutumnYmd, 'Mid-Autumn Festival', '中秋节', 'public', 'mid-autumn');

      const doubleNinthYmd = formatSolarYmd(Lunar.fromYmd(ly, 9, 9).getSolar());
      pushIfInYear(doubleNinthYmd, 'Double Ninth Festival', '重阳节', 'observance', 'double-ninth');

      const labaYmd = formatSolarYmd(Lunar.fromYmd(ly, 12, 8).getSolar());
      pushIfInYear(labaYmd, 'Laba Festival', '腊八节', 'observance', 'laba');
    } catch {
      // Ignore out-of-range lunar year
    }
  }

  // Solar-term festivals in Gregorian `year`: Qingming (April) and Dongzhi (December)
  for (const [month, dayRange, jqName, enName, type, occasion] of [
    [4, [3, 4, 5, 6], '清明', 'Qingming Festival', 'public', 'qingming'],
    [12, [20, 21, 22, 23], '冬至', 'Winter Solstice (Dongzhi)', 'observance', 'dongzhi'],
  ] as const) {
    for (const day of dayRange) {
      try {
        const solar = Solar.fromYmd(year, month, day);
        if (solar.getLunar().getJieQi() === jqName) {
          pushIfInYear(formatSolarYmd(solar), enName, jqName, type, occasion);
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  return items;
}

function listRegionalDateHolidays(year: number, regionCode: string): HolidayItem[] {
  const cleanCode = regionCode.trim().toUpperCase();
  if (!cleanCode) return [];
  const parts = cleanCode.split(/[-_]/);
  let hd: Holidays;
  try {
    hd = parts.length >= 2 ? new Holidays(parts[0]!, parts[1]!) : new Holidays(parts[0]!);
  } catch {
    return [];
  }
  const raw = hd.getHolidays(year);
  if (!Array.isArray(raw)) return [];

  const items: HolidayItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry.date !== 'string' || typeof entry.name !== 'string') continue;
    const date = entry.date.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !date.startsWith(`${year}-`)) continue;
    // Skip US substitute-day duplicates so holidays aren't duplicated on adjacent days.
    if (parts[0] === 'US' && /substitute day/i.test(entry.name)) continue;

    const mappedType = mapDateHolidaysType(entry.type);
    const occasion = mapHolidayNameToOccasion(entry.name);

    // For US default set, keep public holidays plus the canonical planner observances
    // (Valentine's, Easter, Mother's Day, Father's Day, Halloween), or any holiday with a mapped occasion.
    if (parts[0] === 'US' && mappedType !== 'public') {
      if (!occasion || !US_INCLUDED_OBSERVANCE_OCCASIONS.has(occasion)) {
        continue;
      }
    }

    items.push({
      date,
      name: entry.name,
      region: cleanCode,
      type: mappedType,
      occasion,
      observance: mappedType !== 'public',
    });
  }
  return items;
}

/**
 * Computes deterministic holidays for `year` across `regions` (defaulting to
 * US + Chinese traditional holidays: `['US', 'CN-TRAD']`).
 */
export function listHolidays(opts: {
  year: number;
  regions?: readonly string[];
  includeObservances?: boolean;
}): ListHolidaysResponse {
  const year = Math.max(1900, Math.min(2100, Math.trunc(opts.year)));
  const rawRegions = opts.regions && opts.regions.length > 0 ? opts.regions : [...DEFAULT_HOLIDAY_REGIONS];
  const includeObservances = opts.includeObservances ?? true;

  const normalizedRegions: string[] = [];
  const seenRegion = new Set<string>();
  const allHolidays: HolidayItem[] = [];

  for (const rawRegion of rawRegions) {
    const clean = rawRegion.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    const canonical = CN_TRAD_REGION_ALIASES.has(lower) ? 'CN-TRAD' : clean.toUpperCase();
    if (seenRegion.has(canonical)) continue;
    seenRegion.add(canonical);
    normalizedRegions.push(canonical);

    const items =
      canonical === 'CN-TRAD'
        ? listChineseTraditionalHolidays(year)
        : listRegionalDateHolidays(year, canonical);
    for (const item of items) {
      if (!includeObservances && item.observance) continue;
      allHolidays.push(item);
    }
  }

  allHolidays.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.region !== b.region) return a.region < b.region ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  return {
    year,
    regions: normalizedRegions,
    holidays: allHolidays,
  };
}
