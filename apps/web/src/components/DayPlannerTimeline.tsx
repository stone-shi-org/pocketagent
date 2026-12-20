import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  formatDayPlannerTime,
  formatDayPlannerTimeRange,
  type DayPlannerBlock,
  type DayPlannerEventFormat,
  type ObsidianDayPlannerConfig,
} from '@pocketagent/protocol';
import { Icon } from './Icon.js';

export const TIMELINE_HOUR_HEIGHT = 52;
const MINUTES_PER_DAY = 1440;
const HOURS = Array.from({ length: 24 }, (_, i) => i);

export interface PositionedDayPlannerBlock {
  block: DayPlannerBlock;
  col: number;
  colCount: number;
}

/**
 * Assigns side-by-side column slots to overlapping Day Planner blocks within a
 * single day so concurrent blocks never hide each other.
 */
export function layoutDayPlannerBlocks(
  blocks: readonly DayPlannerBlock[],
): PositionedDayPlannerBlock[] {
  if (blocks.length === 0) return [];
  const sorted = [...blocks].sort(
    (a, b) => a.startMinutes - b.startMinutes || b.endMinutes - a.endMinutes || a.line - b.line,
  );

  const positioned: PositionedDayPlannerBlock[] = [];
  let cluster: DayPlannerBlock[] = [];
  let clusterEnd = -1;

  const flushCluster = (): void => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];
    const assigned: Array<{ block: DayPlannerBlock; col: number }> = [];
    for (const blk of cluster) {
      let placedCol = -1;
      for (let c = 0; c < colEnds.length; c++) {
        if (colEnds[c]! <= blk.startMinutes) {
          placedCol = c;
          colEnds[c] = blk.endMinutes;
          break;
        }
      }
      if (placedCol === -1) {
        placedCol = colEnds.length;
        colEnds.push(blk.endMinutes);
      }
      assigned.push({ block: blk, col: placedCol });
    }
    const colCount = Math.max(1, colEnds.length);
    for (const item of assigned) {
      positioned.push({ block: item.block, col: item.col, colCount });
    }
    cluster = [];
    clusterEnd = -1;
  };

  for (const blk of sorted) {
    if (cluster.length > 0 && blk.startMinutes >= clusterEnd) {
      flushCluster();
    }
    cluster.push(blk);
    clusterEnd = Math.max(clusterEnd, blk.endMinutes);
  }
  flushCluster();
  return positioned;
}

function snapMinutes(rawMinutes: number, step: number): number {
  const safeStep = Math.max(1, step);
  return Math.round(rawMinutes / safeStep) * safeStep;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function minutesFromClientY(colEl: HTMLElement, clientY: number): number {
  const rect = colEl.getBoundingClientRect();
  const relY = clamp(clientY - rect.top, 0, TIMELINE_HOUR_HEIGHT * 24);
  return (relY / TIMELINE_HOUR_HEIGHT) * 60;
}

type ActiveDrag =
  | {
      kind: 'move';
      block: DayPlannerBlock;
      originY: number;
      origStart: number;
      origEnd: number;
      previewStart: number;
      previewEnd: number;
      moved: boolean;
    }
  | {
      kind: 'resize-bottom' | 'resize-top';
      block: DayPlannerBlock;
      originY: number;
      origStart: number;
      origEnd: number;
      previewStart: number;
      previewEnd: number;
      moved: boolean;
    }
  | {
      kind: 'create';
      date: string;
      colEl: HTMLElement;
      anchorMinutes: number;
      previewStart: number;
      previewEnd: number;
      moved: boolean;
    };

interface PendingCreateSlot {
  date: string;
  startMinutes: number;
  endMinutes: number;
}

export interface DayPlannerTimelineColumn {
  date: string;
  label?: string;
}

export interface DayPlannerTimelineProps {
  columns: readonly DayPlannerTimelineColumn[];
  blocksByDate: ReadonlyMap<string, readonly DayPlannerBlock[]>;
  dayPlanner: ObsidianDayPlannerConfig;
  todayIso: string;
  nowMinutes: number;
  isDesktop: boolean;
  busyBlockId?: string | null;
  onMoveOrResizeBlock: (
    block: DayPlannerBlock,
    nextStartMinutes: number,
    nextEndMinutes: number,
  ) => Promise<void>;
  onToggleBlock: (block: DayPlannerBlock) => Promise<void>;
  onCreateBlock: (
    date: string,
    startMinutes: number,
    endMinutes: number,
    title: string,
    format?: DayPlannerEventFormat,
  ) => Promise<void>;
  onOpenBlockNote?: (path: string) => void;
}

/**
 * PA-207 (Notes v2 5): Interactive Day Planner timeline shared by Week (7
 * columns) and Day (1 column) views.
 *
 * Desktop supports pointer drag-to-move, drag-edge-to-resize, and drag-empty-slot
 * to create a block under `plannerHeading`. Phone renders the timeline read-only
 * with tap-to-check-off.
 */
export function DayPlannerTimeline({
  columns,
  blocksByDate,
  dayPlanner,
  todayIso,
  nowMinutes,
  isDesktop,
  busyBlockId = null,
  onMoveOrResizeBlock,
  onToggleBlock,
  onCreateBlock,
  onOpenBlockNote,
}: DayPlannerTimelineProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hasScrolledRef = useRef(false);
  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const dragRef = useRef<ActiveDrag | null>(null);
  dragRef.current = drag;

  const [pendingCreate, setPendingCreate] = useState<PendingCreateSlot | null>(null);
  const [newBlockTitle, setNewBlockTitle] = useState('');
  const [newBlockFormat, setNewBlockFormat] = useState<DayPlannerEventFormat>(
    dayPlanner.eventFormatOnCreation,
  );
  const [creating, setCreating] = useState(false);

  const snapStep = Math.max(5, dayPlanner.snapStepMinutes || 10);
  const minDur = Math.max(5, dayPlanner.minimalDurationMinutes || 10);
  const defaultDur = Math.max(minDur, dayPlanner.defaultDurationMinutes || 30);

  // Scroll to Day Planner's configured `startHour` on initial mount.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || hasScrolledRef.current) return;
    hasScrolledRef.current = true;
    const targetHour = Math.max(0, dayPlanner.startHour - 0.5);
    el.scrollTop = Math.round(targetHour * TIMELINE_HOUR_HEIGHT);
  }, [dayPlanner.startHour]);

  // Global window pointer listeners during an active desktop drag.
  useEffect(() => {
    if (!drag) return;

    const handleMove = (ev: PointerEvent): void => {
      const cur = dragRef.current;
      if (!cur) return;

      if (cur.kind === 'move') {
        const dy = ev.clientY - cur.originY;
        const moved = cur.moved || Math.abs(dy) >= 3;
        const deltaMin = snapMinutes((dy / TIMELINE_HOUR_HEIGHT) * 60, snapStep);
        const dur = cur.origEnd - cur.origStart;
        const nextStart = clamp(cur.origStart + deltaMin, 0, MINUTES_PER_DAY - dur);
        const nextEnd = nextStart + dur;
        setDrag({ ...cur, previewStart: nextStart, previewEnd: nextEnd, moved });
      } else if (cur.kind === 'resize-bottom') {
        const dy = ev.clientY - cur.originY;
        const moved = cur.moved || Math.abs(dy) >= 3;
        const deltaMin = snapMinutes((dy / TIMELINE_HOUR_HEIGHT) * 60, snapStep);
        const nextEnd = clamp(cur.origEnd + deltaMin, cur.origStart + minDur, MINUTES_PER_DAY);
        setDrag({ ...cur, previewEnd: nextEnd, moved });
      } else if (cur.kind === 'resize-top') {
        const dy = ev.clientY - cur.originY;
        const moved = cur.moved || Math.abs(dy) >= 3;
        const deltaMin = snapMinutes((dy / TIMELINE_HOUR_HEIGHT) * 60, snapStep);
        const nextStart = clamp(cur.origStart + deltaMin, 0, cur.origEnd - minDur);
        setDrag({ ...cur, previewStart: nextStart, moved });
      } else if (cur.kind === 'create') {
        const curMin = snapMinutes(minutesFromClientY(cur.colEl, ev.clientY), snapStep);
        const rawStart = Math.min(cur.anchorMinutes, curMin);
        const rawEnd = Math.max(cur.anchorMinutes, curMin);
        const moved = cur.moved || Math.abs(curMin - cur.anchorMinutes) >= snapStep;
        const start = clamp(rawStart, 0, MINUTES_PER_DAY - minDur);
        const end = clamp(Math.max(rawEnd, start + minDur), start + minDur, MINUTES_PER_DAY);
        setDrag({ ...cur, previewStart: start, previewEnd: end, moved });
      }
    };

    const handleUp = (): void => {
      const cur = dragRef.current;
      setDrag(null);
      if (!cur) return;

      if (cur.kind === 'move' || cur.kind === 'resize-bottom' || cur.kind === 'resize-top') {
        if (
          cur.moved &&
          (cur.previewStart !== cur.origStart || cur.previewEnd !== cur.origEnd)
        ) {
          void onMoveOrResizeBlock(cur.block, cur.previewStart, cur.previewEnd);
        }
      } else if (cur.kind === 'create') {
        const start = clamp(cur.previewStart, 0, MINUTES_PER_DAY - minDur);
        const end = cur.moved
          ? clamp(cur.previewEnd, start + minDur, MINUTES_PER_DAY)
          : clamp(start + defaultDur, start + minDur, MINUTES_PER_DAY);
        setPendingCreate({ date: cur.date, startMinutes: start, endMinutes: end });
        setNewBlockTitle('');
        setNewBlockFormat(dayPlanner.eventFormatOnCreation);
      }
    };

    const handleKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        setDrag(null);
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      window.removeEventListener('keydown', handleKey);
    };
  }, [drag !== null, snapStep, minDur, defaultDur, dayPlanner.eventFormatOnCreation, onMoveOrResizeBlock]);

  const positionedByDate = useMemo(() => {
    const out = new Map<string, PositionedDayPlannerBlock[]>();
    for (const col of columns) {
      const list = (blocksByDate.get(col.date) ?? []).filter(
        (b) => dayPlanner.showCompletedTasks || !b.completed,
      );
      out.set(col.date, layoutDayPlannerBlocks(list));
    }
    return out;
  }, [columns, blocksByDate, dayPlanner.showCompletedTasks]);

  const startBlockDrag = (
    ev: ReactPointerEvent<HTMLElement>,
    kind: 'move' | 'resize-top' | 'resize-bottom',
    block: DayPlannerBlock,
  ): void => {
    if (!isDesktop || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    setPendingCreate(null);
    setDrag({
      kind,
      block,
      originY: ev.clientY,
      origStart: block.startMinutes,
      origEnd: block.endMinutes,
      previewStart: block.startMinutes,
      previewEnd: block.endMinutes,
      moved: false,
    });
  };

  const startCreateDrag = (ev: ReactPointerEvent<HTMLDivElement>, date: string): void => {
    if (!isDesktop || ev.button !== 0) return;
    // Ignore clicks originating inside an existing block or the inline composer.
    if ((ev.target as HTMLElement).closest('.dp-block, .dp-create-composer')) return;
    ev.preventDefault();
    const colEl = ev.currentTarget;
    const snapped = clamp(
      snapMinutes(minutesFromClientY(colEl, ev.clientY), snapStep),
      0,
      MINUTES_PER_DAY - minDur,
    );
    setPendingCreate(null);
    setDrag({
      kind: 'create',
      date,
      colEl,
      anchorMinutes: snapped,
      previewStart: snapped,
      previewEnd: clamp(snapped + defaultDur, snapped + minDur, MINUTES_PER_DAY),
      moved: false,
    });
  };

  const handleSubmitCreate = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault();
    if (!pendingCreate || creating) return;
    const title = newBlockTitle.trim();
    if (!title) return;
    setCreating(true);
    try {
      await onCreateBlock(
        pendingCreate.date,
        pendingCreate.startMinutes,
        pendingCreate.endMinutes,
        title,
        newBlockFormat,
      );
      setPendingCreate(null);
      setNewBlockTitle('');
    } finally {
      setCreating(false);
    }
  };

  const totalHeight = TIMELINE_HOUR_HEIGHT * 24;
  const needleTopPx = (clamp(nowMinutes, 0, MINUTES_PER_DAY) / 60) * TIMELINE_HOUR_HEIGHT;

  return (
    <div
      ref={scrollRef}
      className={`dp-timeline-scroll${drag ? ' dragging' : ''}`}
      data-testid="day-planner-timeline"
    >
      <div className="dp-timeline-grid" style={{ height: `${totalHeight}px` }}>
        <div className="dp-hour-gutter" aria-hidden="true">
          {HOURS.map((hour) => (
            <div
              key={hour}
              className="dp-hour-label"
              style={{ top: `${hour * TIMELINE_HOUR_HEIGHT}px`, height: `${TIMELINE_HOUR_HEIGHT}px` }}
            >
              <span>{formatDayPlannerTime(hour * 60, dayPlanner.timestampFormat)}</span>
            </div>
          ))}
        </div>

        <div
          className="dp-columns"
          style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}
        >
          {columns.map((col) => {
            const positioned = positionedByDate.get(col.date) ?? [];
            const isToday = col.date === todayIso;
            const createPreview =
              drag && drag.kind === 'create' && drag.date === col.date ? drag : null;
            const slotComposer =
              pendingCreate && pendingCreate.date === col.date ? pendingCreate : null;

            return (
              <div
                key={col.date}
                className={`dp-day-col${isToday ? ' is-today' : ''}${isDesktop ? ' editable' : ''}`}
                data-timeline-date={col.date}
                onPointerDown={(ev) => startCreateDrag(ev, col.date)}
              >
                {HOURS.map((hour) => (
                  <div
                    key={hour}
                    className="dp-hour-slot"
                    style={{
                      top: `${hour * TIMELINE_HOUR_HEIGHT}px`,
                      height: `${TIMELINE_HOUR_HEIGHT}px`,
                    }}
                  />
                ))}

                {isToday && (
                  <div
                    className="dp-now-needle"
                    style={{ top: `${needleTopPx}px` }}
                    title={`Now (${formatDayPlannerTime(nowMinutes, dayPlanner.timestampFormat)})`}
                  >
                    <span className="dp-now-dot" />
                  </div>
                )}

                {positioned.map(({ block, col: slotCol, colCount }) => {
                  const activeEdit =
                    drag &&
                    drag.kind !== 'create' &&
                    drag.block.id === block.id
                      ? drag
                      : null;
                  const startMin = activeEdit ? activeEdit.previewStart : block.startMinutes;
                  const endMin = activeEdit ? activeEdit.previewEnd : block.endMinutes;
                  const topPx = (startMin / 60) * TIMELINE_HOUR_HEIGHT;
                  const heightPx = Math.max(
                    22,
                    ((endMin - startMin) / 60) * TIMELINE_HOUR_HEIGHT - 2,
                  );
                  const widthPct = 100 / colCount;
                  const leftPct = slotCol * widthPct;
                  const timeLabel = formatDayPlannerTimeRange(
                    startMin,
                    endMin,
                    dayPlanner.timestampFormat,
                  );
                  const isBusy = busyBlockId === block.id;

                  return (
                    <div
                      key={block.id}
                      className={`dp-block${block.isTask ? ' is-task' : ' is-event'}${block.completed ? ' completed' : ''}${activeEdit ? ' active-drag' : ''}${isBusy ? ' busy' : ''}`}
                      data-block-id={block.id}
                      data-block-line={block.line}
                      data-block-date={block.date}
                      data-block-kind={block.isTask ? 'task' : 'event'}
                      style={{
                        top: `${topPx}px`,
                        height: `${heightPx}px`,
                        left: `calc(${leftPct}% + 2px)`,
                        width: `calc(${widthPct}% - 4px)`,
                      }}
                      onPointerDown={(ev) => startBlockDrag(ev, 'move', block)}
                    >
                      {isDesktop && (
                        <div
                          className="dp-block-resize top"
                          data-resize="top"
                          title="Drag to change start time"
                          onPointerDown={(ev) => startBlockDrag(ev, 'resize-top', block)}
                        />
                      )}

                      <div className="dp-block-body">
                        {block.isTask && (
                          <button
                            type="button"
                            className={`dp-block-check${block.completed ? ' checked' : ''}`}
                            aria-label={block.completed ? `Uncheck ${block.title}` : `Check off ${block.title}`}
                            aria-pressed={block.completed}
                            disabled={isBusy}
                            onPointerDown={(ev) => ev.stopPropagation()}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void onToggleBlock(block);
                            }}
                          >
                            {block.completed && <Icon name="check" size={11} />}
                          </button>
                        )}
                        <div className="dp-block-text" title={`${timeLabel} · ${block.title}`}>
                          <span className="dp-block-time">{timeLabel}</span>
                          <span
                            className="dp-block-title"
                            onDoubleClick={(ev) => {
                              ev.stopPropagation();
                              onOpenBlockNote?.(block.path);
                            }}
                          >
                            {block.title}
                          </span>
                        </div>
                      </div>

                      {isDesktop && (
                        <div
                          className="dp-block-resize bottom"
                          data-resize="bottom"
                          title="Drag to resize duration"
                          onPointerDown={(ev) => startBlockDrag(ev, 'resize-bottom', block)}
                        />
                      )}
                    </div>
                  );
                })}

                {createPreview && (
                  <div
                    className="dp-block dp-block-ghost"
                    style={{
                      top: `${(createPreview.previewStart / 60) * TIMELINE_HOUR_HEIGHT}px`,
                      height: `${Math.max(
                        22,
                        ((createPreview.previewEnd - createPreview.previewStart) / 60) *
                          TIMELINE_HOUR_HEIGHT -
                          2,
                      )}px`,
                    }}
                  >
                    <span className="dp-block-time">
                      {formatDayPlannerTimeRange(
                        createPreview.previewStart,
                        createPreview.previewEnd,
                        dayPlanner.timestampFormat,
                      )}
                    </span>
                    <span className="dp-block-title">New block</span>
                  </div>
                )}

                {slotComposer && (
                  <form
                    className="dp-create-composer"
                    style={{
                      top: `${Math.min(
                        totalHeight - 108,
                        (slotComposer.startMinutes / 60) * TIMELINE_HOUR_HEIGHT,
                      )}px`,
                    }}
                    onPointerDown={(ev) => ev.stopPropagation()}
                    onSubmit={(ev) => void handleSubmitCreate(ev)}
                  >
                    <div className="dp-create-composer-head">
                      <div className="dp-create-composer-time">
                        {formatDayPlannerTimeRange(
                          slotComposer.startMinutes,
                          slotComposer.endMinutes,
                          dayPlanner.timestampFormat,
                        )}
                      </div>
                      <div
                        className="dp-create-composer-kind"
                        role="group"
                        aria-label="Block type"
                      >
                        <button
                          type="button"
                          className={`dp-create-kind-btn${newBlockFormat === 'bullet' ? ' active' : ''}`}
                          aria-pressed={newBlockFormat === 'bullet'}
                          disabled={creating}
                          title="Plain calendar event (- HH:mm - HH:mm ...)"
                          onClick={() => setNewBlockFormat('bullet')}
                        >
                          Event
                        </button>
                        <button
                          type="button"
                          className={`dp-create-kind-btn${newBlockFormat === 'task' ? ' active' : ''}`}
                          aria-pressed={newBlockFormat === 'task'}
                          disabled={creating}
                          title="Checkable task (- [ ] HH:mm - HH:mm ...)"
                          onClick={() => setNewBlockFormat('task')}
                        >
                          Task
                        </button>
                      </div>
                    </div>
                    <input
                      type="text"
                      className="dp-create-composer-input"
                      placeholder={newBlockFormat === 'task' ? 'Task title…' : 'Event title…'}
                      aria-label="New Day Planner block title"
                      value={newBlockTitle}
                      onChange={(ev) => setNewBlockTitle(ev.target.value)}
                      autoFocus
                      disabled={creating}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Escape') {
                          ev.stopPropagation();
                          setPendingCreate(null);
                        }
                      }}
                    />
                    <div className="dp-create-composer-actions">
                      <button
                        type="submit"
                        className="notes-btn small primary"
                        disabled={creating || !newBlockTitle.trim()}
                      >
                        {creating ? 'Adding…' : 'Add'}
                      </button>
                      <button
                        type="button"
                        className="notes-btn small"
                        disabled={creating}
                        onClick={() => setPendingCreate(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
