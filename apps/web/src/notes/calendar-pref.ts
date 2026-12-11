import { DEFAULT_HOST_ID } from '../api/host.js';

export type CalendarPrefViewMode = 'year' | 'month' | 'week' | 'day';
export type CalendarDailyNoteMode = 'read' | 'edit';

export interface CalendarViewPref {
  mode: CalendarPrefViewMode;
  dailyNoteMode: CalendarDailyNoteMode;
}

const KEY_PREFIX = 'pocketagent:notes-calendar-pref:';

const VALID_MODES = new Set<CalendarPrefViewMode>(['year', 'month', 'week', 'day']);

export const DEFAULT_CALENDAR_VIEW_PREF: CalendarViewPref = {
  mode: 'month',
  dailyNoteMode: 'read',
};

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
    return { mode, dailyNoteMode };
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
    };
    store.setItem(storageKey(hostId, vaultId), JSON.stringify(next));
  } catch {
    /* private browsing or quota exceeded */
  }
}
