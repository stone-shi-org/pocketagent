import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import {
  plannerDaysInMonth,
  plannerFormatYmd,
  plannerWeekKeyForDate,
  type InkNotebookDateDetectionSummary,
  type InkNotebookPageDate,
  type InkNotebookPageKind,
  type InkNotebookPlannerBackground,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

export interface InkNotebookCalendarDrawerProps {
  api?: ApiClient;
  vaultId: string;
  notebookPath: string;
  open: boolean;
  pageCount: number;
  currentPage: number;
  writtenPages: ReadonlySet<number>;
  pageDates: Readonly<Record<string, InkNotebookPageDate>>;
  datesConfirmed?: boolean;
  detectionSummary?: InkNotebookDateDetectionSummary | null;
  /** PA-300: Set for generated planner notebooks (date-keyed, open-ended, native regions). */
  plannerBackground?: InkNotebookPlannerBackground | null;
  currentDateKey?: string;
  writtenPageKeys?: ReadonlySet<string>;
  onSelectDateKey?: (dateKey: string) => void;
  onClose: () => void;
  onSelectPage: (page: number) => void;
  onDatesUpdated?: () => Promise<void> | void;
  /** Optional toolbar/floating button ref used to anchor the floating popover cleanly. */
  anchorRef?: RefObject<HTMLElement | null>;
  /** Secondary fallback anchor ref (e.g. bottom-right launcher when slide-out bar is collapsed). */
  fallbackAnchorRef?: RefObject<HTMLElement | null>;
}

const WEEKDAY_NAMES_SUN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const WEEKDAY_NAMES_MON = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

function monthGridCells(
  year: number,
  month1: number,
  weekStart: 'sunday' | 'monday' = 'sunday',
): Array<{ iso: string; day: number } | null> {
  const firstDow = new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
  const lead = weekStart === 'monday' ? (firstDow + 6) % 7 : firstDow;
  const daysInMonth = plannerDaysInMonth(year, month1);
  const cells: Array<{ iso: string; day: number } | null> = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ iso: plannerFormatYmd(year, month1, d), day: d });
  }
  return cells;
}

/**
 * PA-297 / PA-300: Calendar of written-on days for both PDF planners (with date
 * mapping verification + manual rule / per-page overrides) and generated
 * planners (open-ended, configurable week start, native date keys).
 */
export function InkNotebookCalendarDrawer({
  api: apiProp,
  vaultId,
  notebookPath,
  open,
  pageCount,
  currentPage,
  writtenPages,
  pageDates,
  datesConfirmed,
  detectionSummary,
  plannerBackground = null,
  currentDateKey,
  writtenPageKeys,
  onSelectDateKey,
  onClose,
  onSelectPage,
  onDatesUpdated,
  anchorRef,
  fallbackAnchorRef,
}: InkNotebookCalendarDrawerProps): JSX.Element | null {
  const hostApi = useHostApi();
  const api = apiProp ?? hostApi;
  const isGeneratedPlanner = plannerBackground !== null;
  const weekStart = plannerBackground?.weekStart ?? 'sunday';

  // Determine initial displayed month from current date key, current PDF page date, or startYear/today
  const currentEntry = pageDates[String(currentPage)];
  const now = new Date();
  const deriveYearMonth = (): { y: number; m: number } => {
    if (isGeneratedPlanner) {
      if (currentDateKey && /^\d{4}-\d{2}/.test(currentDateKey)) {
        return { y: Number(currentDateKey.slice(0, 4)), m: Number(currentDateKey.slice(5, 7)) };
      }
      if (currentDateKey && /^\d{4}/.test(currentDateKey)) {
        return { y: Number(currentDateKey.slice(0, 4)), m: 1 };
      }
      return { y: plannerBackground.startYear, m: 1 };
    }
    const y =
      currentEntry?.date && /^\d{4}/.test(currentEntry.date)
        ? Number(currentEntry.date.slice(0, 4))
        : now.getFullYear();
    const m =
      currentEntry?.date && /^\d{4}-\d{2}/.test(currentEntry.date)
        ? Number(currentEntry.date.slice(5, 7))
        : now.getMonth() + 1;
    return { y, m };
  };

  const initialYM = deriveYearMonth();
  const [viewYear, setViewYear] = useState(initialYM.y);
  const [viewMonth, setViewMonth] = useState(initialYM.m);

  // Sync displayed month when opening on a new dateKey
  useEffect(() => {
    if (!open || !isGeneratedPlanner || !currentDateKey) return;
    if (/^\d{4}-\d{2}/.test(currentDateKey)) {
      setViewYear(Number(currentDateKey.slice(0, 4)));
      setViewMonth(Number(currentDateKey.slice(5, 7)));
    } else if (/^\d{4}$/.test(currentDateKey)) {
      setViewYear(Number(currentDateKey));
    }
  }, [open, isGeneratedPlanner, currentDateKey]);

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);

  // Manual sequence rule ("daily pages start at page X on YYYY-MM-DD")
  const [manualRuleOpen, setManualRuleOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{
    placement: 'below' | 'above';
    top?: number;
    bottom?: number;
    left: number;
    caretLeft: number;
  } | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') {
      setPos(null);
      return;
    }
    const update = () => {
      const primary = anchorRef?.current;
      const primaryRect = primary ? primary.getBoundingClientRect() : null;
      const primaryVisible = Boolean(primaryRect && primaryRect.width > 0 && primaryRect.height > 0);
      const anchor = primaryVisible ? primary : fallbackAnchorRef?.current ?? primary;
      const popW = Math.min(324, window.innerWidth - 16);
      if (!anchor) {
        setPos({
          placement: 'below',
          top: 56,
          left: Math.max(8, window.innerWidth - popW - 12),
          caretLeft: popW - 36,
        });
        return;
      }
      const r = anchor.getBoundingClientRect();
      const centerX = r.left + r.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(centerX - popW / 2)));
      const caretLeft = Math.max(18, Math.min(popW - 18, Math.round(centerX - left)));
      const spaceBelow = window.innerHeight - r.bottom;
      const spaceAbove = r.top;
      if (spaceBelow < 340 && spaceAbove > spaceBelow) {
        const bottom = Math.max(8, Math.round(window.innerHeight - r.top + 10));
        setPos({ placement: 'above', bottom, left, caretLeft });
      } else {
        const top = Math.min(window.innerHeight - 160, Math.round(r.bottom + 8));
        setPos({ placement: 'below', top, left, caretLeft });
      }
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [open, anchorRef, fallbackAnchorRef]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      if (fallbackAnchorRef?.current?.contains(target)) return;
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
  }, [open, anchorRef, fallbackAnchorRef, onClose]);
  const [ruleStartPage, setRuleStartPage] = useState(String(currentPage));
  const [ruleStartDate, setRuleStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [ruleEndPage, setRuleEndPage] = useState(String(pageCount));
  const [ruleStepDays, setRuleStepDays] = useState('1');

  // Single-page override for current page
  const [editKind, setEditKind] = useState<InkNotebookPageKind>(currentEntry?.kind ?? 'day');
  const [editDate, setEditDate] = useState(currentEntry?.date ?? '');

  // Map YYYY-MM-DD -> best day page number & whether any page for that day has ink (PDF mode)
  const dayPageLookup = useMemo(() => {
    const map = new Map<string, { dayPage: number | null; written: boolean; anyPage: number }>();
    if (isGeneratedPlanner) return map;
    for (const [pKey, pd] of Object.entries(pageDates)) {
      const pNum = Number(pKey);
      if (!Number.isInteger(pNum) || pNum < 1) continue;
      const isWritten = writtenPages.has(pNum);
      if (pd.kind === 'day' && pd.date) {
        const prev = map.get(pd.date);
        map.set(pd.date, {
          dayPage: prev?.dayPage ?? pNum,
          written: (prev?.written ?? false) || isWritten,
          anyPage: prev?.anyPage ?? pNum,
        });
      }
    }
    return map;
  }, [isGeneratedPlanner, pageDates, writtenPages]);

  const monthPages = useMemo(() => {
    const ym = `${String(viewYear).padStart(4, '0')}-${String(viewMonth).padStart(2, '0')}`;
    if (isGeneratedPlanner) {
      const dim = plannerDaysInMonth(viewYear, viewMonth);
      const weekKeys: string[] = [];
      const seen = new Set<string>();
      for (let d = 1; d <= dim; d++) {
        const wk = plannerWeekKeyForDate(plannerFormatYmd(viewYear, viewMonth, d), weekStart);
        if (!seen.has(wk)) {
          seen.add(wk);
          weekKeys.push(wk);
        }
      }
      return {
        yearPageList: [
          {
            page: 1,
            dateKey: String(viewYear),
            label: String(viewYear),
            written: Boolean(writtenPageKeys?.has(String(viewYear))),
          },
        ],
        monthPageList: [
          {
            page: 1,
            dateKey: ym,
            label: ym,
            written: Boolean(writtenPageKeys?.has(ym)),
          },
        ],
        weekPageList: weekKeys.map((wk) => ({
          page: 1,
          dateKey: wk,
          label: wk.slice(5),
          written: Boolean(writtenPageKeys?.has(wk)),
        })),
      };
    }

    const yearPageList: Array<{ page: number; dateKey?: string; label: string; written: boolean }> = [];
    const monthPageList: Array<{ page: number; dateKey?: string; label: string; written: boolean }> = [];
    const weekPageList: Array<{ page: number; dateKey?: string; label: string; written: boolean }> = [];
    for (const [pKey, pd] of Object.entries(pageDates)) {
      const pNum = Number(pKey);
      if (!Number.isInteger(pNum) || pNum < 1) continue;
      const written = writtenPages.has(pNum);
      if (pd.kind === 'year' && pd.date?.startsWith(String(viewYear))) {
        yearPageList.push({ page: pNum, label: pd.label || pd.date, written });
      } else if (pd.kind === 'month' && pd.date === ym) {
        monthPageList.push({ page: pNum, label: pd.label || pd.date, written });
      } else if (
        pd.kind === 'week' &&
        ((pd.startDate && pd.startDate.startsWith(ym)) || (pd.endDate && pd.endDate.startsWith(ym)))
      ) {
        weekPageList.push({
          page: pNum,
          label: pd.startDate ? `Wk ${pd.startDate.slice(5)}` : pd.date ?? `p.${pNum}`,
          written,
        });
      }
    }
    return { yearPageList, monthPageList, weekPageList };
  }, [isGeneratedPlanner, pageDates, writtenPages, writtenPageKeys, viewYear, viewMonth, weekStart]);

  if (!open) return null;

  const cells = monthGridCells(viewYear, viewMonth, weekStart);
  const weekdayNames = weekStart === 'monday' ? WEEKDAY_NAMES_MON : WEEKDAY_NAMES_SUN;
  const monthLabel = new Date(Date.UTC(viewYear, viewMonth - 1, 1)).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });

  const shiftMonth = (delta: number): void => {
    const d = new Date(Date.UTC(viewYear, viewMonth - 1 + delta, 1));
    setViewYear(d.getUTCFullYear());
    setViewMonth(d.getUTCMonth() + 1);
  };

  const handleConfirmDates = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.updateInkNotebookDates(vaultId, { path: notebookPath, datesConfirmed: true });
      setStatus('Planner date mapping confirmed.');
      await onDatesUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to confirm dates.');
    } finally {
      setBusy(false);
    }
  };

  const handleDetectDates = async (useVisionFallback = false): Promise<void> => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const res = await api.detectInkNotebookDates(vaultId, {
        path: notebookPath,
        useVisionFallback,
      });
      setStatus(
        `Detected ${res.summary.dayPages} day, ${res.summary.weekPages} week, ${res.summary.monthPages} month pages (${res.summary.profileId ?? res.summary.message}).`,
      );
      await onDatesUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Date detection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleApplyManualRule = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const startPage = Number(ruleStartPage);
    const endPage = Number(ruleEndPage);
    const stepDays = Number(ruleStepDays);
    if (!Number.isInteger(startPage) || startPage < 1 || !/^\d{4}-\d{2}-\d{2}$/.test(ruleStartDate)) {
      setError('Enter a valid start page and YYYY-MM-DD start date.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const count =
        Number.isInteger(endPage) && endPage >= startPage
          ? endPage - startPage + 1
          : Math.max(1, pageCount - startPage + 1);
      const res = await api.detectInkNotebookDates(vaultId, {
        path: notebookPath,
        manualRule: {
          kind: 'sequence',
          startPage,
          startDate: ruleStartDate,
          unit: stepDays >= 28 ? 'month' : stepDays >= 7 ? 'week' : 'day',
          count,
        },
        overwriteManual: true,
      });
      setStatus(`Applied manual sequence (${res.summary.dayPages} day pages total).`);
      setManualRuleOpen(false);
      await onDatesUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Manual rule failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCurrentPageDate = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.updateInkNotebookDates(vaultId, {
        path: notebookPath,
        pageDateUpdates: {
          [String(currentPage)]: editDate.trim()
            ? {
                kind: editKind,
                date: editDate.trim(),
                source: 'manual',
              }
            : null,
        },
      });
      setStatus(`Updated Page ${currentPage} date mapping.`);
      await onDatesUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update page date.');
    } finally {
      setBusy(false);
    }
  };

  const mappedCount = Object.keys(pageDates).length;
  const inkedCount = isGeneratedPlanner ? (writtenPageKeys?.size ?? 0) : writtenPages.size;
  const todayIso = plannerFormatYmd(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const todayHit = isGeneratedPlanner ? null : dayPageLookup.get(todayIso);
  const todayTargetPage = todayHit?.dayPage ?? todayHit?.anyPage ?? null;

  const handleJumpToday = () => {
    setViewYear(now.getFullYear());
    setViewMonth(now.getMonth() + 1);
    if (isGeneratedPlanner) {
      onSelectDateKey?.(todayIso);
      onClose();
    } else if (todayTargetPage !== null) {
      onSelectPage(todayTargetPage);
      onClose();
    }
  };

  return (
    <div
      ref={popoverRef}
      className={`ink-nb-cal-drawer ink-nb-cal-popover${pos?.placement === 'above' ? ' is-above' : ''}`}
      data-testid="ink-nb-cal-drawer"
      role="dialog"
      aria-label="Planner calendar & date mapping"
      style={
        pos
          ? {
              ...(pos.placement === 'above'
                ? { bottom: `${pos.bottom}px` }
                : { top: `${pos.top}px` }),
              left: `${pos.left}px`,
              ['--popover-caret-left' as string]: `${pos.caretLeft}px`,
            }
          : undefined
      }
    >
      <div
        className={`ink-nb-popover-caret${pos?.placement === 'above' ? ' ink-nb-popover-caret--bottom' : ''}`}
        aria-hidden="true"
      />
      <div className="ink-nb-cal-head">
        <div className="ink-nb-cal-title">
          <Icon name="calendar" size={14} />
          <strong>Calendar</strong>
          <span className="ink-nb-cal-counts" data-testid="ink-nb-cal-counts">
            {isGeneratedPlanner ? `${inkedCount} written` : `${inkedCount} inked · ${mappedCount} dated`}
          </span>
        </div>
        <button
          type="button"
          className="notes-outline-icon-btn"
          aria-label="Close planner calendar"
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      {/* Confirmation summary (PDF planners only) */}
      {!isGeneratedPlanner && !datesConfirmed && mappedCount > 0 && (
        <div className="ink-nb-cal-confirm-banner" data-testid="ink-nb-dates-confirm-banner">
          <span>
            {detectionSummary
              ? `Found ${detectionSummary.dayPages} day pages, ${detectionSummary.weekPages} week pages, ${detectionSummary.monthPages} month pages — looks right?`
              : `Mapped ${mappedCount} planner pages — looks right?`}
          </span>
          <div className="ink-nb-cal-confirm-actions">
            <button
              type="button"
              className="notes-btn small primary"
              disabled={busy}
              data-testid="ink-nb-confirm-dates-btn"
              onClick={() => void handleConfirmDates()}
            >
              Confirm
            </button>
            <button
              type="button"
              className="notes-btn small"
              disabled={busy}
              onClick={() => {
                setToolsOpen(true);
                setManualRuleOpen(true);
              }}
            >
              Adjust
            </button>
          </div>
        </div>
      )}

      {/* Month header + Today + grid */}
      <div className="ink-nb-cal-month-nav">
        <button type="button" className="notes-outline-icon-btn" onClick={() => shiftMonth(-1)} aria-label="Previous month">
          <Icon name="chevron-left" size={14} />
        </button>
        <strong>{monthLabel}</strong>
        <div className="ink-nb-cal-month-nav-right">
          {(isGeneratedPlanner || todayTargetPage !== null) && (
            <button type="button" className="notes-btn small" onClick={handleJumpToday}>
              Today
            </button>
          )}
          <button type="button" className="notes-outline-icon-btn" onClick={() => shiftMonth(1)} aria-label="Next month">
            <Icon name="chevron-right" size={14} />
          </button>
        </div>
      </div>

      <div className="ink-nb-cal-weekdays">
        {weekdayNames.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div className="ink-nb-cal-grid">
        {cells.map((c, idx) => {
          if (!c) return <span key={`empty-${idx}`} className="ink-nb-cal-cell empty" />;
          if (isGeneratedPlanner) {
            const isWritten = Boolean(writtenPageKeys?.has(c.iso));
            const isCurrent = currentDateKey === c.iso;
            return (
              <button
                key={c.iso}
                type="button"
                data-cal-date={c.iso}
                data-cal-written={isWritten ? 'true' : 'false'}
                className={`ink-nb-cal-cell mapped${isWritten ? ' written' : ''}${isCurrent ? ' current' : ''}${c.iso === todayIso ? ' is-today' : ''}`}
                title={`${c.iso}${isWritten ? ' (has ink)' : ''}`}
                onClick={() => {
                  onSelectDateKey?.(c.iso);
                  onClose();
                }}
              >
                <span>{c.day}</span>
                {isWritten && <span className="ink-nb-cal-ink-dot" aria-label="Written" />}
              </button>
            );
          }

          const hit = dayPageLookup.get(c.iso);
          const targetPage = hit?.dayPage ?? hit?.anyPage ?? null;
          const isCurrent = targetPage !== null && targetPage === currentPage;
          return (
            <button
              key={c.iso}
              type="button"
              disabled={targetPage === null}
              data-cal-date={c.iso}
              data-cal-written={hit?.written ? 'true' : 'false'}
              className={`ink-nb-cal-cell${targetPage ? ' mapped' : ''}${hit?.written ? ' written' : ''}${isCurrent ? ' current' : ''}${c.iso === todayIso ? ' is-today' : ''}`}
              title={
                targetPage
                  ? `${c.iso} → Page ${targetPage}${hit?.written ? ' (has ink)' : ''}`
                  : `${c.iso} (unmapped)`
              }
              onClick={() => {
                if (targetPage) {
                  onSelectPage(targetPage);
                  onClose();
                }
              }}
            >
              <span>{c.day}</span>
              {hit?.written && <span className="ink-nb-cal-ink-dot" aria-label="Written" />}
            </button>
          );
        })}
      </div>

      {/* Year / Month / Week index pills */}
      {(monthPages.yearPageList.length > 0 ||
        monthPages.monthPageList.length > 0 ||
        monthPages.weekPageList.length > 0) && (
        <div className="ink-nb-cal-index-pills">
          {monthPages.yearPageList.map((p) => (
            <button
              key={`y-${p.dateKey ?? p.page}`}
              type="button"
              className={`notes-btn small${
                isGeneratedPlanner ? (p.dateKey === currentDateKey ? ' active' : '') : p.page === currentPage ? ' active' : ''
              }`}
              onClick={() => {
                if (isGeneratedPlanner && p.dateKey) onSelectDateKey?.(p.dateKey);
                else onSelectPage(p.page);
                onClose();
              }}
            >
              Year: {p.label}
              {p.written ? ' •' : ''}
            </button>
          ))}
          {monthPages.monthPageList.map((p) => (
            <button
              key={`m-${p.dateKey ?? p.page}`}
              type="button"
              className={`notes-btn small${
                isGeneratedPlanner ? (p.dateKey === currentDateKey ? ' active' : '') : p.page === currentPage ? ' active' : ''
              }`}
              onClick={() => {
                if (isGeneratedPlanner && p.dateKey) onSelectDateKey?.(p.dateKey);
                else onSelectPage(p.page);
                onClose();
              }}
            >
              {isGeneratedPlanner ? `Month: ${p.label}` : `Month p.${p.page}`}
              {p.written ? ' •' : ''}
            </button>
          ))}
          {monthPages.weekPageList.map((p) => (
            <button
              key={`w-${p.dateKey ?? p.page}`}
              type="button"
              className={`notes-btn small${
                isGeneratedPlanner ? (p.dateKey === currentDateKey ? ' active' : '') : p.page === currentPage ? ' active' : ''
              }`}
              onClick={() => {
                if (isGeneratedPlanner && p.dateKey) onSelectDateKey?.(p.dateKey);
                else onSelectPage(p.page);
                onClose();
              }}
            >
              {p.label}
              {p.written ? ' •' : ''}
            </button>
          ))}
        </div>
      )}

      {/* Collapsible date mapping & admin tools (PDF planners only) */}
      {!isGeneratedPlanner && (
        <div className="ink-nb-cal-tools-disclosure">
          <button
            type="button"
            className="ink-nb-cal-tools-toggle"
            aria-expanded={toolsOpen}
            data-testid="ink-nb-cal-tools-toggle"
            onClick={() => setToolsOpen((v) => !v)}
          >
            <Icon name={toolsOpen ? 'chevron-down' : 'chevron-right'} size={12} />
            <span>Date mapping & tools</span>
          </button>
          {toolsOpen && (
            <div className="ink-nb-cal-tools-body">
              <div className="ink-nb-cal-tools">
                <button
                  type="button"
                  className="notes-btn small"
                  disabled={busy}
                  data-testid="ink-nb-redetect-dates"
                  onClick={() => void handleDetectDates(false)}
                >
                  Re-detect dates
                </button>
                <button
                  type="button"
                  className="notes-btn small"
                  disabled={busy}
                  onClick={() => void handleDetectDates(true)}
                  title="Ask configured vision/chat model on unmapped sample pages"
                >
                  Ask AI
                </button>
                <button
                  type="button"
                  className="notes-btn small"
                  disabled={busy}
                  onClick={() => setManualRuleOpen((v) => !v)}
                >
                  Manual rule…
                </button>
              </div>

              {manualRuleOpen && (
                <form className="ink-nb-cal-rule-form" onSubmit={(e) => void handleApplyManualRule(e)}>
                  <strong>Sequence rule (1 day per page)</strong>
                  <div className="ink-nb-cal-rule-grid">
                    <label>
                      <span>Start page</span>
                      <input type="number" min={1} max={pageCount} value={ruleStartPage} onChange={(e) => setRuleStartPage(e.target.value)} />
                    </label>
                    <label>
                      <span>End page</span>
                      <input type="number" min={1} max={pageCount} value={ruleEndPage} onChange={(e) => setRuleEndPage(e.target.value)} />
                    </label>
                    <label>
                      <span>Start date</span>
                      <input type="date" value={ruleStartDate} onChange={(e) => setRuleStartDate(e.target.value)} />
                    </label>
                    <label>
                      <span>Step days</span>
                      <input type="number" min={1} max={31} value={ruleStepDays} onChange={(e) => setRuleStepDays(e.target.value)} />
                    </label>
                  </div>
                  <button type="submit" className="notes-btn small primary" disabled={busy}>
                    Apply sequence
                  </button>
                </form>
              )}

              <form className="ink-nb-cal-page-override" onSubmit={(e) => void handleSaveCurrentPageDate(e)}>
                <span>P.{currentPage}:</span>
                <select value={editKind} onChange={(e) => setEditKind(e.target.value as InkNotebookPageKind)}>
                  <option value="day">day</option>
                  <option value="week">week</option>
                  <option value="month">month</option>
                  <option value="year">year</option>
                  <option value="other">other</option>
                </select>
                <input
                  type="text"
                  placeholder="YYYY-MM-DD"
                  value={editDate}
                  onChange={(e) => setEditDate(e.target.value)}
                />
                <button type="submit" className="notes-btn small" disabled={busy}>
                  Set
                </button>
              </form>
            </div>
          )}
        </div>
      )}

      {status && <div className="ink-nb-cal-status" role="status">{status}</div>}
      {error && <div className="ink-nb-cal-error" role="alert">{error}</div>}
    </div>
  );
}
