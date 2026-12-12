import { DEFAULT_HOST_ID } from '../api/host.js';

export type CalendarPrefViewMode = 'year' | 'month' | 'week' | 'day';
export type CalendarDailyNoteMode = 'read' | 'edit';

export const DEFAULT_DAY_TASKS_HEIGHT_PX = 320;
export const MIN_DAY_TASKS_HEIGHT_PX = 96;
export const MAX_DAY_TASKS_HEIGHT_PX = 720;
/** Minimum height preserved for the timeline below the Day view tasks panel. */
export const MIN_DAY_TIMELINE_HEIGHT_PX = 180;
/** Reserve space for the Day view subbar + resizer handle when clamping to container height. */
const DAY_SCHEDULE_CHROME_RESERVE_PX = 52;

export const DEFAULT_DAY_SCHEDULE_RATIO = 0.54;
export const MIN_DAY_SCHEDULE_RATIO = 0.25;
export const MAX_DAY_SCHEDULE_RATIO = 0.78;

export interface CalendarViewPref {
  mode: CalendarPrefViewMode;
  dailyNoteMode: CalendarDailyNoteMode;
  dayTasksHeightPx: number;
  dayScheduleRatio: number;
}

const KEY_PREFIX = 'pocketagent:notes-calendar-pref:';

const VALID_MODES = new Set<CalendarPrefViewMode>(['year', 'month', 'week', 'day']);

export const DEFAULT_CALENDAR_VIEW_PREF: CalendarViewPref = {
  mode: 'month',
  dailyNoteMode: 'read',
  dayTasksHeightPx: DEFAULT_DAY_TASKS_HEIGHT_PX,
  dayScheduleRatio: DEFAULT_DAY_SCHEDULE_RATIO,
};

export function clampDayTasksHeight(px: number, scheduleHeightPx?: number): number {
  if (!Number.isFinite(px)) return DEFAULT_DAY_TASKS_HEIGHT_PX;
  let maxAllowed = MAX_DAY_TASKS_HEIGHT_PX;
  if (
    typeof scheduleHeightPx === 'number' &&
    Number.isFinite(scheduleHeightPx) &&
    scheduleHeightPx > 0
  ) {
    const dynamicMax = Math.floor(
      scheduleHeightPx - MIN_DAY_TIMELINE_HEIGHT_PX - DAY_SCHEDULE_CHROME_RESERVE_PX,
    );
    maxAllowed = Math.max(MIN_DAY_TASKS_HEIGHT_PX, Math.min(MAX_DAY_TASKS_HEIGHT_PX, dynamicMax));
  }
  return Math.max(MIN_DAY_TASKS_HEIGHT_PX, Math.min(maxAllowed, Math.round(px)));
}

export function clampDayScheduleRatio(ratio: number, layoutWidthPx?: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_DAY_SCHEDULE_RATIO;
  let minRatio = MIN_DAY_SCHEDULE_RATIO;
  let maxRatio = MAX_DAY_SCHEDULE_RATIO;
  if (
    typeof layoutWidthPx === 'number' &&
    Number.isFinite(layoutWidthPx) &&
    layoutWidthPx > 0
  ) {
    const minPaneRatio = Math.min(0.45, 220 / layoutWidthPx);
    minRatio = Math.max(minRatio, minPaneRatio);
    maxRatio = Math.min(maxRatio, 1 - minPaneRatio);
    if (minRatio > maxRatio) {
      return DEFAULT_DAY_SCHEDULE_RATIO;
    }
  }
  const clamped = Math.max(minRatio, Math.min(maxRatio, ratio));
  return Math.round(clamped * 1000) / 1000;
}

function storageKey(hostId: string, vaultId: string): string {
  const safeHost = hostId || DEFAULT_HOST_ID;
  return `${KEY_PREFIX}${safeHost}:${vaultId}`;
}

function getSafeStorage(storage?: Pick<Storage, 'getItem' | 'setItem'> | null): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadCalendarViewPref(
  hostId: string,
  vaultId: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): CalendarViewPref {
  if (!vaultId) return { ...DEFAULT_CALENDAR_VIEW_PREF };
  const store = getSafeStorage(storage);
  if (!store) return { ...DEFAULT_CALENDAR_VIEW_PREF };
  try {
    const raw = store.getItem(storageKey(hostId, vaultId));
    if (!raw) return { ...DEFAULT_CALENDAR_VIEW_PREF };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_CALENDAR_VIEW_PREF };
    }
    const obj = parsed as Record<string, unknown>;
    const mode: CalendarPrefViewMode =
      typeof obj.mode === 'string' && VALID_MODES.has(obj.mode as CalendarPrefViewMode)
        ? (obj.mode as CalendarPrefViewMode)
        : DEFAULT_CALENDAR_VIEW_PREF.mode;
    const dailyNoteMode: CalendarDailyNoteMode =
      obj.dailyNoteMode === 'edit' ? 'edit' : 'read';
    const dayTasksHeightPx =
      typeof obj.dayTasksHeightPx === 'number' && Number.isFinite(obj.dayTasksHeightPx)
        ? clampDayTasksHeight(obj.dayTasksHeightPx)
        : DEFAULT_CALENDAR_VIEW_PREF.dayTasksHeightPx;
    const dayScheduleRatio =
      typeof obj.dayScheduleRatio === 'number' && Number.isFinite(obj.dayScheduleRatio)
        ? clampDayScheduleRatio(obj.dayScheduleRatio)
        : DEFAULT_CALENDAR_VIEW_PREF.dayScheduleRatio;
    return { mode, dailyNoteMode, dayTasksHeightPx, dayScheduleRatio };
  } catch {
    return { ...DEFAULT_CALENDAR_VIEW_PREF };
  }
}

export function saveCalendarViewPref(
  hostId: string,
  vaultId: string,
  patch: Partial<CalendarViewPref>,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  if (!vaultId) return;
  const store = getSafeStorage(storage);
  if (!store) return;
  try {
    const current = loadCalendarViewPref(hostId, vaultId, store);
    const next: CalendarViewPref = {
      mode: patch.mode && VALID_MODES.has(patch.mode) ? patch.mode : current.mode,
      dailyNoteMode:
        patch.dailyNoteMode === 'edit' || patch.dailyNoteMode === 'read'
          ? patch.dailyNoteMode
          : current.dailyNoteMode,
      dayTasksHeightPx:
        typeof patch.dayTasksHeightPx === 'number' && Number.isFinite(patch.dayTasksHeightPx)
          ? clampDayTasksHeight(patch.dayTasksHeightPx)
          : current.dayTasksHeightPx,
      dayScheduleRatio:
        typeof patch.dayScheduleRatio === 'number' && Number.isFinite(patch.dayScheduleRatio)
          ? clampDayScheduleRatio(patch.dayScheduleRatio)
          : current.dayScheduleRatio,
    };
    store.setItem(storageKey(hostId, vaultId), JSON.stringify(next));
  } catch {
    /* private browsing or quota exceeded */
  }
}
