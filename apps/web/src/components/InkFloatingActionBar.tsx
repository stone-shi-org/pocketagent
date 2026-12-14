import { useEffect, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import type { NoteSearchHit } from '@pocketagent/protocol';
import { Icon, type IconName } from './Icon.js';

/**
 * PA-302: Extensible bottom-right floating "Start Menu" launcher that smoothly
 * slides out a frosted horizontal pill bar to its left, keeping secondary
 * notebook actions out of the single-row top toolbar.
 *
 * When Search is active, the pill expands upward in-place into two rows:
 *   - Top row: compact search input + Find + match counter + Prev/Next + list toggle + Close
 *   - Bottom row: the horizontal notebook action ribbon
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

export interface InkFloatingSearchProps {
  readonly query: string;
  readonly onChangeQuery: (next: string) => void;
  readonly loading: boolean;
  readonly executed: boolean;
  readonly error: string | null;
  readonly hits: readonly NoteSearchHit[];
  readonly activeIndex: number;
  readonly onSubmit: (e?: FormEvent) => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onSelectHit: (hit: NoteSearchHit, index: number) => void;
  readonly onCloseSearch: () => void;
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
  search?: InkFloatingSearchProps;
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
  search,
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
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [resultsListOpen, setResultsListOpen] = useState(false);

  const showSearchRow = Boolean(open && searchOpen && search);

  useEffect(() => {
    if (!showSearchRow) {
      setResultsListOpen(false);
      return;
    }
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => searchInputRef.current?.focus())
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf);
      }
    };
  }, [showSearchRow]);

  useEffect(() => {
    if (!search || search.hits.length <= 1) {
      setResultsListOpen(false);
    }
  }, [search?.hits.length]);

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
        if (searchOpen && search) {
          search.onCloseSearch();
        } else {
          onClose();
        }
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose, searchOpen, search]);

  const activeHit =
    search && search.hits.length > 0
      ? search.hits[Math.max(0, Math.min(search.hits.length - 1, search.activeIndex))]
      : null;

  return (
    <div
      ref={shellRef}
      className={`ink-nb-fab-shell${open ? ' is-open' : ''}${showSearchRow ? ' is-search-open' : ''}`}
      data-testid="ink-nb-fab-shell"
    >
      <div
        id="ink-nb-fab-bar"
        className={`ink-nb-fab-pill${open ? ' is-open' : ''}${showSearchRow ? ' is-two-row' : ''}`}
        role="toolbar"
        aria-label="Notebook actions"
        aria-hidden={!open}
        data-testid="ink-nb-fab-bar"
      >
        {showSearchRow && search && resultsListOpen && search.hits.length > 0 && (
          <ul
            className="ink-nb-fab-search-results"
            role="list"
            data-testid="ink-nb-search-results"
          >
            {search.hits.map((hit, idx) => (
              <li key={`${hit.path}:${hit.ordinal}:${idx}`}>
                <button
                  type="button"
                  className={`ink-nb-fab-search-hit${idx === search.activeIndex ? ' active' : ''}`}
                  data-testid="ink-nb-search-hit"
                  onClick={() => {
                    search.onSelectHit(hit, idx);
                    setResultsListOpen(false);
                  }}
                >
                  <span className="ink-nb-fab-search-hit-text">
                    {hit.inkMatch?.summary ?? hit.snippet}
                  </span>
                  {hit.inkMatch?.page && (
                    <span className="ink-nb-fab-search-hit-page">p.{hit.inkMatch.page}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}

        {showSearchRow && search && (
          <form
            className="ink-nb-fab-search-row"
            data-testid="ink-nb-search-popover"
            onSubmit={(e) => {
              e.preventDefault();
              search.onSubmit(e);
            }}
          >
            <Icon name="search" size={13} className="ink-nb-fab-search-icon" />
            <input
              ref={searchInputRef}
              type="search"
              className="ink-nb-fab-search-input"
              value={search.query}
              onChange={(e) => search.onChangeQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.shiftKey && search.hits.length > 0) {
                  e.preventDefault();
                  search.onPrev();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  search.onCloseSearch();
                }
              }}
              placeholder="Search handwriting…"
              aria-label="Search notebook handwriting"
              data-testid="ink-nb-search-input"
            />

            {search.error && (
              <span
                className="ink-nb-fab-search-status error"
                role="alert"
                title={search.error}
              >
                Error
              </span>
            )}
            {!search.error && search.executed && !search.loading && search.hits.length === 0 && (
              <span className="ink-nb-fab-search-status" data-testid="ink-nb-search-empty">
                No matches
              </span>
            )}
            {!search.error && search.hits.length > 0 && (
              <span
                className="ink-nb-fab-search-count"
                data-testid="ink-nb-search-count"
                title={
                  activeHit?.inkMatch?.page
                    ? `Match ${search.activeIndex + 1} of ${search.hits.length} (Page ${activeHit.inkMatch.page})`
                    : `Match ${search.activeIndex + 1} of ${search.hits.length}`
                }
              >
                {search.activeIndex + 1}/{search.hits.length}
                {activeHit?.inkMatch?.page ? ` · p.${activeHit.inkMatch.page}` : ''}
              </span>
            )}

            <button
              type="submit"
              className="ink-nb-fab-action ink-nb-fab-search-find"
              disabled={search.loading || !search.query.trim()}
              title="Find matching handwriting (Enter)"
              data-testid="ink-nb-search-submit"
            >
              {search.loading ? '…' : 'Find'}
            </button>

            <span className="ink-nb-fab-sep" aria-hidden="true" />

            <button
              type="button"
              className="ink-nb-fab-icon-btn"
              disabled={search.hits.length === 0}
              onClick={search.onPrev}
              title="Previous match (Shift+Enter)"
              aria-label="Previous match"
              data-testid="ink-nb-search-prev"
            >
              <Icon name="chevron-up" size={14} />
            </button>
            <button
              type="button"
              className="ink-nb-fab-icon-btn"
              disabled={search.hits.length === 0}
              onClick={search.onNext}
              title="Next match (Enter)"
              aria-label="Next match"
              data-testid="ink-nb-search-next"
            >
              <Icon name="chevron-down" size={14} />
            </button>

            {search.hits.length > 1 && (
              <button
                type="button"
                className={`ink-nb-fab-icon-btn${resultsListOpen ? ' active' : ''}`}
                onClick={() => setResultsListOpen((v) => !v)}
                title={resultsListOpen ? 'Hide match list' : 'Show all matches'}
                aria-label={resultsListOpen ? 'Hide match list' : 'Show all matches'}
                aria-pressed={resultsListOpen}
                data-testid="ink-nb-search-list-toggle"
              >
                <Icon name="outline" size={14} />
              </button>
            )}

            <button
              type="button"
              className="ink-nb-fab-icon-btn"
              onClick={search.onCloseSearch}
              title="Close search (Esc)"
              aria-label="Close notebook search"
              data-testid="ink-nb-search-close"
            >
              <Icon name="close" size={13} />
            </button>
          </form>
        )}

        <div className="ink-nb-fab-actions-row">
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
            onClick={onToggleSearch}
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
