import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { nativeBridge } from '../native-bridge.js';
import {
  addDaysIso,
  buildMonthCalendarGrid,
  DEFAULT_MONTHLY_NOTE_FORMAT,
  DEFAULT_YEARLY_NOTE_FORMAT,
  daysInCalendarMonth,
  formatIsoDateParts,
  getCalendarWeekInfo,
  isoDateToLocalDateParts,
  resolveLocalDateParts,
  startOfWeekIso,
  type CalendarDaySummary,
  type CalendarPeriodicNoteKind,
  type CalendarRangeResponse,
  type CalendarTaskDragDateField,
  type DayPlannerBlock,
  type DayPlannerEventFormat,
  type NoteDocumentResponse,
  type NoteTaskItem,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { renderMarkdown } from '../agent/markdown.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import {
  clampDayScheduleRatio,
  clampDayTasksHeight,
  DEFAULT_DAY_SCHEDULE_RATIO,
  DEFAULT_DAY_TASKS_HEIGHT_PX,
  loadCalendarViewPref,
  MAX_DAY_SCHEDULE_RATIO,
  MAX_DAY_TASKS_HEIGHT_PX,
  MIN_DAY_SCHEDULE_RATIO,
  MIN_DAY_TASKS_HEIGHT_PX,
  saveCalendarViewPref,
  type CalendarDailyNoteMode,
} from '../notes/calendar-pref.js';
import type { VirtualViewComponentProps } from '../notes/view-registry.js';
import { DayPlannerTimeline } from './DayPlannerTimeline.js';
import { Icon } from './Icon.js';

export type CalendarViewMode = 'year' | 'month' | 'week' | 'day';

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

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_MIN = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

const TASK_DND_MIME = 'application/x-pocketagent-calendar-task';

function getBrowserTzParams(): { timeZone?: string; timezoneOffsetMinutes: number } {
  let timeZone: string | undefined;
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && resolved.trim()) timeZone = resolved.trim();
  } catch {
    // Fall back to offset only.
  }
  return {
    ...(timeZone ? { timeZone } : {}),
    timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
  };
}

function getBrowserTodayParts(): { todayIso: string; nowMinutes: number } {
  const parts = resolveLocalDateParts(new Date());
  return {
    todayIso: formatIsoDateParts(parts.year, parts.month, parts.day),
    nowMinutes: parts.hour * 60 + parts.minute,
  };
}

function orderedWeekdays(weekStartDow: number): number[] {
  const dow = ((Math.trunc(weekStartDow) % 7) + 7) % 7;
  return Array.from({ length: 7 }, (_, i) => (dow + i) % 7);
}

function taskShadeLevel(taskCount: number): number {
  if (taskCount <= 0) return 0;
  if (taskCount === 1) return 1;
  if (taskCount <= 3) return 2;
  if (taskCount <= 5) return 3;
  return 4;
}

function computeVisibleDateRange(
  mode: CalendarViewMode,
  anchorDate: string,
  weekStartDow: number,
): { from: string; to: string; includeBlocks: boolean } {
  const year = Number(anchorDate.slice(0, 4));
  const month = Number(anchorDate.slice(5, 7));

  if (mode === 'year') {
    return {
      from: formatIsoDateParts(year, 1, 1),
      to: formatIsoDateParts(year, 12, 31),
      includeBlocks: false,
    };
  }
  if (mode === 'month') {
    const weeks = buildMonthCalendarGrid(year, month, weekStartDow);
    const first = weeks[0]?.days[0]?.date ?? formatIsoDateParts(year, month, 1);
    const lastWeek = weeks[weeks.length - 1];
    const last = lastWeek?.days[6]?.date ?? formatIsoDateParts(year, month, daysInCalendarMonth(year, month));
    return { from: first, to: last, includeBlocks: false };
  }
  if (mode === 'week') {
    const start = startOfWeekIso(anchorDate, weekStartDow);
    return { from: start, to: addDaysIso(start, 6), includeBlocks: true };
  }
  return { from: anchorDate, to: anchorDate, includeBlocks: true };
}

function shiftAnchorDate(mode: CalendarViewMode, anchorDate: string, delta: -1 | 1): string {
  const year = Number(anchorDate.slice(0, 4));
  const month = Number(anchorDate.slice(5, 7));
  const day = Number(anchorDate.slice(8, 10));

  if (mode === 'year') {
    const nextYear = year + delta;
    const clampedDay = Math.min(day, daysInCalendarMonth(nextYear, month));
    return formatIsoDateParts(nextYear, month, clampedDay);
  }
  if (mode === 'month') {
    const totalMonths = year * 12 + (month - 1) + delta;
    const nextYear = Math.floor(totalMonths / 12);
    const nextMonth = (totalMonths % 12) + 1;
    const clampedDay = Math.min(day, daysInCalendarMonth(nextYear, nextMonth));
    return formatIsoDateParts(nextYear, nextMonth, clampedDay);
  }
  if (mode === 'week') {
    return addDaysIso(anchorDate, delta * 7);
  }
  return addDaysIso(anchorDate, delta);
}

function formatPeriodTitle(
  mode: CalendarViewMode,
  anchorDate: string,
  weekStartDow: number,
): string {
  const year = Number(anchorDate.slice(0, 4));
  const month = Number(anchorDate.slice(5, 7));
  const day = Number(anchorDate.slice(8, 10));

  if (mode === 'year') return String(year);
  if (mode === 'month') return `${MONTH_NAMES[month - 1] ?? ''} ${year}`;
  if (mode === 'week') {
    const start = startOfWeekIso(anchorDate, weekStartDow);
    const end = addDaysIso(start, 6);
    const sy = Number(start.slice(0, 4));
    const sm = Number(start.slice(5, 7));
    const sd = Number(start.slice(8, 10));
    const ey = Number(end.slice(0, 4));
    const em = Number(end.slice(5, 7));
    const ed = Number(end.slice(8, 10));
    if (sy === ey && sm === em) {
      return `${MONTH_SHORT[sm - 1]} ${sd} – ${ed}, ${sy}`;
    }
    if (sy === ey) {
      return `${MONTH_SHORT[sm - 1]} ${sd} – ${MONTH_SHORT[em - 1]} ${ed}, ${sy}`;
    }
    return `${MONTH_SHORT[sm - 1]} ${sd}, ${sy} – ${MONTH_SHORT[em - 1]} ${ed}, ${ey}`;
  }
  const parts = isoDateToLocalDateParts(anchorDate);
  return `${WEEKDAY_SHORT[parts.dayOfWeek]}, ${MONTH_SHORT[month - 1]} ${day}, ${year}`;
}

interface DayTaskEntry {
  task: NoteTaskItem;
  matchKinds: Array<'due' | 'scheduled' | 'start'>;
}

function groupTasksByDate(
  tasks: readonly NoteTaskItem[],
  fromIso: string,
  toIso: string,
): Map<string, DayTaskEntry[]> {
  const byDate = new Map<string, Map<string, DayTaskEntry>>();

  const add = (date: string | null, task: NoteTaskItem, kind: 'due' | 'scheduled' | 'start') => {
    if (!date || date < fromIso || date > toIso) return;
    let dayMap = byDate.get(date);
    if (!dayMap) {
      dayMap = new Map();
      byDate.set(date, dayMap);
    }
    const key = `${task.path}:${task.line}`;
    const existing = dayMap.get(key);
    if (existing) {
      if (!existing.matchKinds.includes(kind)) existing.matchKinds.push(kind);
    } else {
      dayMap.set(key, { task, matchKinds: [kind] });
    }
  };

  for (const task of tasks) {
    add(task.due, task, 'due');
    add(task.scheduled, task, 'scheduled');
    add(task.start, task, 'start');
  }

  const result = new Map<string, DayTaskEntry[]>();
  for (const [date, map] of byDate) {
    const list = [...map.values()].sort((a, b) => {
      const aDone = a.task.status === 'done' ? 1 : 0;
      const bDone = b.task.status === 'done' ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return a.task.path.localeCompare(b.task.path) || a.task.line - b.task.line;
    });
    result.set(date, list);
  }
  return result;
}

/**
 * PA-207 (Notes v2 5): Calendar (Year / Month / Week / Day) and Day Planner
 * timeline view registered under `#/notes/<vaultId>/calendar`.
 */
export default function CalendarView({
  vaultId,
  vaultConfig,
  refreshNonce,
  onVaultConfigUpdated,
  onNavigateNote,
  onRefreshTree,
  onApiError,
}: VirtualViewComponentProps): JSX.Element {
  const api = useHostApi();
  const hostId = useHostEndpoint().id;
  const isDesktop = useIsDesktop();

  const [clock, setClock] = useState(() => getBrowserTodayParts());
  const [mode, setModeState] = useState<CalendarViewMode>(
    () => loadCalendarViewPref(hostId, vaultId).mode,
  );
  const [anchorDate, setAnchorDate] = useState<string>(() => getBrowserTodayParts().todayIso);
  const [selectedDate, setSelectedDate] = useState<string>(() => getBrowserTodayParts().todayIso);
  const [data, setData] = useState<CalendarRangeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [dragOverDate, setDragOverDate] = useState<string | null>(null);

  // Day view side-by-side daily note state
  const [dailyDoc, setDailyDoc] = useState<NoteDocumentResponse | null>(null);
  const [dailyDraft, setDailyDraft] = useState('');
  const [dailyDocLoading, setDailyDocLoading] = useState(false);
  const [dailySaving, setDailySaving] = useState(false);
  const [dailyConflict, setDailyConflict] = useState(false);
  const [dailyNoteMode, setDailyNoteModeState] = useState<CalendarDailyNoteMode>(
    () => loadCalendarViewPref(hostId, vaultId).dailyNoteMode,
  );
  const [dayTasksHeightPx, setDayTasksHeightPxState] = useState<number>(
    () => loadCalendarViewPref(hostId, vaultId).dayTasksHeightPx,
  );
  const [dayScheduleRatio, setDayScheduleRatioState] = useState<number>(
    () => loadCalendarViewPref(hostId, vaultId).dayScheduleRatio,
  );

  // Day view drag-resizer refs & transient drag states
  const dayLayoutRef = useRef<HTMLDivElement | null>(null);
  const dayScheduleRef = useRef<HTMLDivElement | null>(null);
  const dayTasksBoxRef = useRef<HTMLDivElement | null>(null);
  const [dragTasksHeight, setDragTasksHeight] = useState<number | null>(null);
  const [dragScheduleRatio, setDragScheduleRatio] = useState<number | null>(null);
  const tasksDragRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const splitDragRef = useRef<boolean>(false);
  const latestTasksHeightRef = useRef<number>(dayTasksHeightPx);
  latestTasksHeightRef.current = dragTasksHeight ?? dayTasksHeightPx;
  const latestScheduleRatioRef = useRef<number>(dayScheduleRatio);
  latestScheduleRatioRef.current = dragScheduleRatio ?? dayScheduleRatio;

  const setMode = useCallback(
    (next: CalendarViewMode) => {
      setModeState(next);
      saveCalendarViewPref(hostId, vaultId, { mode: next });
    },
    [hostId, vaultId],
  );

  const setDailyNoteMode = useCallback(
    (next: CalendarDailyNoteMode) => {
      setDailyNoteModeState(next);
      saveCalendarViewPref(hostId, vaultId, { dailyNoteMode: next });
    },
    [hostId, vaultId],
  );

  const setDayTasksHeight = useCallback(
    (next: number) => {
      const clamped = clampDayTasksHeight(next);
      setDayTasksHeightPxState(clamped);
      saveCalendarViewPref(hostId, vaultId, { dayTasksHeightPx: clamped });
    },
    [hostId, vaultId],
  );

  const setDayScheduleRatio = useCallback(
    (next: number) => {
      const clamped = clampDayScheduleRatio(next);
      setDayScheduleRatioState(clamped);
      saveCalendarViewPref(hostId, vaultId, { dayScheduleRatio: clamped });
    },
    [hostId, vaultId],
  );

  useEffect(() => {
    const pref = loadCalendarViewPref(hostId, vaultId);
    setModeState(pref.mode);
    setDailyNoteModeState(pref.dailyNoteMode);
    setDayTasksHeightPxState(pref.dayTasksHeightPx);
    setDayScheduleRatioState(pref.dayScheduleRatio);
  }, [hostId, vaultId]);

  const isResizingTasks = dragTasksHeight !== null;
  const isResizingSplit = dragScheduleRatio !== null;

  useEffect(() => {
    if (!isResizingTasks) return;
    document.body.style.cursor = 'ns-resize';
    document.body.style.userSelect = 'none';
    const onPointerMove = (e: PointerEvent): void => {
      const drag = tasksDragRef.current;
      if (!drag) return;
      const scheduleHeight = dayScheduleRef.current?.getBoundingClientRect().height;
      const next = clampDayTasksHeight(drag.startHeight + (e.clientY - drag.startY), scheduleHeight);
      setDragTasksHeight(next);
    };
    const onPointerUp = (): void => {
      const finalHeight = latestTasksHeightRef.current;
      tasksDragRef.current = null;
      setDragTasksHeight(null);
      setDayTasksHeight(finalHeight);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [isResizingTasks, setDayTasksHeight]);

  useEffect(() => {
    if (!isResizingSplit) return;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onPointerMove = (e: PointerEvent): void => {
      if (!splitDragRef.current) return;
      const rect = dayLayoutRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const next = clampDayScheduleRatio((e.clientX - rect.left) / rect.width, rect.width);
      setDragScheduleRatio(next);
    };
    const onPointerUp = (): void => {
      const finalRatio = latestScheduleRatioRef.current;
      splitDragRef.current = false;
      setDragScheduleRatio(null);
      setDayScheduleRatio(finalRatio);
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [isResizingSplit, setDayScheduleRatio]);

  const effectiveDayTasksHeight = dragTasksHeight ?? dayTasksHeightPx;
  const effectiveDayScheduleRatio = dragScheduleRatio ?? dayScheduleRatio;
  const dayNoteRatio = Math.round((1 - effectiveDayScheduleRatio) * 1000) / 1000;

  // Calendar vault.json settings popover state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsDragField, setSettingsDragField] = useState<CalendarTaskDragDateField>('due');
  const [settingsBlockFormat, setSettingsBlockFormat] = useState<DayPlannerEventFormat>('bullet');
  const [monthlyEnabled, setMonthlyEnabled] = useState(false);
  const [monthlyFormat, setMonthlyFormat] = useState(DEFAULT_MONTHLY_NOTE_FORMAT);
  const [monthlyFolder, setMonthlyFolder] = useState('');
  const [monthlyTemplate, setMonthlyTemplate] = useState('');
  const [yearlyEnabled, setYearlyEnabled] = useState(false);
  const [yearlyFormat, setYearlyFormat] = useState(DEFAULT_YEARLY_NOTE_FORMAT);
  const [yearlyFolder, setYearlyFolder] = useState('');
  const [yearlyTemplate, setYearlyTemplate] = useState('');

  // Phone supports Month and Day views only.
  const effectiveMode: CalendarViewMode =
    !isDesktop && (mode === 'year' || mode === 'week') ? 'month' : mode;

  // Keep local browser clock and midnight rollover fresh every minute (PA-195).
  useEffect(() => {
    const id = window.setInterval(() => {
      setClock((prev) => {
        const next = getBrowserTodayParts();
        if (prev.todayIso === next.todayIso && prev.nowMinutes === next.nowMinutes) {
          return prev;
        }
        return next;
      });
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Derive week start from last loaded calendar plugin config (default Sunday = 0).
  const weekStartDow = data?.weekStartDow ?? 0;

  const visibleRange = useMemo(
    () => computeVisibleDateRange(effectiveMode, anchorDate, weekStartDow),
    [effectiveMode, anchorDate, weekStartDow],
  );

  const fetchSeqRef = useRef(0);

  const loadCalendar = useCallback(
    async (opts?: { silent?: boolean }): Promise<CalendarRangeResponse | null> => {
      const seq = ++fetchSeqRef.current;
      if (!opts?.silent) setLoading(true);
      try {
        const tz = getBrowserTzParams();
        const res = await api.getVaultCalendar(vaultId, {
          from: visibleRange.from,
          to: visibleRange.to,
          includeBlocks: visibleRange.includeBlocks,
          includeTasks: true,
          ...tz,
        });
        if (seq !== fetchSeqRef.current) return null;
        setData(res);
        setError(null);
        return res;
      } catch (err) {
        if (seq !== fetchSeqRef.current) return null;
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load calendar.');
        return null;
      } finally {
        if (seq === fetchSeqRef.current) setLoading(false);
      }
    },
    [api, vaultId, visibleRange.from, visibleRange.to, visibleRange.includeBlocks, onApiError],
  );

  useEffect(() => {
    void loadCalendar();
  }, [loadCalendar, refreshNonce]);

  // Keep settings form in sync when calendar data / vault config arrives.
  useEffect(() => {
    if (!data) return;
    setSettingsDragField(data.taskDragDateField);
    setSettingsBlockFormat(data.dayPlanner.eventFormatOnCreation);
    setMonthlyEnabled(data.monthlyNote.enabled);
    setMonthlyFormat(data.monthlyNote.format);
    setMonthlyFolder(data.monthlyNote.folder);
    setMonthlyTemplate(data.monthlyNote.template);
    setYearlyEnabled(data.yearlyNote.enabled);
    setYearlyFormat(data.yearlyNote.format);
    setYearlyFolder(data.yearlyNote.folder);
    setYearlyTemplate(data.yearlyNote.template);
  }, [data]);

  const dayMap = useMemo(() => {
    const map = new Map<string, CalendarDaySummary>();
    for (const d of data?.days ?? []) {
      map.set(d.date, d);
    }
    return map;
  }, [data]);

  const weeklyMap = useMemo(() => {
    const map = new Map<string, { path: string; exists: boolean }>();
    for (const w of data?.weeklyNotes ?? []) {
      map.set(w.key, { path: w.path, exists: w.exists });
    }
    return map;
  }, [data]);

  const monthlyMap = useMemo(() => {
    const map = new Map<string, { path: string; exists: boolean }>();
    for (const m of data?.monthlyNotes ?? []) {
      map.set(m.key, { path: m.path, exists: m.exists });
    }
    return map;
  }, [data]);

  const tasksByDate = useMemo(
    () => groupTasksByDate(data?.tasks ?? [], visibleRange.from, visibleRange.to),
    [data?.tasks, visibleRange.from, visibleRange.to],
  );

  const blocksByDate = useMemo(() => {
    const map = new Map<string, DayPlannerBlock[]>();
    for (const b of data?.blocks ?? []) {
      const existing = map.get(b.date);
      if (existing) existing.push(b);
      else map.set(b.date, [b]);
    }
    return map;
  }, [data?.blocks]);

  // Day view: load and edit the daily note content beside the timeline whenever Day view is active.
  const activeDaySummary = effectiveMode === 'day' ? dayMap.get(anchorDate) ?? null : null;
  const activeDayNotePath = activeDaySummary?.dailyNoteExists ? activeDaySummary.dailyNotePath : null;
  const activeDayNoteVersion = activeDaySummary?.dailyNoteVersion ?? null;
  const dailyDirty = dailyDoc !== null && dailyDraft !== dailyDoc.content;

  const dailyDocRef = useRef<NoteDocumentResponse | null>(null);
  dailyDocRef.current = dailyDoc;
  const dailyDraftRef = useRef(dailyDraft);
  dailyDraftRef.current = dailyDraft;
  const dailyDirtyRef = useRef(dailyDirty);
  dailyDirtyRef.current = dailyDirty;
  const dailySavingRef = useRef(false);
  const loadedDayNotePathRef = useRef<string | null>(null);
  const dayNoteSeqRef = useRef(0);
  const dailyConflictRef = useRef(dailyConflict);
  dailyConflictRef.current = dailyConflict;

  const loadDayNote = useCallback(
    async (opts?: { forceResetDraft?: boolean }) => {
      const seq = ++dayNoteSeqRef.current;
      if (effectiveMode !== 'day' || !activeDayNotePath) {
        loadedDayNotePathRef.current = null;
        setDailyDoc(null);
        setDailyDraft('');
        setDailyConflict(false);
        setDailyDocLoading(false);
        return;
      }
      const isSameLoadedPath =
        !opts?.forceResetDraft &&
        loadedDayNotePathRef.current === activeDayNotePath &&
        dailyDocRef.current?.path === activeDayNotePath;
      if (!isSameLoadedPath) {
        setDailyDocLoading(true);
      }
      try {
        const loaded = await api.readNote(vaultId, activeDayNotePath);
        if (seq !== dayNoteSeqRef.current) return;
        if (isSameLoadedPath && dailyDirtyRef.current) {
          if (dailyDocRef.current && loaded.version !== dailyDocRef.current.version) {
            setDailyConflict(true);
          }
          return;
        }
        loadedDayNotePathRef.current = loaded.path;
        setDailyDoc(loaded);
        setDailyDraft(loaded.content);
        setDailyConflict(false);
      } catch {
        if (seq !== dayNoteSeqRef.current) return;
        if (!isSameLoadedPath) {
          loadedDayNotePathRef.current = null;
          setDailyDoc(null);
          setDailyDraft('');
          setDailyConflict(false);
        }
      } finally {
        if (seq === dayNoteSeqRef.current) {
          setDailyDocLoading(false);
        }
      }
    },
    [api, vaultId, effectiveMode, activeDayNotePath],
  );

  useEffect(() => {
    void loadDayNote();
  }, [loadDayNote, activeDayNoteVersion, refreshNonce]);

  const saveDailyNote = useCallback(async () => {
    const doc = dailyDocRef.current;
    const contentToSave = dailyDraftRef.current;
    if (!doc || dailySavingRef.current || contentToSave === doc.content) return;

    dailySavingRef.current = true;
    setDailySaving(true);
    try {
      const res = await api.saveNote(vaultId, {
        path: doc.path,
        content: contentToSave,
        baseVersion: doc.version,
      });
      if (loadedDayNotePathRef.current === doc.path) {
        const updatedDoc: NoteDocumentResponse = {
          ...doc,
          content: contentToSave,
          version: res.version,
          size: res.size,
          mtimeMs: res.mtimeMs,
        };
        dailyDocRef.current = updatedDoc;
        setDailyDoc(updatedDoc);
        setDailyConflict(false);
      }
      setNotice(null);
      await loadCalendar({ silent: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        if (loadedDayNotePathRef.current === doc.path) {
          setDailyConflict(true);
        }
        setNotice('Daily note changed on disk — reload from disk to sync before saving.');
      } else {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not save daily note.');
      }
    } finally {
      dailySavingRef.current = false;
      setDailySaving(false);
    }
  }, [api, vaultId, loadCalendar, onApiError]);

  // Flush pending edits with keepalive if the user switches tabs before the debounce fires.
  useEffect(() => {
    return () => {
      const doc = dailyDocRef.current;
      const draft = dailyDraftRef.current;
      if (doc && !dailySavingRef.current && !dailyConflictRef.current && draft !== doc.content) {
        void api
          .saveNote(vaultId, { path: doc.path, content: draft, baseVersion: doc.version }, { keepalive: true })
          .catch(() => undefined);
      }
    };
  }, [api, vaultId]);

  useEffect(() => {
    if (
      effectiveMode !== 'day' ||
      dailyNoteMode !== 'edit' ||
      !dailyDirty ||
      dailySaving ||
      dailyConflict
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      void saveDailyNote();
    }, 800);
    return () => window.clearTimeout(timer);
  }, [effectiveMode, dailyNoteMode, dailyDirty, dailyDraft, dailySaving, dailyConflict, saveDailyNote]);

  const handleDailyEditorKeyDown = (ev: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void saveDailyNote();
    }
  };

  const handleSwitchDailyNoteMode = (nextMode: CalendarDailyNoteMode): void => {
    if (nextMode === 'read' && dailyDirty && !dailyConflict) {
      void saveDailyNote();
    }
    setDailyNoteMode(nextMode);
  };

  const dailyNoteHtml = useMemo(() => {
    if (!dailyDoc) return '';
    return renderMarkdown(dailyDirty ? dailyDraft : dailyDoc.content);
  }, [dailyDoc, dailyDirty, dailyDraft]);

  const handleOpenPeriodicNote = useCallback(
    async (kind: CalendarPeriodicNoteKind, date: string, opts?: { stayInDayView?: boolean }) => {
      const key = `open:${kind}:${date}`;
      setBusyKey(key);
      setNotice(null);
      try {
        const res = await api.openPeriodicNote(vaultId, {
          kind,
          date,
          createIfMissing: true,
          ...getBrowserTzParams(),
        });
        if (res.created) {
          await onRefreshTree?.();
        }
        if (opts?.stayInDayView) {
          await loadCalendar({ silent: true });
          const loaded = await api.readNote(vaultId, res.path);
          loadedDayNotePathRef.current = loaded.path;
          setDailyDoc(loaded);
          setDailyDraft(loaded.content);
          setDailyConflict(false);
        } else {
          onNavigateNote(res.path);
        }
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : `Could not open ${kind} note.`);
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, onNavigateNote, onRefreshTree, onApiError, loadCalendar],
  );

  const handleToggleTask = useCallback(
    async (task: NoteTaskItem) => {
      const key = `task:${task.path}:${task.line}`;
      setBusyKey(key);
      setNotice(null);
      try {
        await api.toggleVaultTask(vaultId, {
          path: task.path,
          line: task.line,
          baseVersion: task.fileVersion,
        });
        await loadCalendar({ silent: true });
      } catch (err) {
        onApiError(err);
        if (err instanceof ApiError && err.status === 409) {
          setNotice('Note changed on disk — calendar refreshed. Please try again.');
          await loadCalendar({ silent: true });
        } else {
          setNotice(err instanceof ApiError ? err.message : 'Could not update task.');
        }
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, loadCalendar, onApiError],
  );

  const handleRescheduleTask = useCallback(
    async (task: NoteTaskItem, targetDate: string) => {
      const field: CalendarTaskDragDateField = data?.taskDragDateField ?? 'due';
      if ((field === 'due' && task.due === targetDate) || (field === 'scheduled' && task.scheduled === targetDate)) {
        return;
      }
      const key = `move-task:${task.path}:${task.line}`;
      setBusyKey(key);
      setNotice(null);
      try {
        await api.updateVaultTask(vaultId, {
          path: task.path,
          line: task.line,
          baseVersion: task.fileVersion,
          patch: field === 'scheduled' ? { scheduled: targetDate } : { due: targetDate },
        });
        await loadCalendar({ silent: true });
      } catch (err) {
        onApiError(err);
        if (err instanceof ApiError && err.status === 409) {
          setNotice('Note changed on disk — calendar refreshed. Please try dragging again.');
          await loadCalendar({ silent: true });
        } else {
          setNotice(err instanceof ApiError ? err.message : 'Could not move task to target day.');
        }
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, data?.taskDragDateField, loadCalendar, onApiError],
  );

  const handleMoveOrResizeBlock = useCallback(
    async (block: DayPlannerBlock, nextStartMinutes: number, nextEndMinutes: number) => {
      setBusyKey(block.id);
      setNotice(null);
      try {
        await api.updateDayPlannerBlock(vaultId, {
          path: block.path,
          line: block.line,
          baseVersion: block.fileVersion,
          date: block.date,
          startMinutes: nextStartMinutes,
          endMinutes: nextEndMinutes,
        });
        await loadCalendar({ silent: true });
      } catch (err) {
        onApiError(err);
        if (err instanceof ApiError && err.status === 409) {
          setNotice('Daily note changed on disk — timeline refreshed. Please drag again.');
          await loadCalendar({ silent: true });
        } else {
          setNotice(err instanceof ApiError ? err.message : 'Could not update Day Planner block.');
        }
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, loadCalendar, onApiError],
  );

  const handleToggleBlock = useCallback(
    async (block: DayPlannerBlock) => {
      if (!block.isTask) return;
      setBusyKey(block.id);
      setNotice(null);
      try {
        await api.updateDayPlannerBlock(vaultId, {
          path: block.path,
          line: block.line,
          baseVersion: block.fileVersion,
          date: block.date,
          toggleCompleted: true,
        });
        await loadCalendar({ silent: true });
      } catch (err) {
        onApiError(err);
        if (err instanceof ApiError && err.status === 409) {
          setNotice('Daily note changed on disk — timeline refreshed.');
          await loadCalendar({ silent: true });
        } else {
          setNotice(err instanceof ApiError ? err.message : 'Could not toggle block.');
        }
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, loadCalendar, onApiError],
  );

  const handleCreateBlock = useCallback(
    async (
      date: string,
      startMinutes: number,
      endMinutes: number,
      title: string,
      format?: DayPlannerEventFormat,
    ) => {
      const key = `create:${date}:${startMinutes}`;
      setBusyKey(key);
      setNotice(null);
      try {
        const daySummary = dayMap.get(date);
        const res = await api.createDayPlannerBlock(vaultId, {
          date,
          startMinutes,
          endMinutes,
          title,
          ...(format ? { format } : {}),
          baseVersion: daySummary?.dailyNoteExists ? (daySummary.dailyNoteVersion ?? undefined) : null,
          ...getBrowserTzParams(),
        });
        if (res.createdNote) {
          await onRefreshTree?.();
        }
        await loadCalendar({ silent: true });
      } catch (err) {
        onApiError(err);
        if (err instanceof ApiError && err.status === 409) {
          setNotice('Daily note changed on disk — calendar refreshed. Please try again.');
          await loadCalendar({ silent: true });
        } else {
          setNotice(err instanceof ApiError ? err.message : 'Could not create Day Planner block.');
        }
      } finally {
        setBusyKey(null);
      }
    },
    [api, vaultId, dayMap, loadCalendar, onRefreshTree, onApiError],
  );

  const handleSaveSettings = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault();
    if (savingSettings) return;
    setSavingSettings(true);
    setNotice(null);
    try {
      const latestCfg = await api.getVaultConfig(vaultId);
      const updated = await api.patchVaultConfig(vaultId, {
        baseVersion: latestCfg.version,
        patch: {
          calendar: {
            taskDragDateField: settingsDragField,
            dayPlannerEventFormat: settingsBlockFormat,
            monthlyNote: {
              enabled: monthlyEnabled,
              format: monthlyFormat.trim() || DEFAULT_MONTHLY_NOTE_FORMAT,
              folder: monthlyFolder.trim(),
              template: monthlyTemplate.trim(),
            },
            yearlyNote: {
              enabled: yearlyEnabled,
              format: yearlyFormat.trim() || DEFAULT_YEARLY_NOTE_FORMAT,
              folder: yearlyFolder.trim(),
              template: yearlyTemplate.trim(),
            },
          },
        },
      });
      onVaultConfigUpdated?.(updated);
      setSettingsOpen(false);
      await loadCalendar({ silent: true });
    } catch (err) {
      onApiError(err);
      setNotice(err instanceof ApiError ? err.message : 'Could not save calendar settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  // HTML5 Drag & Drop helpers for desktop task rescheduling
  const handleTaskDragStart = (ev: DragEvent<HTMLElement>, task: NoteTaskItem): void => {
    if (!isDesktop) return;
    ev.dataTransfer.setData(
      TASK_DND_MIME,
      JSON.stringify({ path: task.path, line: task.line }),
    );
    ev.dataTransfer.effectAllowed = 'move';
  };

  const handleDayDragOver = (ev: DragEvent<HTMLElement>, targetDate: string): void => {
    if (!isDesktop) return;
    if (!ev.dataTransfer.types.includes(TASK_DND_MIME)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    if (dragOverDate !== targetDate) setDragOverDate(targetDate);
  };

  const handleDayDrop = (ev: DragEvent<HTMLElement>, targetDate: string): void => {
    if (!isDesktop) return;
    setDragOverDate(null);
    const raw = ev.dataTransfer.getData(TASK_DND_MIME);
    if (!raw) return;
    ev.preventDefault();
    try {
      const parsed = JSON.parse(raw) as { path?: string; line?: number };
      const match = (data?.tasks ?? []).find(
        (t) => t.path === parsed.path && t.line === parsed.line,
      );
      if (match) {
        void handleRescheduleTask(match, targetDate);
      }
    } catch {
      // Ignore malformed drop payload.
    }
  };

  const jumpToDay = (dateIso: string): void => {
    setAnchorDate(dateIso);
    setSelectedDate(dateIso);
    setMode('day');
  };

  const jumpToMonth = (year: number, month1To12: number): void => {
    setAnchorDate(formatIsoDateParts(year, month1To12, 1));
    setMode('month');
  };

  const todayIso = clock.todayIso;
  const anchorYear = Number(anchorDate.slice(0, 4));
  const anchorMonth = Number(anchorDate.slice(5, 7));
  const weekdayOrder = useMemo(() => orderedWeekdays(weekStartDow), [weekStartDow]);
  const monthWeeks = useMemo(
    () => buildMonthCalendarGrid(anchorYear, anchorMonth, weekStartDow),
    [anchorYear, anchorMonth, weekStartDow],
  );
  const weekDates = useMemo(() => {
    const start = startOfWeekIso(anchorDate, weekStartDow);
    return Array.from({ length: 7 }, (_, i) => addDaysIso(start, i));
  }, [anchorDate, weekStartDow]);

  const activeWeekInfo = useMemo(
    () => getCalendarWeekInfo(anchorDate, weekStartDow),
    [anchorDate, weekStartDow],
  );

  const dayPlannerConfig = data?.dayPlanner;
  const dragFieldLabel = (data?.taskDragDateField ?? 'due') === 'scheduled' ? 'scheduled::' : 'due::';
  const availableModes: CalendarViewMode[] = isDesktop
    ? ['year', 'month', 'week', 'day']
    : ['month', 'day'];

  const renderTaskPill = (entry: DayTaskEntry, compact = false): JSX.Element => {
    const { task, matchKinds } = entry;
    const isDone = task.status === 'done';
    const isBusy = busyKey === `task:${task.path}:${task.line}`;
    const kindHint =
      matchKinds.length === 1 && matchKinds[0] !== 'due'
        ? matchKinds[0] === 'scheduled'
          ? '⏳'
          : '🛫'
        : null;

    return (
      <div
        key={`${task.path}:${task.line}`}
        className={`cal-task-pill${isDone ? ' done' : ''}${compact ? ' compact' : ''}`}
        draggable={isDesktop}
        onDragStart={(ev) => handleTaskDragStart(ev, task)}
        title={`${task.text} (${task.path}:${task.line})${isDesktop ? ` — drag to another day to change ${dragFieldLabel}` : ''}`}
      >
        <button
          type="button"
          className={`cal-task-check${isDone ? ' checked' : ''}`}
          aria-label={isDone ? `Mark "${task.text}" not done` : `Mark "${task.text}" done`}
          aria-pressed={isDone}
          disabled={isBusy}
          onClick={(ev) => {
            ev.stopPropagation();
            void handleToggleTask(task);
          }}
        >
          {isDone && <Icon name="check" size={10} />}
        </button>
        <button
          type="button"
          className="cal-task-label"
          onClick={(ev) => {
            ev.stopPropagation();
            onNavigateNote(task.path);
          }}
        >
          {kindHint && <span className="cal-task-kind-badge">{kindHint}</span>}
          <span className="cal-task-text">{task.text}</span>
        </button>
      </div>
    );
  };

  return (
    <div className={`calendar-view${isDesktop ? ' desktop' : ' phone'}`} data-calendar-mode={effectiveMode}>
      {/* ---- Header Toolbar ---- */}
      <div className="cal-toolbar">
        <div className="cal-nav-group">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => setAnchorDate((d) => shiftAnchorDate(effectiveMode, d, -1))}
            aria-label={`Previous ${effectiveMode}`}
            title={`Previous ${effectiveMode}`}
          >
            <Icon name="chevron-left" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => {
              const now = getBrowserTodayParts();
              setClock(now);
              setAnchorDate(now.todayIso);
              setSelectedDate(now.todayIso);
            }}
          >
            Today
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => setAnchorDate((d) => shiftAnchorDate(effectiveMode, d, 1))}
            aria-label={`Next ${effectiveMode}`}
            title={`Next ${effectiveMode}`}
          >
            <Icon name="chevron-right" size={14} />
          </button>
          <h2 className="cal-period-title">{formatPeriodTitle(effectiveMode, anchorDate, weekStartDow)}</h2>

          {effectiveMode === 'year' && data?.yearlyNote.enabled && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => void handleOpenPeriodicNote('yearly', `${anchorYear}-01-01`)}
              title="Open or create yearly note"
            >
              Yearly note
            </button>
          )}
          {effectiveMode === 'month' && data?.monthlyNote.enabled && (
            <button
              type="button"
              className="notes-btn small"
              onClick={() => void handleOpenPeriodicNote('monthly', formatIsoDateParts(anchorYear, anchorMonth, 1))}
              title="Open or create monthly note"
            >
              Monthly note
            </button>
          )}
        </div>

        <div className="cal-toolbar-right">
          <div className="cal-mode-tabs" role="tablist" aria-label="Calendar view">
            {availableModes.map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={effectiveMode === m}
                className={`cal-mode-tab${effectiveMode === m ? ' active' : ''}`}
                onClick={() => {
                  if (effectiveMode !== m) nativeBridge.haptic('selection');
                  setMode(m);
                }}
              >
                {m.charAt(0).toUpperCase() + m.slice(1)}
              </button>
            ))}
          </div>

          <button
            type="button"
            className={`notes-btn small${settingsOpen ? ' primary' : ''}`}
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            aria-label="Calendar settings"
            title="Calendar settings"
          >
            Settings
          </button>
        </div>
      </div>

      {/* ---- Calendar Settings Popover (vault.json) ---- */}
      {settingsOpen && (
        <form className="cal-settings-panel" onSubmit={(ev) => void handleSaveSettings(ev)}>
          <div className="cal-settings-grid">
            <div className="cal-settings-section">
              <h4>Vault Calendar Settings (.pocketagent-notes/vault.json)</h4>
              <label className="cal-settings-row">
                <span>Dragging a task updates</span>
                <select
                  value={settingsDragField}
                  onChange={(ev) => setSettingsDragField(ev.target.value as CalendarTaskDragDateField)}
                  disabled={vaultConfig?.readOnly}
                >
                  <option value="due">due:: (Due date)</option>
                  <option value="scheduled">scheduled:: (Scheduled date)</option>
                </select>
              </label>

              <label className="cal-settings-row">
                <span>New Day Planner blocks</span>
                <select
                  value={settingsBlockFormat}
                  onChange={(ev) => setSettingsBlockFormat(ev.target.value as DayPlannerEventFormat)}
                  disabled={vaultConfig?.readOnly}
                >
                  <option value="bullet">Event (plain bullet, no checkbox)</option>
                  <option value="task">Task (checkbox: - [ ])</option>
                </select>
              </label>

              <fieldset className="cal-settings-fieldset" disabled={vaultConfig?.readOnly}>
                <legend>
                  <label className="cal-settings-check">
                    <input
                      type="checkbox"
                      checked={monthlyEnabled}
                      onChange={(ev) => setMonthlyEnabled(ev.target.checked)}
                    />
                    <span>Enable Monthly Notes</span>
                  </label>
                </legend>
                {monthlyEnabled && (
                  <div className="cal-settings-fields">
                    <label>
                      <span>Format</span>
                      <input
                        type="text"
                        value={monthlyFormat}
                        onChange={(ev) => setMonthlyFormat(ev.target.value)}
                        placeholder="YYYY-MM"
                      />
                    </label>
                    <label>
                      <span>Folder</span>
                      <input
                        type="text"
                        value={monthlyFolder}
                        onChange={(ev) => setMonthlyFolder(ev.target.value)}
                        placeholder="Periodic/Monthly"
                      />
                    </label>
                    <label>
                      <span>Template</span>
                      <input
                        type="text"
                        value={monthlyTemplate}
                        onChange={(ev) => setMonthlyTemplate(ev.target.value)}
                        placeholder="Templates/Monthly.md"
                      />
                    </label>
                  </div>
                )}
              </fieldset>

              <fieldset className="cal-settings-fieldset" disabled={vaultConfig?.readOnly}>
                <legend>
                  <label className="cal-settings-check">
                    <input
                      type="checkbox"
                      checked={yearlyEnabled}
                      onChange={(ev) => setYearlyEnabled(ev.target.checked)}
                    />
                    <span>Enable Yearly Notes</span>
                  </label>
                </legend>
                {yearlyEnabled && (
                  <div className="cal-settings-fields">
                    <label>
                      <span>Format</span>
                      <input
                        type="text"
                        value={yearlyFormat}
                        onChange={(ev) => setYearlyFormat(ev.target.value)}
                        placeholder="YYYY"
                      />
                    </label>
                    <label>
                      <span>Folder</span>
                      <input
                        type="text"
                        value={yearlyFolder}
                        onChange={(ev) => setYearlyFolder(ev.target.value)}
                        placeholder="Periodic/Yearly"
                      />
                    </label>
                    <label>
                      <span>Template</span>
                      <input
                        type="text"
                        value={yearlyTemplate}
                        onChange={(ev) => setYearlyTemplate(ev.target.value)}
                        placeholder="Templates/Yearly.md"
                      />
                    </label>
                  </div>
                )}
              </fieldset>

              <div className="cal-settings-actions">
                <button
                  type="submit"
                  className="notes-btn small primary"
                  disabled={savingSettings || vaultConfig?.readOnly}
                >
                  {savingSettings ? 'Saving…' : 'Save settings'}
                </button>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => setSettingsOpen(false)}
                >
                  Close
                </button>
              </div>
            </div>

            {data && (
              <div className="cal-settings-section readonly">
                <h4>Obsidian Sources (read-only)</h4>
                <dl className="cal-sources-list">
                  <dt>Daily notes</dt>
                  <dd>
                    <code>{data.dailyNotes.format}</code>
                    {data.dailyNotes.folder ? ` in ${data.dailyNotes.folder}/` : ' (vault root)'}
                  </dd>
                  <dt>Weekly notes (Calendar)</dt>
                  <dd>
                    <code>{data.calendarPlugin.weeklyNoteFormat}</code>
                    {data.calendarPlugin.weeklyNoteFolder
                      ? ` in ${data.calendarPlugin.weeklyNoteFolder}/`
                      : ' (vault root)'}
                    {' · week starts '}
                    {WEEKDAY_SHORT[data.weekStartDow]}
                  </dd>
                  <dt>Day Planner</dt>
                  <dd>
                    Heading:{' '}
                    <code>
                      {data.dayPlanner.plannerHeading
                        ? `${'#'.repeat(data.dayPlanner.plannerHeadingLevel)} ${data.dayPlanner.plannerHeading}`
                        : '(entire daily note)'}
                    </code>
                    {` · ${data.dayPlanner.timestampFormat} · ${data.dayPlanner.snapStepMinutes}m snap`}
                  </dd>
                </dl>
              </div>
            )}
          </div>
        </form>
      )}

      {error && (
        <div className="error-box cal-banner" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="notes-watcher-banner cal-banner" role="status">
          <span>{notice}</span>
          <button type="button" className="notes-btn small" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {loading && !data ? (
        <div className="spinner">Loading calendar…</div>
      ) : !data ? null : (
        <div className="cal-body">
          {/* ================= YEAR VIEW (Desktop) ================= */}
          {effectiveMode === 'year' && (
            <div className="cal-year-grid" data-testid="calendar-year-view">
              {Array.from({ length: 12 }, (_, idx) => {
                const m = idx + 1;
                const miniWeeks = buildMonthCalendarGrid(anchorYear, m, weekStartDow);
                const monthKey = `${String(anchorYear).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
                const monthlyEntry = monthlyMap.get(monthKey);

                return (
                  <div key={m} className="cal-mini-month">
                    <div className="cal-mini-month-head">
                      <button
                        type="button"
                        className="cal-mini-month-title"
                        onClick={() => jumpToMonth(anchorYear, m)}
                      >
                        {MONTH_NAMES[idx]}
                      </button>
                      {data.monthlyNote.enabled && (
                        <button
                          type="button"
                          className={`cal-mini-periodic-btn${monthlyEntry?.exists ? ' exists' : ''}`}
                          onClick={() => void handleOpenPeriodicNote('monthly', `${monthKey}-01`)}
                          title={
                            monthlyEntry?.exists
                              ? `Open monthly note (${monthlyEntry.path})`
                              : 'Create monthly note'
                          }
                        >
                          <Icon name="file" size={11} />
                        </button>
                      )}
                    </div>
                    <div className="cal-mini-weekdays">
                      {weekdayOrder.map((dow) => (
                        <span key={dow} className="cal-mini-weekday">
                          {WEEKDAY_MIN[dow]}
                        </span>
                      ))}
                    </div>
                    <div className="cal-mini-days">
                      {miniWeeks.map((week) =>
                        week.days.map((cell) => {
                          if (!cell.inCurrentMonth) {
                            return <span key={cell.date} className="cal-mini-day outside" />;
                          }
                          const summary = dayMap.get(cell.date);
                          const hasNote = summary?.dailyNoteExists ?? false;
                          const taskCount = summary?.taskCount ?? 0;
                          const shade = taskShadeLevel(taskCount);
                          const isToday = cell.date === todayIso;
                          return (
                            <button
                              key={cell.date}
                              type="button"
                              className={`cal-mini-day shade-${shade}${isToday ? ' today' : ''}${hasNote ? ' has-note' : ''}`}
                              data-date={cell.date}
                              data-has-note={hasNote ? 'true' : 'false'}
                              data-task-count={taskCount}
                              title={`${cell.date}${hasNote ? ' · Daily note' : ''}${taskCount > 0 ? ` · ${taskCount} ${taskCount === 1 ? 'task' : 'tasks'}` : ''}`}
                              onClick={() => void handleOpenPeriodicNote('daily', cell.date)}
                            >
                              <span>{cell.dayOfMonth}</span>
                              {hasNote && <span className="cal-note-dot" aria-hidden="true" />}
                            </button>
                          );
                        }),
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* ================= MONTH VIEW (Desktop + Phone) ================= */}
          {effectiveMode === 'month' && (
            <div className="cal-month-wrap" data-testid="calendar-month-view">
              <div className="cal-month-grid-head">
                <div className="cal-weeknum-head" title="Weekly notes">
                  Wk
                </div>
                {weekdayOrder.map((dow) => (
                  <div key={dow} className="cal-weekday-head">
                    {isDesktop ? WEEKDAY_SHORT[dow] : WEEKDAY_MIN[dow]}
                  </div>
                ))}
              </div>

              <div className="cal-month-weeks">
                {monthWeeks.map((week) => {
                  const weeklyInfo = weeklyMap.get(week.weekStartIso);
                  return (
                    <div key={week.weekStartIso} className="cal-month-week-row">
                      <button
                        type="button"
                        className={`cal-weeknum-btn${weeklyInfo?.exists ? ' exists' : ''}`}
                        data-week-start={week.weekStartIso}
                        data-week-number={week.weekNumber}
                        title={
                          weeklyInfo?.exists
                            ? `Open weekly note W${week.weekNumber} (${weeklyInfo.path})`
                            : `Create weekly note W${week.weekNumber}`
                        }
                        onClick={() => void handleOpenPeriodicNote('weekly', week.weekStartIso)}
                      >
                        <span>W{week.weekNumber}</span>
                        {weeklyInfo?.exists && <span className="cal-note-dot" aria-hidden="true" />}
                      </button>

                      {week.days.map((cell) => {
                        const summary = dayMap.get(cell.date);
                        const hasNote = summary?.dailyNoteExists ?? false;
                        const dayTasks = tasksByDate.get(cell.date) ?? [];
                        const isToday = cell.date === todayIso;
                        const isSelected = !isDesktop && cell.date === selectedDate;
                        const isDropTarget = dragOverDate === cell.date;

                        return (
                          <div
                            key={cell.date}
                            className={`cal-month-cell${cell.inCurrentMonth ? '' : ' outside'}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}${isDropTarget ? ' drop-target' : ''}`}
                            data-date={cell.date}
                            data-has-note={hasNote ? 'true' : 'false'}
                            onDragOver={(ev) => handleDayDragOver(ev, cell.date)}
                            onDragLeave={() => {
                              if (dragOverDate === cell.date) setDragOverDate(null);
                            }}
                            onDrop={(ev) => handleDayDrop(ev, cell.date)}
                            onClick={() => {
                              if (!isDesktop) setSelectedDate(cell.date);
                            }}
                          >
                            <div className="cal-cell-head">
                              <button
                                type="button"
                                className={`cal-date-btn${hasNote ? ' has-note' : ''}`}
                                title={
                                  hasNote
                                    ? `Open daily note (${summary?.dailyNotePath})`
                                    : `Create daily note for ${cell.date}`
                                }
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  if (!isDesktop && selectedDate !== cell.date) {
                                    setSelectedDate(cell.date);
                                    return;
                                  }
                                  void handleOpenPeriodicNote('daily', cell.date);
                                }}
                              >
                                <span>{cell.dayOfMonth}</span>
                                {hasNote && <span className="cal-note-dot" aria-hidden="true" />}
                              </button>
                              {isDesktop && (
                                <button
                                  type="button"
                                  className="cal-cell-day-jump"
                                  title={`Open ${cell.date} in Day view`}
                                  aria-label={`Open ${cell.date} in Day view`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    jumpToDay(cell.date);
                                  }}
                                >
                                  <Icon name="clock" size={11} />
                                </button>
                              )}
                            </div>

                            {isDesktop ? (
                              <div className="cal-cell-tasks">
                                {dayTasks.slice(0, 4).map((entry) => renderTaskPill(entry, true))}
                                {dayTasks.length > 4 && (
                                  <button
                                    type="button"
                                    className="cal-cell-more"
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      jumpToDay(cell.date);
                                    }}
                                  >
                                    +{dayTasks.length - 4} more
                                  </button>
                                )}
                              </div>
                            ) : (
                              dayTasks.length > 0 && (
                                <div className="cal-phone-count" aria-label={`${dayTasks.length} tasks`}>
                                  {dayTasks.length}
                                </div>
                              )
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>

              {/* Phone agenda panel for selected date under Month grid */}
              {!isDesktop && (
                <div className="cal-phone-agenda" data-testid="calendar-phone-agenda">
                  <div className="cal-phone-agenda-head">
                    <strong>{formatPeriodTitle('day', selectedDate, weekStartDow)}</strong>
                    <div className="cal-phone-agenda-actions">
                      <button
                        type="button"
                        className="notes-btn small"
                        onClick={() => jumpToDay(selectedDate)}
                      >
                        Day view
                      </button>
                      <button
                        type="button"
                        className="notes-btn small primary"
                        onClick={() => void handleOpenPeriodicNote('daily', selectedDate)}
                      >
                        {dayMap.get(selectedDate)?.dailyNoteExists ? 'Open note' : 'Create note'}
                      </button>
                    </div>
                  </div>
                  {(tasksByDate.get(selectedDate) ?? []).length === 0 ? (
                    <p className="cal-empty-hint">No tasks dated for this day.</p>
                  ) : (
                    <div className="cal-task-list">
                      {(tasksByDate.get(selectedDate) ?? []).map((entry) => renderTaskPill(entry))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ================= WEEK VIEW (Desktop) ================= */}
          {effectiveMode === 'week' && dayPlannerConfig && (
            <div className="cal-week-wrap" data-testid="calendar-week-view">
              <div className="cal-week-header">
                <button
                  type="button"
                  className={`cal-weeknum-btn corner${weeklyMap.get(activeWeekInfo.weekStartIso)?.exists ? ' exists' : ''}`}
                  title={`Open or create weekly note W${activeWeekInfo.week}`}
                  onClick={() => void handleOpenPeriodicNote('weekly', activeWeekInfo.weekStartIso)}
                >
                  W{activeWeekInfo.week}
                </button>
                <div className="cal-week-col-headers">
                  {weekDates.map((dateIso) => {
                    const parts = isoDateToLocalDateParts(dateIso);
                    const summary = dayMap.get(dateIso);
                    const hasNote = summary?.dailyNoteExists ?? false;
                    const isToday = dateIso === todayIso;
                    return (
                      <div
                        key={dateIso}
                        className={`cal-week-col-head${isToday ? ' today' : ''}`}
                        data-date={dateIso}
                      >
                        <button
                          type="button"
                          className={`cal-date-btn${hasNote ? ' has-note' : ''}`}
                          title={hasNote ? `Open ${summary?.dailyNotePath}` : `Create daily note for ${dateIso}`}
                          onClick={() => void handleOpenPeriodicNote('daily', dateIso)}
                        >
                          <span className="cal-week-dow">{WEEKDAY_SHORT[parts.dayOfWeek]}</span>
                          <span className="cal-week-dom">{parts.day}</span>
                          {hasNote && <span className="cal-note-dot" aria-hidden="true" />}
                        </button>
                        <button
                          type="button"
                          className="cal-cell-day-jump"
                          title={`Focus ${dateIso} in Day view`}
                          aria-label={`Focus ${dateIso} in Day view`}
                          onClick={() => jumpToDay(dateIso)}
                        >
                          <Icon name="expand" size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* All-day dated tasks strip (drag across day columns to reschedule) */}
              <div className="cal-week-allday">
                <div className="cal-week-allday-gutter">Tasks</div>
                <div className="cal-week-allday-cols">
                  {weekDates.map((dateIso) => {
                    const dayTasks = tasksByDate.get(dateIso) ?? [];
                    const isDropTarget = dragOverDate === dateIso;
                    return (
                      <div
                        key={dateIso}
                        className={`cal-week-allday-cell${isDropTarget ? ' drop-target' : ''}`}
                        data-allday-date={dateIso}
                        onDragOver={(ev) => handleDayDragOver(ev, dateIso)}
                        onDragLeave={() => {
                          if (dragOverDate === dateIso) setDragOverDate(null);
                        }}
                        onDrop={(ev) => handleDayDrop(ev, dateIso)}
                      >
                        {dayTasks.map((entry) => renderTaskPill(entry, true))}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 7-column Day Planner timeline */}
              <DayPlannerTimeline
                columns={weekDates.map((date) => ({ date }))}
                blocksByDate={blocksByDate}
                dayPlanner={dayPlannerConfig}
                todayIso={todayIso}
                nowMinutes={clock.nowMinutes}
                isDesktop={isDesktop}
                busyBlockId={busyKey}
                onMoveOrResizeBlock={handleMoveOrResizeBlock}
                onToggleBlock={handleToggleBlock}
                onCreateBlock={handleCreateBlock}
                onOpenBlockNote={(p) => onNavigateNote(p)}
              />
            </div>
          )}

          {/* ================= DAY VIEW (Desktop + Phone) ================= */}
          {effectiveMode === 'day' && dayPlannerConfig && (
            <div
              ref={dayLayoutRef}
              className={`cal-day-layout${isResizingSplit ? ' resizing-split' : ''}`}
              style={
                isDesktop
                  ? {
                      gridTemplateColumns: `minmax(220px, ${effectiveDayScheduleRatio}fr) 6px minmax(220px, ${dayNoteRatio}fr)`,
                    }
                  : undefined
              }
              data-testid="calendar-day-view"
            >
              <div
                ref={dayScheduleRef}
                className={`cal-day-schedule${isResizingTasks ? ' resizing-tasks' : ''}`}
              >
                <div className="cal-day-subbar">
                  <button
                    type="button"
                    className={`cal-weeknum-btn inline${weeklyMap.get(activeWeekInfo.weekStartIso)?.exists ? ' exists' : ''}`}
                    onClick={() => void handleOpenPeriodicNote('weekly', activeWeekInfo.weekStartIso)}
                    title={`Open or create weekly note W${activeWeekInfo.week}`}
                  >
                    W{activeWeekInfo.week}
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => void handleOpenPeriodicNote('daily', anchorDate)}
                  >
                    {activeDaySummary?.dailyNoteExists ? 'Open daily note' : 'Create daily note'}
                  </button>
                  {isDesktop && (
                    <span className="cal-day-hint">
                      Drag blocks to move/resize · drag empty slot to add
                    </span>
                  )}
                </div>

                {/* Day's dated tasks */}
                <div
                  ref={dayTasksBoxRef}
                  className="cal-day-tasks-box"
                  style={isDesktop ? { height: `${effectiveDayTasksHeight}px` } : undefined}
                  data-testid="cal-day-tasks-box"
                >
                  <div className="cal-day-section-head">
                    <span>Tasks ({(tasksByDate.get(anchorDate) ?? []).length})</span>
                  </div>
                  {(tasksByDate.get(anchorDate) ?? []).length === 0 ? (
                    <p className="cal-empty-hint">No tasks due, scheduled, or starting today.</p>
                  ) : (
                    <div className="cal-task-list">
                      {(tasksByDate.get(anchorDate) ?? []).map((entry) => renderTaskPill(entry))}
                    </div>
                  )}
                </div>

                {isDesktop && (
                  <div
                    className={`cal-day-tasks-resizer${isResizingTasks ? ' resizing' : ''}`}
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label="Resize tasks panel"
                    aria-valuenow={effectiveDayTasksHeight}
                    aria-valuemin={MIN_DAY_TASKS_HEIGHT_PX}
                    aria-valuemax={MAX_DAY_TASKS_HEIGHT_PX}
                    tabIndex={0}
                    title="Drag to resize tasks panel (double-click or Home to reset)"
                    data-testid="cal-day-tasks-resizer"
                    onPointerDown={(e) => {
                      e.preventDefault();
                      const measured = dayTasksBoxRef.current?.getBoundingClientRect().height;
                      const startHeight =
                        measured && measured > 0 ? Math.round(measured) : effectiveDayTasksHeight;
                      tasksDragRef.current = { startY: e.clientY, startHeight };
                      setDragTasksHeight(startHeight);
                    }}
                    onDoubleClick={() => setDayTasksHeight(DEFAULT_DAY_TASKS_HEIGHT_PX)}
                    onKeyDown={(e) => {
                      const step = e.shiftKey ? 48 : 24;
                      const scheduleHeight = dayScheduleRef.current?.getBoundingClientRect().height;
                      if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        setDayTasksHeight(
                          clampDayTasksHeight(effectiveDayTasksHeight + step, scheduleHeight),
                        );
                      } else if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        setDayTasksHeight(
                          clampDayTasksHeight(effectiveDayTasksHeight - step, scheduleHeight),
                        );
                      } else if (e.key === 'Home') {
                        e.preventDefault();
                        setDayTasksHeight(DEFAULT_DAY_TASKS_HEIGHT_PX);
                      }
                    }}
                  />
                )}

                {/* Single-day Day Planner timeline */}
                <div className="cal-day-timeline-box">
                  <DayPlannerTimeline
                    columns={[{ date: anchorDate }]}
                    blocksByDate={blocksByDate}
                    dayPlanner={dayPlannerConfig}
                    todayIso={todayIso}
                    nowMinutes={clock.nowMinutes}
                    isDesktop={isDesktop}
                    busyBlockId={busyKey}
                    onMoveOrResizeBlock={handleMoveOrResizeBlock}
                    onToggleBlock={handleToggleBlock}
                    onCreateBlock={handleCreateBlock}
                    onOpenBlockNote={(p) => onNavigateNote(p)}
                  />
                </div>
              </div>

              {isDesktop && (
                <div
                  className={`cal-day-split-resizer${isResizingSplit ? ' resizing' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize schedule and daily note split"
                  aria-valuenow={Math.round(effectiveDayScheduleRatio * 100)}
                  aria-valuemin={Math.round(MIN_DAY_SCHEDULE_RATIO * 100)}
                  aria-valuemax={Math.round(MAX_DAY_SCHEDULE_RATIO * 100)}
                  tabIndex={0}
                  title="Drag to resize schedule and daily note panes (double-click or Home to reset)"
                  data-testid="cal-day-split-resizer"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    splitDragRef.current = true;
                    setDragScheduleRatio(effectiveDayScheduleRatio);
                  }}
                  onDoubleClick={() => setDayScheduleRatio(DEFAULT_DAY_SCHEDULE_RATIO)}
                  onKeyDown={(e) => {
                    const step = e.shiftKey ? 0.06 : 0.03;
                    const layoutWidth = dayLayoutRef.current?.getBoundingClientRect().width;
                    if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      setDayScheduleRatio(
                        clampDayScheduleRatio(effectiveDayScheduleRatio + step, layoutWidth),
                      );
                    } else if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      setDayScheduleRatio(
                        clampDayScheduleRatio(effectiveDayScheduleRatio - step, layoutWidth),
                      );
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      setDayScheduleRatio(DEFAULT_DAY_SCHEDULE_RATIO);
                    }
                  }}
                />
              )}

              {/* Daily Note beside the timeline */}
              <aside className="cal-day-note-pane" data-testid="calendar-day-note-pane">
                <div className="cal-day-note-head">
                  <span className="cal-day-note-title" title={activeDaySummary?.expectedDailyNotePath}>
                    {activeDaySummary?.dailyNotePath ?? activeDaySummary?.expectedDailyNotePath ?? `${anchorDate}.md`}
                  </span>
                  <div className="cal-day-note-actions">
                    {dailyDoc && (
                      <>
                        {dailyNoteMode === 'edit' && (
                          <span className={`cal-day-note-status${dailyConflict ? ' conflict' : dailyDirty ? ' dirty' : ''}`}>
                            {dailyConflict
                              ? 'Conflict'
                              : dailySaving
                                ? 'Saving…'
                                : dailyDirty
                                  ? 'Unsaved'
                                  : 'Saved'}
                          </span>
                        )}
                        {dailyConflict && (
                          <button
                            type="button"
                            className="notes-btn small"
                            onClick={() => void loadDayNote({ forceResetDraft: true })}
                          >
                            Reload
                          </button>
                        )}
                        {dailyNoteMode === 'edit' && dailyDirty && !dailyConflict && (
                          <button
                            type="button"
                            className="notes-btn small primary"
                            disabled={dailySaving}
                            onClick={() => void saveDailyNote()}
                          >
                            Save
                          </button>
                        )}
                        <button
                          type="button"
                          className={`notes-btn small${dailyNoteMode === 'read' ? ' active' : ''}`}
                          onClick={() => handleSwitchDailyNoteMode('read')}
                        >
                          Markdown
                        </button>
                        <button
                          type="button"
                          className={`notes-btn small${dailyNoteMode === 'edit' ? ' active' : ''}`}
                          onClick={() => handleSwitchDailyNoteMode('edit')}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          className="notes-btn small primary"
                          onClick={() => onNavigateNote(dailyDoc.path)}
                        >
                          Open
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className={`cal-day-note-body${dailyNoteMode === 'edit' && dailyDoc ? ' editing' : ''}`}>
                  {dailyDocLoading ? (
                    <div className="spinner">Loading daily note…</div>
                  ) : dailyDoc ? (
                    dailyNoteMode === 'edit' ? (
                      <textarea
                        className="cal-day-note-editor"
                        aria-label={`Edit ${dailyDoc.path}`}
                        value={dailyDraft}
                        onChange={(ev) => setDailyDraft(ev.target.value)}
                        onKeyDown={handleDailyEditorKeyDown}
                        spellCheck={false}
                      />
                    ) : (
                      <article
                        className="notes-reader answer cal-day-note-reader"
                        dangerouslySetInnerHTML={{ __html: dailyNoteHtml }}
                      />
                    )
                  ) : (
                    <div className="cal-day-note-empty">
                      <p>No daily note yet for {anchorDate}.</p>
                      <button
                        type="button"
                        className="notes-btn small primary"
                        disabled={busyKey === `open:daily:${anchorDate}`}
                        onClick={() =>
                          void handleOpenPeriodicNote('daily', anchorDate, { stayInDayView: true })
                        }
                      >
                        Create daily note
                      </button>
                    </div>
                  )}
                </div>
              </aside>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
