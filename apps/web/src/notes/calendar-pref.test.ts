import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CALENDAR_VIEW_PREF,
  loadCalendarViewPref,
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
  it('defaults to month + read mode and persists per-(hostId, vaultId) selection', () => {
    const store = createMemoryStorage();
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);

    saveCalendarViewPref('local', 'v1', { mode: 'day' }, store);
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'read',
    });

    saveCalendarViewPref('local', 'v1', { dailyNoteMode: 'edit' }, store);
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual({
      mode: 'day',
      dailyNoteMode: 'edit',
    });

    // Separate vault and separate host remain isolated.
    expect(loadCalendarViewPref('local', 'v2', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
    expect(loadCalendarViewPref('hub-1', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);
  });

  it('recovers gracefully from invalid JSON or throwing storage', () => {
    const store = createMemoryStorage();
    store.setItem('pocketagent:notes-calendar-pref:local:v1', '{bad json');
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);

    store.setItem(
      'pocketagent:notes-calendar-pref:local:v1',
      JSON.stringify({ mode: 'bogus', dailyNoteMode: 'source' }),
    );
    expect(loadCalendarViewPref('local', 'v1', store)).toEqual(DEFAULT_CALENDAR_VIEW_PREF);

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
