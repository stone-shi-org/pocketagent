import { useEffect, useRef, type MutableRefObject } from 'react';
import { Icon, type IconName } from './Icon.js';

/**
 * PA-302: Extensible bottom-right floating "Start Menu" launcher that smoothly
 * slides out a frosted horizontal pill bar to its left, keeping secondary
 * notebook actions out of the single-row top toolbar.
 */

export interface InkFloatingExtraAction {
  readonly id: string;
  readonly label: string;
  readonly title?: string;
  readonly icon?: IconName;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}

export interface InkFloatingActionBarProps {
  open: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
  launcherRef?: MutableRefObject<HTMLButtonElement | null>;
  calendarBtnRef?: MutableRefObject<HTMLButtonElement | null>;
  showToday?: boolean;
  todayTitle?: string;
  onJumpToday?: () => void;
  showDailyNote?: boolean;
  dailyNoteTitle?: string;
  onOpenDailyNote?: () => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  calendarOpen: boolean;
  onToggleCalendar: () => void;
  exportDisabled?: boolean;
  onOpenExport: () => void;
  showDrawToggles?: boolean;
  touchDraw: boolean;
  onToggleTouchDraw: () => void;
  shapeSnapEnabled: boolean;
  onToggleShapeSnap: () => void;
  extraActions?: readonly InkFloatingExtraAction[];
}

export function InkFloatingActionBar({
  open,
  onToggleOpen,
  onClose,
  launcherRef,
  calendarBtnRef,
  showToday = false,
  todayTitle = 'Jump to today',
  onJumpToday,
  showDailyNote = false,
  dailyNoteTitle = 'Open daily note',
  onOpenDailyNote,
  searchOpen,
  onToggleSearch,
  calendarOpen,
  onToggleCalendar,
  exportDisabled = false,
  onOpenExport,
  showDrawToggles = true,
  touchDraw,
  onToggleTouchDraw,
  shapeSnapEnabled,
  onToggleShapeSnap,
  extraActions,
}: InkFloatingActionBarProps): JSX.Element {
  const shellRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (shellRef.current?.contains(target)) return;
      // Keep the slide-out open while interacting with the Calendar popover anchored to it.
      if (target.closest?.('[data-testid="ink-nb-cal-drawer"]')) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  return (
    <div
      ref={shellRef}
      className={`ink-nb-fab-shell${open ? ' is-open' : ''}`}
      data-testid="ink-nb-fab-shell"
    >
      <div
        id="ink-nb-fab-bar"
        className={`ink-nb-fab-pill${open ? ' is-open' : ''}`}
        role="toolbar"
        aria-label="Notebook actions"
        aria-hidden={!open}
        data-testid="ink-nb-fab-bar"
      >
        {showToday && onJumpToday && (
          <button
            type="button"
            className="ink-nb-fab-action"
            title={todayTitle}
            tabIndex={open ? 0 : -1}
            data-testid="ink-nb-today-btn"
            onClick={() => {
              onJumpToday();
              onClose();
            }}
          >
            <span>Today</span>
          </button>
        )}

        {showDailyNote && onOpenDailyNote && (
          <button
            type="button"
            className="ink-nb-fab-action"
            title={dailyNoteTitle}
            tabIndex={open ? 0 : -1}
            data-testid="ink-nb-daily-link-btn"
            onClick={() => {
              onOpenDailyNote();
              onClose();
            }}
          >
            <Icon name="book" size={13} />
            <span>Daily note</span>
          </button>
        )}

        <button
          type="button"
          className={`ink-nb-fab-action${searchOpen ? ' active' : ''}`}
          title="Search recognized handwriting in this notebook"
          aria-pressed={searchOpen}
          tabIndex={open ? 0 : -1}
          data-testid="ink-nb-search-btn"
          onClick={() => {
            onToggleSearch();
            onClose();
          }}
        >
          <Icon name="search" size={13} />
          <span>Search</span>
        </button>

        <button
          ref={calendarBtnRef}
          type="button"
          className={`ink-nb-fab-action${calendarOpen ? ' active' : ''}`}
          title="Planner calendar & page dates"
          aria-pressed={calendarOpen}
          tabIndex={open ? 0 : -1}
          data-testid="ink-nb-calendar-btn"
          onClick={onToggleCalendar}
        >
          <Icon name="calendar" size={13} />
          <span>Calendar</span>
        </button>

        <button
          type="button"
          className="ink-nb-fab-action"
          title="Export flattened PDF or PNG"
          disabled={exportDisabled}
          tabIndex={open ? 0 : -1}
          data-testid="ink-nb-export-btn"
          onClick={() => {
            onOpenExport();
            onClose();
          }}
        >
          <Icon name="download" size={13} />
          <span>Export</span>
        </button>

        {extraActions &&
          extraActions.map((act) => (
            <button
              key={act.id}
              type="button"
              className={`ink-nb-fab-action${act.active ? ' active' : ''}`}
              title={act.title ?? act.label}
              disabled={act.disabled}
              tabIndex={open ? 0 : -1}
              data-testid={`ink-nb-fab-extra-${act.id}`}
              onClick={act.onClick}
            >
              {act.icon && <Icon name={act.icon} size={13} />}
              <span>{act.label}</span>
            </button>
          ))}

        {showDrawToggles && (
          <>
            <span className="ink-nb-fab-sep" aria-hidden="true" />
            <button
              type="button"
              className={`ink-nb-fab-action ink-nb-fab-toggle${!touchDraw ? ' active' : ''}`}
              title={
                touchDraw
                  ? 'Touch draw enabled (finger draws; switch to Hand for links)'
                  : 'Palm rejection on (Pencil writes; finger scrolls & taps PDF links)'
              }
              aria-pressed={!touchDraw}
              tabIndex={open ? 0 : -1}
              data-testid="ink-nb-palm-toggle"
              onClick={onToggleTouchDraw}
            >
              <span>{touchDraw ? 'Touch draw' : 'Pencil only'}</span>
            </button>

            <button
              type="button"
              className={`ink-nb-fab-action ink-nb-fab-toggle${shapeSnapEnabled ? ' active' : ''}`}
              title={
                shapeSnapEnabled
                  ? 'Shape snapping ON: hold pen at end of stroke to snap to line, rectangle, ellipse, or arrow'
                  : 'Shape snapping OFF'
              }
              aria-pressed={shapeSnapEnabled}
              tabIndex={open ? 0 : -1}
              data-testid="ink-nb-shape-snap-toggle"
              onClick={onToggleShapeSnap}
            >
              <span>Snap shapes</span>
            </button>
          </>
        )}
      </div>

      <button
        ref={launcherRef}
        type="button"
        className={`ink-nb-fab-launcher${open ? ' is-open' : ''}`}
        title={open ? 'Close notebook actions (Esc)' : 'Notebook actions'}
        aria-label={open ? 'Close notebook actions' : 'Open notebook actions'}
        aria-expanded={open}
        aria-controls="ink-nb-fab-bar"
        data-testid="ink-nb-fab-launcher"
        onClick={onToggleOpen}
      >
        {open ? (
          <Icon name="close" size={16} />
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="4.5" cy="4.5" r="2" fill="currentColor" />
            <circle cx="11.5" cy="4.5" r="2" fill="currentColor" />
            <circle cx="4.5" cy="11.5" r="2" fill="currentColor" />
            <circle cx="11.5" cy="11.5" r="2" fill="currentColor" />
          </svg>
        )}
      </button>
    </div>
  );
}
