import { describe, expect, it } from 'vitest';
import {
  clampDayScheduleRatio,
  clampDayTasksHeight,
  DEFAULT_CALENDAR_VIEW_PREF,
  DEFAULT_DAY_SCHEDULE_RATIO,
  DEFAULT_DAY_TASKS_HEIGHT_PX,
  loadCalendarViewPref,
  MAX_DAY_SCHEDULE_RATIO,
  MAX_DAY_TASKS_HEIGHT_PX,
  MIN_DAY_SCHEDULE_RATIO,
  MIN_DAY_TASKS_HEIGHT_PX,
  saveCalendarViewPref,
} from './calendar-pref.js';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe('calendar-pref', () => {
  it('defaults to month + read mode + expanded Day view sizes and persists per-(hostId, vaultId)', () => {
    const store = createMemoryStorage();
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
    expect(DEFAULT_DAY_TASKS_HEIGHT_PX).toBeGreaterThan(180);

    saveCalendarViewPref('local', 'v1', { mode: 'day' }, store);
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'read',
      dayTasksHeightPx: DEFAULT_DAY_TASKS_HEIGHT_PX,
      dayScheduleRatio: DEFAULT_DAY_SCHEDULE_RATIO,
    });

    saveCalendarViewPref('local', 'v1', { dailyNoteMode: 'edit' }, store);
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'edit',
      dayTasksHeightPx: DEFAULT_DAY_TASKS_HEIGHT_PX,
      dayScheduleRatio: DEFAULT_DAY_SCHEDULE_RATIO,
    });

    saveCalendarViewPref('local', 'v1', { dayTasksHeightPx: 410, dayScheduleRatio: 0.62 }, store);
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'edit',
      dayTasksHeightPx: 410,
      dayScheduleRatio: 0.62,
    });

    // Separate vault and separate host remain isolated.
    expect(loadCalendarViewPref('local', 'v2', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
    expect(loadCalendarViewPref('hub-1', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
  });

  it('clamps Day view task height and split ratio statically and against container dimensions', () => {
    expect(clampDayTasksHeight(10)).toBe(MIN_DAY_TASKS_HEIGHT_PX);
    expect(clampDayTasksHeight(9999)).toBe(MAX_DAY_TASKS_HEIGHT_PX);
    expect(clampDayTasksHeight(Number.NaN)).toBe(DEFAULT_DAY_TASKS_HEIGHT_PX);
    // Container 600px tall leaves at least MIN_DAY_TIMELINE_HEIGHT_PX (180) + 52 chrome = 368px max
    expect(clampDayTasksHeight(500, 600)).toBe(368);

    expect(clampDayScheduleRatio(0.05)).toBe(MIN_DAY_SCHEDULE_RATIO);
    expect(clampDayScheduleRatio(0.95)).toBe(MAX_DAY_SCHEDULE_RATIO);
    expect(clampDayScheduleRatio(Number.NaN)).toBe(DEFAULT_DAY_SCHEDULE_RATIO);
    // Narrow 600px layout enforces >= 220px per pane (220/600 = 0.367..0.633)
    expect(clampDayScheduleRatio(0.25, 600)).toBeCloseTo(220 / 600, 3);
    expect(clampDayScheduleRatio(0.78, 600)).toBeCloseTo(1 - 220 / 600, 3);
  });

  it('recovers gracefully from legacy JSON, invalid JSON, out-of-range sizes, or throwing storage', () => {
    const store = createMemoryStorage();
    // Legacy pref without dayTasksHeightPx / dayScheduleRatio gets defaults
    store.setItem(
      'pocketagent:notes-calendar-pref:local:v1',
      JSON.stringify({ mode: 'day', dailyNoteMode: 'edit' }),
    );
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'edit',
      dayTasksHeightPx: DEFAULT_DAY_TASKS_HEIGHT_PX,
      dayScheduleRatio: DEFAULT_DAY_SCHEDULE_RATIO,
    });

    store.setItem('pocketagent:notes-calendar-pref:local:v1', '{bad json');
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);

    store.setItem(
      'pocketagent:notes-calendar-pref:local:v1',
      JSON.stringify({
        mode: 'bogus',
        dailyNoteMode: 'source',
        dayTasksHeightPx: 99999,
        dayScheduleRatio: -5,
      }),
    );
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'month',
      dailyNoteMode: 'read',
      dayTasksHeightPx: MAX_DAY_TASKS_HEIGHT_PX,
      dayScheduleRatio: MIN_DAY_SCHEDULE_RATIO,
    });

    const throwingStore: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(loadCalendarViewPref('local', 'v1', throwingStore)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
    expect(() => saveCalendarViewPref('local', 'v1', { mode: 'week' }, throwingStore)).not.toThrow();
  });
});
