import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { CopyButton } from './CopyButton.js';
import { Icon } from './Icon.js';

export type BackgroundTaskItem =
  | {
      kind: 'command';
      id: string;
      command: string;
    }
  | {
      kind: 'subagent_session';
      id: string;
      title: string;
      subtitle: string;
      href: string;
      running: boolean;
      onOpen: () => void;
      onRemove?: (e: MouseEvent) => void;
    }
  | {
      kind: 'subagent_chat';
      id: string;
      title: string;
      subtitle: string;
      href: string;
      running: boolean;
      onOpen: () => void;
      onRemove?: (e: MouseEvent) => void;
    }
  | {
      kind: 'wake_timer';
      id: string;
      dueAt: number;
      delaySeconds: number;
      onCancel?: () => void;
      cancelling?: boolean;
    };

/**
 * Turns a potentially huge raw background shell command (redirects, chained
 * `&&`/`;` steps, logs) into a short, readable one-line preview for the
 * collapsed pill. The full verbatim command always stays available in the
 * expandable drawer.
 */
export function summarizeBackgroundCommand(raw: string, maxChars = 32): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'background task';

  const chainMatch = /^(.*?)(?:\s*(?:;|&&|\|\|)\s+)(.+)$/.exec(collapsed);
  const hasMore = Boolean(chainMatch);
  let head = (chainMatch ? chainMatch[1] : collapsed)!.trim();

  // Strip trailing shell output redirections (e.g. `> /tmp/out.log 2>&1`) when
  // they crowd out the actual command name in a compact preview pill.
  if (hasMore || head.length > maxChars) {
    const stripped = head
      .replace(/(?:\s+(?:\d?>{1,2}|&>)\s*\S+|\s+\d?>&\d+)+$/g, '')
      .trim();
    if (stripped) head = stripped;
  }

  if (head.length > maxChars) {
    return `${head.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return hasMore ? `${head}…` : head;
}

/** Human countdown for a pending `check_back_in` wake timer. */
export function formatWakeCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return 'waking…';
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function isTaskRunning(item: BackgroundTaskItem): boolean {
  if (item.kind === 'command' || item.kind === 'wake_timer') return true;
  return item.running;
}

/**
 * Ticks once a second while at least one `wake_timer` is active so the
 * collapsed pill and drawer show a live countdown without re-rendering when no
 * timer is scheduled.
 */
function useWakeTimerClock(
  items: readonly BackgroundTaskItem[],
  onTimerElapsed?: () => void,
): number {
  const timerItem = items.find((i): i is Extract<BackgroundTaskItem, { kind: 'wake_timer' }> => i.kind === 'wake_timer');
  const dueAt = timerItem?.dueAt ?? null;
  const [now, setNow] = useState(() => Date.now());
  const firedForDueAtRef = useRef<number | null>(null);
  const onElapsedRef = useRef(onTimerElapsed);
  onElapsedRef.current = onTimerElapsed;

  useEffect(() => {
    if (dueAt === null) {
      firedForDueAtRef.current = null;
      return;
    }
    setNow(Date.now());
    const id = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= dueAt + 1500 && firedForDueAtRef.current !== dueAt) {
        firedForDueAtRef.current = dueAt;
        onElapsedRef.current?.();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [dueAt]);

  return now;
}

export interface BackgroundTasksSummary {
  activeCount: number;
  finishedCount: number;
  label: string;
  preview: string | null;
}

export function describeBackgroundTasks(
  items: readonly BackgroundTaskItem[],
  nowMs: number,
): BackgroundTasksSummary {
  let activeCount = 0;
  let finishedCount = 0;
  for (const item of items) {
    if (isTaskRunning(item)) activeCount += 1;
    else finishedCount += 1;
  }

  // Only a wake timer active (Pocket Agent waiting for `check_back_in`).
  if (items.length === 1 && items[0]!.kind === 'wake_timer') {
    const remaining = items[0]!.dueAt - nowMs;
    const countdown = formatWakeCountdown(remaining);
    return {
      activeCount: 1,
      finishedCount: 0,
      label: remaining <= 0 ? 'Waking soon…' : `Wake in ${countdown}`,
      preview: null,
    };
  }

  // Coding-agent post-turn background command(s).
  if (items.length > 0 && items.every((i) => i.kind === 'command')) {
    const label = items.length === 1 ? '1 background task' : `${items.length} background tasks`;
    const preview = items.length === 1 ? summarizeBackgroundCommand(items[0]!.command) : null;
    return { activeCount, finishedCount: 0, label, preview };
  }

  // Pocket Agent subagents (with optional wake timer).
  if (activeCount > 0) {
    const label =
      finishedCount > 0
        ? `${activeCount} running · ${finishedCount} done`
        : activeCount === 1
          ? '1 background task'
          : `${activeCount} background tasks`;
    return { activeCount, finishedCount, label, preview: null };
  }

  return {
    activeCount: 0,
    finishedCount,
    label: `${finishedCount} subagent${finishedCount === 1 ? '' : 's'}`,
    preview: null,
  };
}

interface PillProps {
  items: readonly BackgroundTaskItem[];
  open: boolean;
  onToggle: () => void;
  drawerId?: string;
  onTimerElapsed?: () => void;
}

/**
 * Compact strip pill representing active (and, for Pocket Agent, completed)
 * background work: `agy`/`claude` background commands, Pocket Agent spawned
 * subagents, and pending `check_back_in` wake timers.
 *
 * Lives inside `.agent-strip` alongside Mode, Context, and Files Touched so
 * both coding agents and Pocket Agent present background work identically.
 */
export function BackgroundTasksPill({
  items,
  open,
  onToggle,
  drawerId,
  onTimerElapsed,
}: PillProps): JSX.Element | null {
  const now = useWakeTimerClock(items, onTimerElapsed);
  if (items.length === 0) return null;

  const summary = describeBackgroundTasks(items, now);
  const isActive = summary.activeCount > 0;
  const onlyTimer = items.length === 1 && items[0]!.kind === 'wake_timer';

  return (
    <button
      type="button"
      className={`chip bg-tasks-pill${isActive ? ' bg-tasks-pill--active' : ' bg-tasks-pill--idle'}${open ? ' open' : ''}`}
      aria-expanded={open}
      aria-controls={drawerId}
      aria-label={`${summary.label}${summary.preview ? `: ${summary.preview}` : ''}. ${open ? 'Hide details' : 'Show details'}`}
      title={summary.preview ? `${summary.label}: ${summary.preview}` : summary.label}
      onClick={onToggle}
    >
      {isActive ? (
        onlyTimer ? (
          <Icon name="clock" size={12} className="bg-tasks-pill-icon" />
        ) : (
          <span className="bg-tasks-dot active" aria-hidden="true" />
        )
      ) : (
        <Icon name="agents" size={12} className="bg-tasks-pill-icon" />
      )}
      <span className="bg-tasks-pill-label">{summary.label}</span>
      {summary.preview && <span className="bg-tasks-pill-preview">{summary.preview}</span>}
      <Icon name="chevron-down" size={11} className="bg-tasks-pill-chev" />
    </button>
  );
}

interface DrawerProps {
  items: readonly BackgroundTaskItem[];
  open: boolean;
  onClose: () => void;
  id?: string;
  /** Optional status hint shown in the drawer header (e.g. session stays busy). */
  busyNote?: string;
  /** Optional top-level interrupt action (coding-agent background commands). */
  onInterrupt?: () => void;
  interruptLabel?: string;
  onTimerElapsed?: () => void;
}

/**
 * Expandable drawer rendered directly below `.agent-strip` when the user taps
 * `<BackgroundTasksPill>`. Shows copyable full commands, clickable subagent
 * sessions/chats, or live wake timers in one consistent card layout.
 */
export function BackgroundTasksDrawer({
  items,
  open,
  onClose,
  id,
  busyNote,
  onInterrupt,
  interruptLabel = 'Interrupt',
  onTimerElapsed,
}: DrawerProps): JSX.Element | null {
  const now = useWakeTimerClock(open ? items : [], onTimerElapsed);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || items.length === 0) return null;

  const activeCount = items.filter(isTaskRunning).length;
  const heading =
    activeCount > 0
      ? `Background tasks · ${activeCount} running`
      : `Subagents (${items.length})`;

  return (
    <div id={id} className="bg-tasks-drawer" role="region" aria-label="Background tasks">
      <div className="bg-tasks-drawer-head">
        <div className="bg-tasks-drawer-meta">
          <span className="bg-tasks-drawer-title">{heading}</span>
          {busyNote && activeCount > 0 && <span className="bg-tasks-drawer-note">{busyNote}</span>}
        </div>
        <div className="bg-tasks-drawer-actions">
          {onInterrupt && activeCount > 0 && (
            <button type="button" className="bg-tasks-interrupt-btn" onClick={onInterrupt}>
              <Icon name="stop" size={11} />
              <span>{interruptLabel}</span>
            </button>
          )}
          <button
            type="button"
            className="bg-tasks-drawer-close"
            onClick={onClose}
            aria-label="Hide background tasks"
            title="Hide"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      </div>

      <div className="bg-tasks-list">
        {items.map((item) => {
          if (item.kind === 'command') {
            return (
              <div key={item.id} className="bg-task-row bg-task-row--command">
                <div className="bg-task-row-head">
                  <span className="bg-task-kind">
                    <Icon name="terminal" size={12} />
                    <span>Running command</span>
                  </span>
                  <CopyButton text={item.command} label="Copy command" />
                </div>
                <pre className="bg-task-command">{item.command}</pre>
              </div>
            );
          }

          if (item.kind === 'wake_timer') {
            const remaining = item.dueAt - now;
            const countdown = formatWakeCountdown(remaining);
            return (
              <div key={item.id} className="bg-task-row bg-task-row--timer">
                <div className="bg-task-timer-main">
                  <span className="bg-task-timer-icon">
                    <Icon name="clock" size={14} />
                  </span>
                  <div className="bg-task-timer-info">
                    <span className="bg-task-timer-title">
                      {remaining <= 0 ? 'Wake timer firing…' : `Wakes in ${countdown}`}
                    </span>
                    <span className="bg-task-timer-sub">
                      Scheduled {item.delaySeconds}s check-back timer
                    </span>
                  </div>
                </div>
                {item.onCancel && (
                  <button
                    type="button"
                    className="bg-tasks-cancel-btn"
                    disabled={item.cancelling}
                    onClick={item.onCancel}
                  >
                    {item.cancelling ? 'Cancelling…' : 'Cancel'}
                  </button>
                )}
              </div>
            );
          }

          // `subagent_session` or `subagent_chat`
          return (
            <div key={item.id} className={`bg-task-row bg-task-row--subagent${item.running ? ' live' : ''}`}>
              <a
                href={item.href}
                className="bg-task-subagent-link"
                onClick={(e) => {
                  e.preventDefault();
                  item.onOpen();
                }}
                title={`${item.title} (${item.subtitle})`}
              >
                <span className="bg-task-subagent-status">
                  {item.running ? (
                    <span className="live-dot" aria-label="running" />
                  ) : (
                    <span className="dead-dot" aria-label="finished" />
                  )}
                </span>
                <div className="bg-task-subagent-info">
                  <span className="bg-task-subagent-name">{item.title}</span>
                  <span className="bg-task-subagent-sub">{item.subtitle}</span>
                </div>
                <Icon name="chevron-right" size={12} className="bg-task-subagent-arrow" />
              </a>
              {item.onRemove && (
                <button
                  type="button"
                  className="bg-task-subagent-remove"
                  onClick={item.onRemove}
                  aria-label={`Delete ${item.title}`}
                  title="Delete subagent"
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
