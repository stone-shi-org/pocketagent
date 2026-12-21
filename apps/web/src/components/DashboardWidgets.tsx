import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  addDaysIso,
  buildMonthCalendarGrid,
  CALENDAR_VIRTUAL_PATH,
  formatIsoDateParts,
  isSafeBookmarkUrl,
  isValidIsoDate,
  normalizeBookmarkItems,
  normalizeTaskTag,
  parseCanvasDocument,
  resolveLocalDateParts,
  resolveWidgetHeightPx,
  startOfWeekIso,
  taskTagMatches,
  WIDGET_FORMAT_ID,
  WIDGET_SUPPORTED_VERSION,
  WIDGET_TYPE_LABELS,
  type CalendarDaySummary,
  type CalendarRangeResponse,
  type DayPlannerBlock,
  type DayPlannerEventFormat,
  type DocFileEntry,
  type NoteBacklinksResponse,
  type NoteCaptureTarget,
  type NoteCaptureTaskDestination,
  type NoteDocumentResponse,
  type NoteLocalLinksResponse,
  type NoteTaskItem,
  type NoteTasksQueryResponse,
  type NoteVaultInfo,
  type ParsedDashboardWidgetBlock,
  type VaultConfigResponse,
  type VaultIconsResponse,
  type VaultIndexNoteItem,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { extractHeadingSection } from '../notes/note-markdown.js';
import {
  baseNameOf,
  parentDirOf,
  resolveWikilinkTarget,
  stripMarkdownExtension,
} from '../notes/wikilink-resolver.js';
import { DayPlannerTimeline } from './DayPlannerTimeline.js';
import { NeedsNewerVersionCard, NewerVersionNotice } from './FormatVersionNotices.js';
import { Icon } from './Icon.js';
import { JsonCanvasRenderer } from './JsonCanvasRenderer.js';
import KanbanBoardView from './KanbanBoardView.js';
import { NotesQuickCaptureSheet } from './NotesQuickCaptureSheet.js';
import { NoteViewErrorBoundary } from './NoteViewErrorBoundary.js';
import { VaultIcon } from './VaultIcon.js';

/**
 * PA-211 (Notes v2 9): Dashboard widget renderers covering all 10 v1 widget
 * types, reusing earlier Notes v2 components (`KanbanBoardView`,
 * `DayPlannerTimeline`, `JsonCanvasRenderer`, `NotesQuickCaptureSheet`,
 * `VaultIcon`, `renderMarkdown`, PA-203 task APIs, PA-193 link index).
 */

export interface DashboardWidgetSharedContext {
  vaultId: string;
  dashboardPath: string;
  entries: readonly DocFileEntry[];
  vaultConfig: VaultConfigResponse | null;
  vault?: NoteVaultInfo | null;
  iconsData?: VaultIconsResponse | null;
  refreshNonce?: number;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onShowSource?: () => void;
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

const WEEKDAY_MIN = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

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

function formatRelativeModified(mtimeMs: number): string {
  const diffMs = Math.max(0, Date.now() - mtimeMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  try {
    return new Date(mtimeMs).toLocaleDateString();
  } catch {
    return `${days}d ago`;
  }
}

function resolveVaultTargetPath(
  rawTarget: string,
  entries: readonly DocFileEntry[],
  fromPath: string,
): string | null {
  const cleaned = rawTarget
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!cleaned) return null;
  const exact = entries.find((e) => !e.isDir && e.path === cleaned);
  if (exact) return exact.path;
  const lower = cleaned.toLowerCase();
  const ci = entries.find((e) => !e.isDir && e.path.toLowerCase() === lower);
  if (ci) return ci.path;
  const wiki = resolveWikilinkTarget(cleaned, entries, fromPath);
  if (wiki.resolved) return wiki.path;
  // Also allow returning the cleaned path when entries haven't loaded yet.
  return cleaned;
}

function getStringOption(options: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const val = options[k];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function getNumberOption(
  options: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = options[key];
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function getBooleanOption(options: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const raw = options[key];
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

// ---- 1. Tasks Widget --------------------------------------------------------

export interface TasksWidgetBodyProps {
  vaultId: string;
  query: string;
  limit?: number;
  showNewTask?: boolean;
  taskDestination?: NoteCaptureTaskDestination;
  boardPath?: string;
  boardLane?: string;
  dailyHeading?: string;
  vault?: NoteVaultInfo | null;
  refreshNonce?: number;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
}

export function TasksWidgetBody({
  vaultId,
  query,
  limit = 50,
  showNewTask = true,
  taskDestination,
  boardPath,
  boardLane,
  dailyHeading,
  vault,
  refreshNonce = 0,
  onNavigateNote,
}: TasksWidgetBodyProps): JSX.Element {
  const api = useHostApi();
  const [result, setResult] = useState<NoteTasksQueryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [vaultsList, setVaultsList] = useState<NoteVaultInfo[]>(() => (vault ? [vault] : []));

  const loadTasks = useCallback(async () => {
    try {
      const res = await api.queryVaultTasks(vaultId, query, limit);
      setResult(res);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load tasks.');
    } finally {
      setLoading(false);
    }
  }, [api, vaultId, query, limit]);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks, refreshNonce]);

  const handleOpenQuickTask = (): void => {
    if (vaultsList.length === 0) {
      void api
        .listVaults()
        .then((res) => setVaultsList(res.vaults))
        .catch(() => undefined);
    }
    setQuickTaskOpen(true);
  };

  const handleToggleTask = async (task: NoteTaskItem): Promise<void> => {
    const key = `${task.path}:${task.line}`;
    setTogglingKey(key);
    try {
      await api.toggleVaultTask(vaultId, {
        path: task.path,
        line: task.line,
        baseVersion: task.fileVersion,
      });
      await loadTasks();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not toggle task.');
      await loadTasks();
    } finally {
      setTogglingKey(null);
    }
  };

  const renderTaskRow = (task: NoteTaskItem): JSX.Element => {
    const key = `${task.path}:${task.line}`;
    const isDone = task.status === 'done';
    const isCancelled = task.status === 'cancelled';
    return (
      <li key={key} className={`pa-widget-task-row${isDone ? ' done' : ''}${isCancelled ? ' cancelled' : ''}`}>
        <input
          type="checkbox"
          className="pa-widget-task-checkbox"
          checked={isDone}
          disabled={togglingKey === key}
          aria-label={`Toggle task: ${task.text || task.path}`}
          onChange={() => void handleToggleTask(task)}
        />
        <div className="pa-widget-task-main">
          <span className="pa-widget-task-text">{task.text || '(untitled task)'}</span>
          <div className="pa-widget-task-meta">
            {task.priority && (
              <span className={`pa-widget-task-pill priority-${task.priority}`}>{task.priority}</span>
            )}
            {task.due && <span className="pa-widget-task-pill due">due {task.due}</span>}
            {task.scheduled && !task.due && (
              <span className="pa-widget-task-pill scheduled">sched {task.scheduled}</span>
            )}
            {task.repeat && <span className="pa-widget-task-pill repeat">{task.repeat}</span>}
            <button
              type="button"
              className="pa-widget-task-source"
              onClick={() => onNavigateNote?.(task.path)}
              title={task.path}
            >
              {stripMarkdownExtension(baseNameOf(task.path))}
            </button>
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className="pa-widget-tasks" data-widget-type="tasks">
      {showNewTask && (
        <div className="pa-widget-inline-toolbar">
          <span className="pa-widget-count">
            {result ? `${result.total} ${result.total === 1 ? 'task' : 'tasks'}` : ''}
          </span>
          <button
            type="button"
            className="notes-btn small"
            onClick={handleOpenQuickTask}
          >
            <Icon name="plus" size={13} />
            <span>New task</span>
          </button>
        </div>
      )}

      {error && (
        <div className="pa-widget-error" role="alert">
          {error}
        </div>
      )}

      {result && result.unsupportedLines.length > 0 && (
        <div className="pa-widget-notice" role="status">
          Unsupported query {result.unsupportedLines.length === 1 ? 'clause' : 'clauses'}:{' '}
          {result.unsupportedLines.map((u) => `"${u.text}"`).join(', ')}
        </div>
      )}

      {loading && !result ? (
        <div className="pa-widget-empty">Loading tasks…</div>
      ) : !result || result.tasks.length === 0 ? (
        <div className="pa-widget-empty">No matching tasks.</div>
      ) : result.groups && result.groups.length > 0 ? (
        <div className="pa-widget-task-groups">
          {result.groups.map((grp) => (
            <div key={grp.key} className="pa-widget-task-group">
              <div className="pa-widget-task-group-title">{grp.label}</div>
              <ul className="pa-widget-task-list">{grp.tasks.map(renderTaskRow)}</ul>
            </div>
          ))}
        </div>
      ) : (
        <ul className="pa-widget-task-list">{result.tasks.map(renderTaskRow)}</ul>
      )}

      {quickTaskOpen && vaultsList.length > 0 && (
        <NotesQuickCaptureSheet
          vaults={vaultsList}
          initialVaultId={vaultId}
          initialTarget="task"
          initialTaskDestination={taskDestination}
          initialBoardPath={boardPath || null}
          initialBoardLane={boardLane || null}
          initialDailyHeading={dailyHeading || null}
          onClose={() => setQuickTaskOpen(false)}
          onCaptured={() => {
            void loadTasks();
          }}
          onApiError={() => undefined}
        />
      )}
    </div>
  );
}

// ---- 2. Day Planner Widget --------------------------------------------------

function DayPlannerWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();
  const { todayIso, nowMinutes } = useMemo(() => getBrowserTodayParts(), []);
  const rawDate = getStringOption(options, 'date');
  const targetDate = rawDate && rawDate !== 'today' && isValidIsoDate(rawDate) ? rawDate : todayIso;

  const [calData, setCalData] = useState<CalendarRangeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyBlockId, setBusyBlockId] = useState<string | null>(null);

  const loadDay = useCallback(async () => {
    try {
      const tz = getBrowserTzParams();
      const res = await api.getVaultCalendar(ctx.vaultId, {
        from: targetDate,
        to: targetDate,
        includeBlocks: true,
        ...tz,
      });
      setCalData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load Day Planner.');
    } finally {
      setLoading(false);
    }
  }, [api, ctx.vaultId, targetDate]);

  useEffect(() => {
    void loadDay();
  }, [loadDay, ctx.refreshNonce]);

  const blocksByDate = useMemo(() => {
    const map = new Map<string, DayPlannerBlock[]>();
    if (calData) {
      for (const blk of calData.blocks) {
        let arr = map.get(blk.date);
        if (!arr) {
          arr = [];
          map.set(blk.date, arr);
        }
        arr.push(blk);
      }
    }
    return map;
  }, [calData]);

  const handleMoveOrResize = async (
    block: DayPlannerBlock,
    nextStartMinutes: number,
    nextEndMinutes: number,
  ): Promise<void> => {
    setBusyBlockId(block.id);
    try {
      await api.updateDayPlannerBlock(ctx.vaultId, {
        path: block.path,
        line: block.line,
        baseVersion: block.fileVersion,
        date: block.date,
        startMinutes: nextStartMinutes,
        endMinutes: nextEndMinutes,
      });
      await loadDay();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update block.');
    } finally {
      setBusyBlockId(null);
    }
  };

  const daySummary = calData?.days.find((d) => d.date === targetDate) ?? null;

  const handleToggleBlock = async (block: DayPlannerBlock): Promise<void> => {
    if (!block.isTask) return;
    setBusyBlockId(block.id);
    try {
      await api.updateDayPlannerBlock(ctx.vaultId, {
        path: block.path,
        line: block.line,
        baseVersion: block.fileVersion,
        date: block.date,
        toggleCompleted: true,
      });
      await loadDay();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not toggle block.');
    } finally {
      setBusyBlockId(null);
    }
  };

  const handleCreateBlock = async (
    date: string,
    startMinutes: number,
    endMinutes: number,
    title: string,
    format?: DayPlannerEventFormat,
  ): Promise<void> => {
    try {
      const tz = getBrowserTzParams();
      await api.createDayPlannerBlock(ctx.vaultId, {
        date,
        startMinutes,
        endMinutes,
        title,
        ...(format ? { format } : {}),
        baseVersion: daySummary?.dailyNoteExists ? (daySummary.dailyNoteVersion ?? undefined) : null,
        ...tz,
      });
      await loadDay();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create Day Planner block.');
    }
  };

  return (
    <div className="pa-widget-day-planner" data-widget-type="day-planner">
      <div className="pa-widget-inline-toolbar">
        <span className="pa-widget-muted">{targetDate}</span>
        <div className="pa-widget-inline-actions">
          {daySummary?.dailyNotePath && (
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => ctx.onNavigateNote?.(daySummary.dailyNotePath!)}
            >
              Daily note
            </button>
          )}
          <button
            type="button"
            className="notes-link-btn"
            onClick={() => ctx.onNavigateNote?.(CALENDAR_VIRTUAL_PATH)}
          >
            Full calendar
          </button>
        </div>
      </div>
      {error && (
        <div className="pa-widget-error" role="alert">
          {error}
        </div>
      )}
      {loading && !calData ? (
        <div className="pa-widget-empty">Loading timeline…</div>
      ) : calData ? (
        <div className="pa-widget-day-planner-wrap">
          <DayPlannerTimeline
            columns={[{ date: targetDate, label: targetDate === todayIso ? 'Today' : targetDate }]}
            blocksByDate={blocksByDate}
            dayPlanner={calData.dayPlanner}
            todayIso={todayIso}
            nowMinutes={nowMinutes}
            isDesktop={isDesktop}
            busyBlockId={busyBlockId}
            onMoveOrResizeBlock={handleMoveOrResize}
            onToggleBlock={handleToggleBlock}
            onCreateBlock={handleCreateBlock}
            onOpenBlockNote={(p) => ctx.onNavigateNote?.(p)}
          />
        </div>
      ) : null}
    </div>
  );
}

// ---- 3. Mini Calendar Widget (month or week) --------------------------------

function CalendarWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const viewMode: 'month' | 'week' =
    getStringOption(options, 'view').toLowerCase() === 'week' ? 'week' : 'month';
  const { todayIso } = useMemo(() => getBrowserTodayParts(), []);
  const [anchorDate, setAnchorDate] = useState(todayIso);
  const [selectedDate, setSelectedDate] = useState(todayIso);
  const [calData, setCalData] = useState<CalendarRangeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const weekStartDow = calData?.weekStartDow ?? 0;

  const { from, to, monthWeeks, weekDates } = useMemo(() => {
    const y = Number(anchorDate.slice(0, 4));
    const m = Number(anchorDate.slice(5, 7));
    if (viewMode === 'week') {
      const start = startOfWeekIso(anchorDate, weekStartDow);
      const dates = Array.from({ length: 7 }, (_, i) => addDaysIso(start, i));
      return { from: dates[0]!, to: dates[6]!, monthWeeks: [], weekDates: dates };
    }
    const weeks = buildMonthCalendarGrid(y, m, weekStartDow);
    const first = weeks[0]?.days[0]?.date ?? formatIsoDateParts(y, m, 1);
    const last = weeks[weeks.length - 1]?.days[6]?.date ?? anchorDate;
    return { from: first, to: last, monthWeeks: weeks, weekDates: [] };
  }, [anchorDate, viewMode, weekStartDow]);

  const loadRange = useCallback(async () => {
    try {
      const tz = getBrowserTzParams();
      const res = await api.getVaultCalendar(ctx.vaultId, {
        from,
        to,
        includeBlocks: false,
        ...tz,
      });
      setCalData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load calendar.');
    } finally {
      setLoading(false);
    }
  }, [api, ctx.vaultId, from, to]);

  useEffect(() => {
    void loadRange();
  }, [loadRange, ctx.refreshNonce]);

  const dayMap = useMemo(() => {
    const map = new Map<string, CalendarDaySummary>();
    if (calData) {
      for (const d of calData.days) map.set(d.date, d);
    }
    return map;
  }, [calData]);

  const handleShift = (delta: number): void => {
    if (viewMode === 'week') {
      setAnchorDate((prev) => addDaysIso(prev, delta * 7));
    } else {
      const y = Number(anchorDate.slice(0, 4));
      const m = Number(anchorDate.slice(5, 7));
      const d = new Date(Date.UTC(y, m - 1 + delta, 1));
      setAnchorDate(formatIsoDateParts(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    }
  };

  const handleOpenDayNote = async (date: string): Promise<void> => {
    const summary = dayMap.get(date);
    if (summary?.dailyNotePath) {
      ctx.onNavigateNote?.(summary.dailyNotePath);
      return;
    }
    try {
      const tz = getBrowserTzParams();
      const opened = await api.openPeriodicNote(ctx.vaultId, {
        kind: 'daily',
        date,
        createIfMissing: true,
        ...tz,
      });
      ctx.onNavigateNote?.(opened.path);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not open daily note.');
    }
  };

  const weekdayHeaders = useMemo(() => {
    const dow = ((Math.trunc(weekStartDow) % 7) + 7) % 7;
    return Array.from({ length: 7 }, (_, i) => WEEKDAY_MIN[(dow + i) % 7]!);
  }, [weekStartDow]);

  const headerLabel = useMemo(() => {
    const y = Number(anchorDate.slice(0, 4));
    const m = Number(anchorDate.slice(5, 7));
    if (viewMode === 'week') {
      return `${from} – ${to}`;
    }
    return `${MONTH_NAMES[m - 1] ?? ''} ${y}`;
  }, [anchorDate, viewMode, from, to]);

  const selectedSummary = dayMap.get(selectedDate) ?? null;

  return (
    <div className="pa-widget-calendar" data-widget-type="calendar" data-calendar-view={viewMode}>
      <div className="pa-widget-cal-head">
        <div className="pa-widget-cal-nav">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => handleShift(-1)}
            aria-label={viewMode === 'week' ? 'Previous week' : 'Previous month'}
          >
            <Icon name="chevron-left" size={13} />
          </button>
          <span className="pa-widget-cal-label">{headerLabel}</span>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => handleShift(1)}
            aria-label={viewMode === 'week' ? 'Next week' : 'Next month'}
          >
            <Icon name="chevron-right" size={13} />
          </button>
        </div>
        <div className="pa-widget-inline-actions">
          <button
            type="button"
            className="notes-link-btn"
            onClick={() => {
              setAnchorDate(todayIso);
              setSelectedDate(todayIso);
            }}
          >
            Today
          </button>
          <button
            type="button"
            className="notes-link-btn"
            onClick={() => ctx.onNavigateNote?.(CALENDAR_VIRTUAL_PATH)}
          >
            Open
          </button>
        </div>
      </div>

      {error && (
        <div className="pa-widget-error" role="alert">
          {error}
        </div>
      )}

      <div className="pa-widget-cal-weekdays">
        {weekdayHeaders.map((lbl, idx) => (
          <span key={idx} className="pa-widget-cal-wd">
            {lbl}
          </span>
        ))}
      </div>

      {loading && !calData ? (
        <div className="pa-widget-empty">Loading calendar…</div>
      ) : viewMode === 'week' ? (
        <div className="pa-widget-cal-grid">
          {weekDates.map((iso) => {
            const summary = dayMap.get(iso);
            const dayNum = Number(iso.slice(8, 10));
            const taskCount = summary?.taskCount ?? 0;
            return (
              <button
                key={iso}
                type="button"
                className={`pa-widget-cal-cell${iso === todayIso ? ' today' : ''}${iso === selectedDate ? ' selected' : ''}${summary?.dailyNotePath ? ' has-note' : ''}`}
                onClick={() => setSelectedDate(iso)}
                onDoubleClick={() => void handleOpenDayNote(iso)}
                title={`${iso}${taskCount > 0 ? ` · ${taskCount} tasks` : ''}`}
              >
                <span>{dayNum}</span>
                {taskCount > 0 && <span className="pa-widget-cal-dot" />}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="pa-widget-cal-grid">
          {monthWeeks.flatMap((w) =>
            w.days.map((cell) => {
              const summary = dayMap.get(cell.date);
              const taskCount = summary?.taskCount ?? 0;
              return (
                <button
                  key={cell.date}
                  type="button"
                  className={`pa-widget-cal-cell${cell.inCurrentMonth ? '' : ' outside'}${cell.date === todayIso ? ' today' : ''}${cell.date === selectedDate ? ' selected' : ''}${summary?.dailyNotePath ? ' has-note' : ''}`}
                  onClick={() => setSelectedDate(cell.date)}
                  onDoubleClick={() => void handleOpenDayNote(cell.date)}
                  title={`${cell.date}${taskCount > 0 ? ` · ${taskCount} tasks` : ''}`}
                >
                  <span>{cell.dayOfMonth}</span>
                  {taskCount > 0 && <span className="pa-widget-cal-dot" />}
                </button>
              );
            }),
          )}
        </div>
      )}

      <div className="pa-widget-cal-foot">
        <span className="pa-widget-muted">
          {selectedDate}
          {selectedSummary && selectedSummary.taskCount > 0
            ? ` · ${selectedSummary.taskCount} ${selectedSummary.taskCount === 1 ? 'task' : 'tasks'}`
            : ''}
        </span>
        <button
          type="button"
          className="notes-link-btn"
          onClick={() => void handleOpenDayNote(selectedDate)}
        >
          {selectedSummary?.dailyNotePath ? 'Open daily note' : 'Create daily note'}
        </button>
      </div>
    </div>
  );
}

// ---- 4. Embedded Kanban Widget ----------------------------------------------

function KanbanWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const rawPath = getStringOption(options, 'path', 'board');
  const resolvedPath = useMemo(
    () => (rawPath ? resolveVaultTargetPath(rawPath, ctx.entries, ctx.dashboardPath) : null),
    [rawPath, ctx.entries, ctx.dashboardPath],
  );
  const [boardDoc, setBoardDoc] = useState<NoteDocumentResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(resolvedPath));
  const [error, setError] = useState<string | null>(null);

  const loadBoard = useCallback(async () => {
    if (!resolvedPath) {
      setBoardDoc(null);
      setLoading(false);
      return;
    }
    try {
      const loaded = await api.readNote(ctx.vaultId, resolvedPath);
      setBoardDoc(loaded);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Could not load board "${resolvedPath}".`);
    } finally {
      setLoading(false);
    }
  }, [api, ctx.vaultId, resolvedPath]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard, ctx.refreshNonce]);

  const frontmatter = useMemo(
    () => parseFrontmatter(boardDoc?.content ?? ''),
    [boardDoc?.content],
  );

  if (!resolvedPath) {
    return <div className="pa-widget-empty">Set `path` to a Kanban board note (e.g. `Board.md`).</div>;
  }
  if (error) {
    return (
      <div className="pa-widget-error" role="alert">
        {error}
      </div>
    );
  }
  if (loading && !boardDoc) {
    return <div className="pa-widget-empty">Loading board…</div>;
  }
  if (!boardDoc) {
    return <div className="pa-widget-empty">Board not found.</div>;
  }

  return (
    <div className="pa-widget-kanban" data-widget-type="kanban">
      <div className="pa-widget-inline-toolbar">
        <span className="pa-widget-muted">{boardDoc.path}</span>
        <button
          type="button"
          className="notes-link-btn"
          onClick={() => ctx.onNavigateNote?.(boardDoc.path)}
        >
          Open board
        </button>
      </div>
      <div className="pa-widget-kanban-inner">
        <KanbanBoardView
          vaultId={ctx.vaultId}
          path={boardDoc.path}
          content={boardDoc.content}
          version={boardDoc.version}
          frontmatter={frontmatter}
          entries={ctx.entries}
          vaultConfig={ctx.vaultConfig}
          vault={ctx.vault}
          onNoteSaved={(saved) =>
            setBoardDoc((prev) =>
              prev ? { ...prev, content: saved.content, version: saved.version } : prev,
            )
          }
          onReloadNote={loadBoard}
          onNavigateNote={ctx.onNavigateNote}
        />
      </div>
    </div>
  );
}

// ---- 5. Embedded Canvas Widget ----------------------------------------------

function CanvasWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const rawPath = getStringOption(options, 'path', 'canvas');
  const resolvedPath = useMemo(
    () => (rawPath ? resolveVaultTargetPath(rawPath, ctx.entries, ctx.dashboardPath) : null),
    [rawPath, ctx.entries, ctx.dashboardPath],
  );
  const mode: 'static' | 'readonly' =
    getStringOption(options, 'mode').toLowerCase() === 'static' ? 'static' : 'readonly';

  const [canvasDoc, setCanvasDoc] = useState<NoteDocumentResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(resolvedPath));
  const [error, setError] = useState<string | null>(null);

  const loadCanvas = useCallback(async () => {
    if (!resolvedPath) {
      setCanvasDoc(null);
      setLoading(false);
      return;
    }
    try {
      const loaded = await api.readNote(ctx.vaultId, resolvedPath);
      setCanvasDoc(loaded);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Could not load canvas "${resolvedPath}".`);
    } finally {
      setLoading(false);
    }
  }, [api, ctx.vaultId, resolvedPath]);

  useEffect(() => {
    void loadCanvas();
  }, [loadCanvas, ctx.refreshNonce]);

  const parsed = useMemo(() => {
    if (!canvasDoc) return null;
    return parseCanvasDocument(canvasDoc.content);
  }, [canvasDoc]);

  const handleLoadFilePreview = useCallback(
    async (relPath: string): Promise<string | null> => {
      try {
        const res = await api.readNote(ctx.vaultId, relPath);
        return res.content;
      } catch {
        return null;
      }
    },
    [api, ctx.vaultId],
  );

  const resolveDownloadUrl = useCallback(
    (relPath: string, inline?: boolean) =>
      api.docWorkspaceFileDownloadUrl(ctx.vaultId, relPath, inline),
    [api, ctx.vaultId],
  );

  if (!resolvedPath) {
    return <div className="pa-widget-empty">Set `path` to a `.canvas` file.</div>;
  }
  if (error) {
    return (
      <div className="pa-widget-error" role="alert">
        {error}
      </div>
    );
  }
  if (loading && !canvasDoc) {
    return <div className="pa-widget-empty">Loading canvas…</div>;
  }
  if (!parsed || !parsed.ok) {
    return (
      <div className="pa-widget-error" role="alert">
        {parsed && !parsed.ok ? parsed.error : 'Invalid canvas file.'}
      </div>
    );
  }

  return (
    <div className="pa-widget-canvas" data-widget-type="canvas">
      <div className="pa-widget-inline-toolbar">
        <span className="pa-widget-muted">{resolvedPath}</span>
        <button
          type="button"
          className="notes-link-btn"
          onClick={() => ctx.onNavigateNote?.(resolvedPath)}
        >
          Open canvas
        </button>
      </div>
      <div className="pa-widget-canvas-inner">
        <JsonCanvasRenderer
          document={parsed.document}
          mode={mode}
          vaultId={ctx.vaultId}
          canvasPath={resolvedPath}
          entries={ctx.entries}
          onLoadFilePreview={handleLoadFilePreview}
          resolveDownloadUrl={resolveDownloadUrl}
          onNavigateNote={ctx.onNavigateNote}
          onOpenCanvas={() => ctx.onNavigateNote?.(resolvedPath)}
          compact
        />
      </div>
    </div>
  );
}

// ---- 6. Recent Notes Widget -------------------------------------------------

function RecentWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const folderFilter = getStringOption(options, 'folder')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  const rawTag = getStringOption(options, 'tag');
  const tagFilter = rawTag ? normalizeTaskTag(rawTag) : null;
  const limit = getNumberOption(options, 'limit', 10, 1, 50);

  const [notes, setNotes] = useState<VaultIndexNoteItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listVaultIndexNotes(ctx.vaultId)
      .then((res) => {
        if (!cancelled) {
          setNotes(res.notes);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : 'Could not load recent notes.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, ctx.vaultId, ctx.refreshNonce]);

  const filtered = useMemo(() => {
    const source = notes ?? [];
    return source
      .filter((item) => item.isMarkdown)
      .filter((item) => {
        if (!folderFilter) return true;
        const lowerPath = item.path.toLowerCase();
        return lowerPath.startsWith(`${folderFilter}/`) || lowerPath === folderFilter;
      })
      .filter((item) => {
        if (!tagFilter) return true;
        return item.tags.some((t) => taskTagMatches(t.toLowerCase(), tagFilter));
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
      .slice(0, limit);
  }, [notes, folderFilter, tagFilter, limit]);

  if (error) {
    return (
      <div className="pa-widget-error" role="alert">
        {error}
      </div>
    );
  }
  if (loading && notes === null) {
    return <div className="pa-widget-empty">Loading recent notes…</div>;
  }
  if (filtered.length === 0) {
    return <div className="pa-widget-empty">No matching recent notes.</div>;
  }

  return (
    <ul className="pa-widget-note-list" data-widget-type="recent">
      {filtered.map((item) => {
        const dir = parentDirOf(item.path);
        return (
          <li key={item.path} className="pa-widget-note-item">
            <button
              type="button"
              className="pa-widget-note-btn"
              onClick={() => ctx.onNavigateNote?.(item.path)}
              title={item.path}
            >
              <VaultIcon
                icon={ctx.iconsData?.icons[item.path]}
                svgs={ctx.iconsData?.svgs}
                fallback="file"
                size={14}
              />
              <span className="pa-widget-note-title">{item.title}</span>
              {dir && <span className="pa-widget-note-dir">{dir}</span>}
              <span className="pa-widget-note-time">{formatRelativeModified(item.mtimeMs)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---- 7. Links / Backlinks / Local Link Graph Widget -------------------------

function LocalLinkGraphSvg({
  data,
  onSelectPath,
}: {
  data: NoteLocalLinksResponse;
  onSelectPath: (path: string) => void;
}): JSX.Element {
  const incoming = data.incoming.slice(0, 8);
  const outgoing = data.outgoing.slice(0, 8);
  const rows = Math.max(incoming.length, outgoing.length, 1);
  const width = 460;
  const height = Math.max(150, rows * 34 + 36);
  const cx = width / 2;
  const cy = height / 2;

  const leftY = (idx: number): number =>
    incoming.length <= 1 ? cy : 26 + (idx * (height - 52)) / (incoming.length - 1);
  const rightY = (idx: number): number =>
    outgoing.length <= 1 ? cy : 26 + (idx * (height - 52)) / (outgoing.length - 1);

  return (
    <svg
      className="pa-widget-links-graph"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`Local link graph for ${data.targetTitle}`}
    >
      {incoming.map((node, i) => {
        const y = leftY(i);
        return (
          <line
            key={`in-edge-${node.path}`}
            x1={115}
            y1={y}
            x2={cx - 52}
            y2={cy}
            className="pa-widget-graph-edge incoming"
          />
        );
      })}
      {outgoing.map((node, i) => {
        const y = rightY(i);
        return (
          <line
            key={`out-edge-${node.path}`}
            x1={cx + 52}
            y1={cy}
            x2={width - 115}
            y2={y}
            className="pa-widget-graph-edge outgoing"
          />
        );
      })}

      {/* Center target node */}
      <g className="pa-widget-graph-node center" onClick={() => onSelectPath(data.targetPath)}>
        <rect x={cx - 56} y={cy - 15} width={112} height={30} rx={8} />
        <text x={cx} y={cy + 4} textAnchor="middle">
          {data.targetTitle.length > 14 ? `${data.targetTitle.slice(0, 13)}…` : data.targetTitle}
        </text>
      </g>

      {/* Incoming backlink nodes */}
      {incoming.map((node, i) => {
        const y = leftY(i);
        const label = node.title.length > 14 ? `${node.title.slice(0, 13)}…` : node.title;
        return (
          <g
            key={`in-node-${node.path}`}
            className="pa-widget-graph-node incoming"
            onClick={() => onSelectPath(node.path)}
          >
            <title>{`${node.path} (${node.count} incoming)`}</title>
            <rect x={8} y={y - 12} width={108} height={24} rx={6} />
            <text x={62} y={y + 4} textAnchor="middle">
              {label}
            </text>
          </g>
        );
      })}

      {/* Outgoing link nodes */}
      {outgoing.map((node, i) => {
        const y = rightY(i);
        const label = node.title.length > 14 ? `${node.title.slice(0, 13)}…` : node.title;
        return (
          <g
            key={`out-node-${node.path}`}
            className="pa-widget-graph-node outgoing"
            onClick={() => onSelectPath(node.path)}
          >
            <title>{`${node.path} (${node.count} outgoing)`}</title>
            <rect x={width - 116} y={y - 12} width={108} height={24} rx={6} />
            <text x={width - 62} y={y + 4} textAnchor="middle">
              {label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function LinksWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const rawPath = getStringOption(options, 'path', 'note') || ctx.dashboardPath;
  const resolvedPath = useMemo(
    () => resolveVaultTargetPath(rawPath, ctx.entries, ctx.dashboardPath) ?? rawPath,
    [rawPath, ctx.entries, ctx.dashboardPath],
  );
  const rawMode = getStringOption(options, 'mode').toLowerCase();
  const mode: 'backlinks' | 'graph' | 'both' =
    rawMode === 'graph' || rawMode === 'both' ? rawMode : 'backlinks';
  const includeUnlinked = getBooleanOption(options, 'includeUnlinked', false);
  const limit = getNumberOption(options, 'limit', 25, 1, 100);

  const [backlinks, setBacklinks] = useState<NoteBacklinksResponse | null>(null);
  const [localLinks, setLocalLinks] = useState<NoteLocalLinksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const promises: Promise<unknown>[] = [];
    if (mode === 'backlinks' || mode === 'both') {
      promises.push(
        api
          .getVaultBacklinks(ctx.vaultId, resolvedPath, { includeUnlinked, limit })
          .then((res) => {
            if (!cancelled) setBacklinks(res);
          }),
      );
    }
    if (mode === 'graph' || mode === 'both') {
      promises.push(
        api.getVaultLocalLinks(ctx.vaultId, resolvedPath, { limit }).then((res) => {
          if (!cancelled) setLocalLinks(res);
        }),
      );
    }
    Promise.all(promises)
      .then(() => {
        if (!cancelled) setError(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : 'Could not load links.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, ctx.vaultId, resolvedPath, mode, includeUnlinked, limit, ctx.refreshNonce]);

  if (error) {
    return (
      <div className="pa-widget-error" role="alert">
        {error}
      </div>
    );
  }
  if (loading && !backlinks && !localLinks) {
    return <div className="pa-widget-empty">Loading links…</div>;
  }

  return (
    <div className="pa-widget-links" data-widget-type="links" data-links-mode={mode}>
      <div className="pa-widget-inline-toolbar">
        <button
          type="button"
          className="notes-link-btn"
          onClick={() => ctx.onNavigateNote?.(resolvedPath)}
        >
          {stripMarkdownExtension(baseNameOf(resolvedPath))}
        </button>
        {localLinks && (
          <span className="pa-widget-muted">
            {localLinks.incoming.length} in · {localLinks.outgoing.length} out
          </span>
        )}
      </div>

      {(mode === 'graph' || mode === 'both') && localLinks && (
        <div className="pa-widget-links-graph-wrap">
          {localLinks.incoming.length === 0 && localLinks.outgoing.length === 0 ? (
            <div className="pa-widget-empty">No incoming or outgoing links yet.</div>
          ) : (
            <LocalLinkGraphSvg
              data={localLinks}
              onSelectPath={(p) => ctx.onNavigateNote?.(p)}
            />
          )}
        </div>
      )}

      {(mode === 'backlinks' || mode === 'both') && backlinks && (
        <div className="pa-widget-backlinks-list">
          {backlinks.linked.length === 0 && (!includeUnlinked || backlinks.unlinked.length === 0) ? (
            <div className="pa-widget-empty">No backlinks found for this note.</div>
          ) : (
            <>
              {backlinks.linked.length > 0 && (
                <ul className="pa-widget-note-list">
                  {backlinks.linked.map((group) => (
                    <li key={group.sourcePath} className="pa-widget-note-item">
                      <button
                        type="button"
                        className="pa-widget-note-btn"
                        onClick={() => ctx.onNavigateNote?.(group.sourcePath)}
                      >
                        <VaultIcon
                          icon={ctx.iconsData?.icons[group.sourcePath]}
                          svgs={ctx.iconsData?.svgs}
                          fallback="file"
                          size={14}
                        />
                        <span className="pa-widget-note-title">{group.sourceTitle}</span>
                        <span className="pa-widget-note-time">{group.matches.length}</span>
                      </button>
                      {group.matches[0]?.context && (
                        <div className="pa-widget-backlink-snippet">{group.matches[0].context}</div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {includeUnlinked && backlinks.unlinked.length > 0 && (
                <>
                  <div className="pa-widget-subhead">Unlinked mentions</div>
                  <ul className="pa-widget-note-list">
                    {backlinks.unlinked.map((group) => (
                      <li key={`u-${group.sourcePath}`} className="pa-widget-note-item">
                        <button
                          type="button"
                          className="pa-widget-note-btn"
                          onClick={() => ctx.onNavigateNote?.(group.sourcePath)}
                        >
                          <VaultIcon
                            icon={ctx.iconsData?.icons[group.sourcePath]}
                            svgs={ctx.iconsData?.svgs}
                            fallback="file"
                            size={14}
                          />
                          <span className="pa-widget-note-title">{group.sourceTitle}</span>
                          <span className="pa-widget-note-time">{group.matches.length}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ---- 8. Embedded Note / Section Widget --------------------------------------

function NoteWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const rawPath = getStringOption(options, 'path', 'note');
  const heading = getStringOption(options, 'heading');
  const resolvedPath = useMemo(
    () => (rawPath ? resolveVaultTargetPath(rawPath, ctx.entries, ctx.dashboardPath) : null),
    [rawPath, ctx.entries, ctx.dashboardPath],
  );

  const [doc, setDoc] = useState<NoteDocumentResponse | null>(null);
  const [loading, setLoading] = useState(Boolean(resolvedPath));
  const [error, setError] = useState<string | null>(null);

  const isSelfRef = resolvedPath !== null && resolvedPath === ctx.dashboardPath;

  useEffect(() => {
    if (!resolvedPath || isSelfRef) {
      setDoc(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api
      .readNote(ctx.vaultId, resolvedPath)
      .then((res) => {
        if (!cancelled) {
          setDoc(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : `Could not load note "${resolvedPath}".`);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, ctx.vaultId, resolvedPath, isSelfRef, ctx.refreshNonce]);

  const renderedHtml = useMemo(() => {
    if (!doc) return '';
    const fm = parseFrontmatter(doc.content);
    let body = fm.body;
    if (heading) {
      const section = extractHeadingSection(body, heading);
      if (section === null) return '';
      body = section;
    }
    const noteCtx: NoteRenderContext = {
      entries: ctx.entries,
      sourcePath: doc.path,
      resolveDownloadUrl: (p, inline) => api.docWorkspaceFileDownloadUrl(ctx.vaultId, p, inline),
    };
    return renderMarkdown(body, undefined, noteCtx);
  }, [doc, heading, ctx.entries, ctx.vaultId, api]);

  const handleClick = (e: MouseEvent<HTMLElement>): void => {
    const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[data-note-path]');
    if (!link) return;
    e.preventDefault();
    const targetPath = link.getAttribute('data-note-path');
    const targetHeading = link.getAttribute('data-note-heading') ?? undefined;
    if (targetPath) {
      ctx.onNavigateNote?.(targetPath, targetHeading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
    }
  };

  if (!resolvedPath) {
    return <div className="pa-widget-empty">Set `path` to embed a note or heading section.</div>;
  }
  if (isSelfRef) {
    return <div className="pa-widget-empty">Cannot embed this dashboard inside itself.</div>;
  }
  if (error) {
    return (
      <div className="pa-widget-error" role="alert">
        {error}
      </div>
    );
  }
  if (loading && !doc) {
    return <div className="pa-widget-empty">Loading note…</div>;
  }
  if (!doc) {
    return <div className="pa-widget-empty">Note not found.</div>;
  }

  return (
    <div className="pa-widget-note" data-widget-type="note">
      <div className="pa-widget-inline-toolbar">
        <span className="pa-widget-muted">
          {doc.path}
          {heading ? ` #${heading}` : ''}
        </span>
        <button
          type="button"
          className="notes-link-btn"
          onClick={() => ctx.onNavigateNote?.(doc.path, heading || undefined)}
        >
          Open note
        </button>
      </div>
      {heading && !renderedHtml ? (
        <div className="pa-widget-empty">Heading “{heading}” not found in {doc.path}.</div>
      ) : (
        <div
          className="pa-widget-note-markdown notes-reader answer"
          onClick={handleClick}
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      )}
    </div>
  );
}

// ---- 9. Quick Capture Widget ------------------------------------------------

function CaptureWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const api = useHostApi();
  const rawTarget = getStringOption(options, 'target').toLowerCase();
  const target: NoteCaptureTarget =
    rawTarget === 'inbox' || rawTarget === 'task' ? rawTarget : 'daily';
  const rawTaskDest = getStringOption(options, 'taskDestination').toLowerCase();
  const taskDestination: NoteCaptureTaskDestination | undefined =
    rawTaskDest === 'board' || rawTaskDest === 'daily' ? rawTaskDest : undefined;
  const boardPath = getStringOption(options, 'boardPath', 'board') || null;
  const boardLane = getStringOption(options, 'boardLane', 'lane') || null;
  const dailyHeading = getStringOption(options, 'dailyHeading', 'heading') || null;
  const description = getStringOption(options, 'description');

  const defaultLabel =
    target === 'task'
      ? boardPath
        ? `Add task to ${stripMarkdownExtension(baseNameOf(boardPath))}`
        : 'Add quick task'
      : target === 'inbox'
        ? 'Capture to Inbox'
        : "Capture to today's daily note";
  const label = getStringOption(options, 'label') || defaultLabel;

  const [open, setOpen] = useState(false);
  const [vaultsList, setVaultsList] = useState<NoteVaultInfo[]>(() => (ctx.vault ? [ctx.vault] : []));
  const [lastCapturedPath, setLastCapturedPath] = useState<string | null>(null);

  const handleOpen = (): void => {
    if (vaultsList.length === 0) {
      void api
        .listVaults()
        .then((res) => setVaultsList(res.vaults))
        .catch(() => undefined);
    }
    setOpen(true);
  };

  return (
    <div className="pa-widget-capture" data-widget-type="capture" data-capture-target={target}>
      {description && <p className="pa-widget-capture-desc">{description}</p>}
      <button type="button" className="notes-btn primary pa-widget-capture-btn" onClick={handleOpen}>
        <Icon name="compose" size={15} />
        <span>{label}</span>
      </button>
      <div className="pa-widget-capture-meta">
        <span>
          Target:{' '}
          {target === 'daily'
            ? "Today's daily note"
            : target === 'inbox'
              ? ctx.vault?.inboxDir ?? 'Inbox'
              : boardPath
                ? `${boardPath}${boardLane ? ` · ${boardLane}` : ''}`
                : dailyHeading ?? 'Tasks'}
        </span>
        {lastCapturedPath && (
          <button
            type="button"
            className="notes-link-btn"
            onClick={() => ctx.onNavigateNote?.(lastCapturedPath)}
          >
            Open last capture
          </button>
        )}
      </div>

      {open && vaultsList.length > 0 && (
        <NotesQuickCaptureSheet
          vaults={vaultsList}
          initialVaultId={ctx.vaultId}
          initialTarget={target}
          initialTaskDestination={taskDestination}
          initialBoardPath={boardPath}
          initialBoardLane={boardLane}
          initialDailyHeading={dailyHeading}
          onClose={() => setOpen(false)}
          onCaptured={(res) => setLastCapturedPath(res.path)}
          onClipped={({ clip }) => setLastCapturedPath(clip.path)}
          onOpenNote={(_vaultId, notePath) => ctx.onNavigateNote?.(notePath)}
          onApiError={() => undefined}
        />
      )}
    </div>
  );
}

// ---- 10. Bookmarks Widget ---------------------------------------------------

function BookmarksWidgetBody({
  ctx,
  options,
}: {
  ctx: DashboardWidgetSharedContext;
  options: Record<string, unknown>;
}): JSX.Element {
  const items = useMemo(() => normalizeBookmarkItems(options.items), [options.items]);

  if (items.length === 0) {
    return <div className="pa-widget-empty">No bookmarks configured yet.</div>;
  }

  return (
    <ul className="pa-widget-bookmarks" data-widget-type="bookmarks">
      {items.map((item, idx) => {
        if (item.url) {
          const safe = isSafeBookmarkUrl(item.url);
          if (!safe) {
            return (
              <li key={`bad-${idx}`} className="pa-widget-bookmark-item invalid">
                <Icon name="link" size={14} />
                <span>{item.label ?? item.url} (blocked URL)</span>
              </li>
            );
          }
          return (
            <li key={`url-${idx}`} className="pa-widget-bookmark-item">
              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className="pa-widget-bookmark-link"
                title={item.url}
              >
                <VaultIcon
                  iconId={item.icon ?? null}
                  svgs={ctx.iconsData?.svgs}
                  fallback="globe"
                  size={14}
                />
                <span className="pa-widget-bookmark-label">{item.label ?? item.url}</span>
                <span className="pa-widget-bookmark-badge">URL</span>
              </a>
            </li>
          );
        }

        const resolved = item.path
          ? resolveVaultTargetPath(item.path, ctx.entries, ctx.dashboardPath)
          : null;
        const label =
          item.label ?? (resolved ? stripMarkdownExtension(baseNameOf(resolved)) : item.path ?? '');
        return (
          <li key={`note-${idx}`} className="pa-widget-bookmark-item">
            <button
              type="button"
              className="pa-widget-bookmark-link"
              onClick={() => resolved && ctx.onNavigateNote?.(resolved)}
              title={resolved ?? item.path}
            >
              <VaultIcon
                icon={item.icon ? null : resolved ? ctx.iconsData?.icons[resolved] : null}
                iconId={item.icon ?? null}
                svgs={ctx.iconsData?.svgs}
                fallback="file"
                size={14}
              />
              <span className="pa-widget-bookmark-label">{label}</span>
              {resolved && parentDirOf(resolved) && (
                <span className="pa-widget-note-dir">{parentDirOf(resolved)}</span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---- Unified Widget Card + Per-Widget Tier & Error Boundary -----------------

export interface DashboardWidgetCardProps {
  widget: ParsedDashboardWidgetBlock;
  ctx: DashboardWidgetSharedContext;
  /** Optional header controls shown on the right in desktop Edit mode. */
  editControls?: ReactNode;
  /** True when rendered in desktop Edit mode. */
  editing?: boolean;
  /** Optional drag props for desktop Edit mode reordering. */
  draggable?: boolean;
  onDragStart?: () => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: () => void;
}

function renderKnownWidgetBody(
  widget: ParsedDashboardWidgetBlock,
  ctx: DashboardWidgetSharedContext,
): JSX.Element {
  const opts = widget.options;
  switch (widget.widgetType) {
    case 'tasks': {
      const rawTaskDest = getStringOption(opts, 'taskDestination').toLowerCase();
      return (
        <TasksWidgetBody
          vaultId={ctx.vaultId}
          query={
            widget.fenceKind === 'tasks'
              ? widget.source
              : getStringOption(opts, 'query') || 'not done\nlimit 20'
          }
          limit={getNumberOption(opts, 'limit', 50, 1, 200)}
          showNewTask={getBooleanOption(opts, 'showNewTask', true)}
          taskDestination={
            rawTaskDest === 'board' || rawTaskDest === 'daily' ? rawTaskDest : undefined
          }
          boardPath={getStringOption(opts, 'boardPath', 'board') || undefined}
          boardLane={getStringOption(opts, 'boardLane', 'lane') || undefined}
          dailyHeading={getStringOption(opts, 'dailyHeading', 'heading') || undefined}
          vault={ctx.vault}
          refreshNonce={ctx.refreshNonce}
          onNavigateNote={ctx.onNavigateNote}
        />
      );
    }
    case 'day-planner':
      return <DayPlannerWidgetBody ctx={ctx} options={opts} />;
    case 'calendar':
      return <CalendarWidgetBody ctx={ctx} options={opts} />;
    case 'kanban':
      return <KanbanWidgetBody ctx={ctx} options={opts} />;
    case 'canvas':
      return <CanvasWidgetBody ctx={ctx} options={opts} />;
    case 'recent':
      return <RecentWidgetBody ctx={ctx} options={opts} />;
    case 'links':
      return <LinksWidgetBody ctx={ctx} options={opts} />;
    case 'note':
      return <NoteWidgetBody ctx={ctx} options={opts} />;
    case 'capture':
      return <CaptureWidgetBody ctx={ctx} options={opts} />;
    case 'bookmarks':
      return <BookmarksWidgetBody ctx={ctx} options={opts} />;
    default:
      return <div className="pa-widget-empty">Unsupported widget type.</div>;
  }
}

export function DashboardWidgetCard({
  widget,
  ctx,
  editControls,
  editing = false,
  draggable = false,
  onDragStart,
  onDragOver,
  onDrop,
}: DashboardWidgetCardProps): JSX.Element {
  const heightPx = resolveWidgetHeightPx(widget.layout.height);
  const displayTitle =
    widget.title ??
    (widget.widgetType
      ? WIDGET_TYPE_LABELS[widget.widgetType]
      : widget.rawType
        ? `Widget (${widget.rawType})`
        : 'Widget');

  // Per-widget refuse tier: unknown widget type OR min > reader version.
  if (widget.tier === 'refuse') {
    const requiredVersion = widget.stamp?.min || widget.stamp?.v || 'newer';
    const subject = widget.unknownType
      ? widget.rawType
        ? `Widget "${widget.rawType}"`
        : 'Unknown widget'
      : displayTitle;

    return (
      <section
        className={`pa-dashboard-card refused${editing ? ' editing' : ''}`}
        data-widget-index={widget.widgetIndex}
        data-widget-tier="refuse"
        data-widget-type={widget.rawType ?? 'unknown'}
        draggable={draggable}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        {editing && editControls && (
          <div className="pa-dashboard-card-head">
            <span className="pa-dashboard-card-title">{displayTitle}</span>
            <div className="pa-dashboard-card-controls">{editControls}</div>
          </div>
        )}
        <NeedsNewerVersionCard
          formatId={WIDGET_FORMAT_ID}
          requiredVersion={requiredVersion}
          rawSource={widget.rawFence}
          subject={subject}
          onShowSource={ctx.onShowSource}
          compact
        />
      </section>
    );
  }

  return (
    <section
      className={`pa-dashboard-card${editing ? ' editing' : ''}`}
      data-widget-index={widget.widgetIndex}
      data-widget-tier={widget.tier}
      data-widget-type={widget.widgetType ?? 'unknown'}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div className="pa-dashboard-card-head">
        <div className="pa-dashboard-card-title-row">
          {editing && <Icon name="grip" size={13} className="pa-dashboard-drag-handle" />}
          <h3 className="pa-dashboard-card-title">{displayTitle}</h3>
          {widget.fenceKind === 'tasks' && (
            <span className="pa-dashboard-card-badge" title="Obsidian Tasks query block">
              tasks
            </span>
          )}
        </div>
        {editControls && <div className="pa-dashboard-card-controls">{editControls}</div>}
      </div>

      {widget.tier === 'notice' && (
        <NewerVersionNotice
          formatId={WIDGET_FORMAT_ID}
          writtenVersion={widget.stamp?.v}
          supportedVersion={WIDGET_SUPPORTED_VERSION}
          subject={displayTitle}
          compact
        />
      )}

      <div
        className="pa-dashboard-card-body"
        style={heightPx !== null ? { height: `${heightPx}px`, overflow: 'auto' } : undefined}
      >
        <NoteViewErrorBoundary
          viewLabel={displayTitle}
          resetKey={`${ctx.dashboardPath}:${widget.widgetIndex}:${widget.rawFence}`}
          fallbackRaw={widget.rawFence}
          onShowSource={ctx.onShowSource}
          compact
        >
          {renderKnownWidgetBody(widget, ctx)}
        </NoteViewErrorBoundary>
      </div>
    </section>
  );
}
