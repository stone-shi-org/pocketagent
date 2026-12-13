import { useMemo, useState, type FormEvent } from 'react';
import type {
  InkNotebookDateDetectionSummary,
  InkNotebookPageDate,
  InkNotebookPageKind,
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
  onClose: () => void;
  onSelectPage: (page: number) => void;
  onDatesUpdated?: () => Promise<void> | void;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function monthGridCells(year: number, month1: number): Array<{ iso: string; day: number } | null> {
  const firstDow = new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const cells: Array<{ iso: string; day: number } | null> = [];
  for (let i = 0; i < firstDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${String(year).padStart(4, '0')}-${String(month1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ iso, day: d });
  }
  return cells;
}

/**
 * PA-297 (Ink Notebooks 2): Calendar of written-on days + date mapping
 * verification banner + manual rule / per-page date editor drawer.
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
  onClose,
  onSelectPage,
  onDatesUpdated,
}: InkNotebookCalendarDrawerProps): JSX.Element | null {
  const hostApi = useHostApi();
  const api = apiProp ?? hostApi;
  // Determine initial displayed month from current page date or today
  const currentEntry = pageDates[String(currentPage)];
  const now = new Date();
  const initialYear =
    currentEntry?.date && /^\d{4}/.test(currentEntry.date)
      ? Number(currentEntry.date.slice(0, 4))
      : now.getFullYear();
  const initialMonth =
    currentEntry?.date && /^\d{4}-\d{2}/.test(currentEntry.date)
      ? Number(currentEntry.date.slice(5, 7))
      : now.getMonth() + 1;

  const [viewYear, setViewYear] = useState(initialYear);
  const [viewMonth, setViewMonth] = useState(initialMonth);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Manual sequence rule ("daily pages start at page X on YYYY-MM-DD")
  const [manualRuleOpen, setManualRuleOpen] = useState(false);
  const [ruleStartPage, setRuleStartPage] = useState(String(currentPage));
  const [ruleStartDate, setRuleStartDate] = useState(
    new Date().toISOString().slice(0, 10),
  );
  const [ruleEndPage, setRuleEndPage] = useState(String(pageCount));
  const [ruleStepDays, setRuleStepDays] = useState('1');

  // Single-page override for current page
  const [editKind, setEditKind] = useState<InkNotebookPageKind>(currentEntry?.kind ?? 'day');
  const [editDate, setEditDate] = useState(currentEntry?.date ?? '');

  // Map YYYY-MM-DD -> best day page number & whether any page for that day has ink
  const dayPageLookup = useMemo(() => {
    const map = new Map<string, { dayPage: number | null; written: boolean; anyPage: number }>();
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
  }, [pageDates, writtenPages]);

  const monthPages = useMemo(() => {
    const ym = `${String(viewYear).padStart(4, '0')}-${String(viewMonth).padStart(2, '0')}`;
    const yearPageList: Array<{ page: number; label: string; written: boolean }> = [];
    const monthPageList: Array<{ page: number; label: string; written: boolean }> = [];
    const weekPageList: Array<{ page: number; label: string; written: boolean }> = [];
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
        weekPageList.push({ page: pNum, label: pd.startDate ? `Wk ${pd.startDate.slice(5)}` : pd.date ?? `p.${pNum}`, written });
      }
    }
    return { yearPageList, monthPageList, weekPageList };
  }, [pageDates, writtenPages, viewYear, viewMonth]);

  if (!open) return null;

  const cells = monthGridCells(viewYear, viewMonth);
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

  return (
    <div
      className="ink-nb-cal-drawer"
      data-testid="ink-nb-cal-drawer"
      role="region"
      aria-label="Planner calendar & date mapping"
    >
      <div className="ink-nb-cal-head">
        <div className="ink-nb-cal-title">
          <Icon name="calendar" size={14} />
          <strong>Planner Calendar</strong>
          <span className="ink-nb-cal-counts">
            {writtenPages.size} inked · {mappedCount} dated
          </span>
        </div>
        <button
          type="button"
          className="notes-btn small icon-only"
          aria-label="Close planner calendar"
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      {/* Confirmation summary ("Found X day pages, Y week pages, Z month pages — looks right?") */}
      {!datesConfirmed && mappedCount > 0 && (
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
              onClick={() => setManualRuleOpen((v) => !v)}
            >
              Adjust
            </button>
          </div>
        </div>
      )}

      {/* Month header + grid */}
      <div className="ink-nb-cal-month-nav">
        <button type="button" className="notes-btn small icon-only" onClick={() => shiftMonth(-1)} aria-label="Previous month">
          <Icon name="arrow-left" size={13} />
        </button>
        <strong>{monthLabel}</strong>
        <button type="button" className="notes-btn small icon-only" onClick={() => shiftMonth(1)} aria-label="Next month">
          <Icon name="arrow-right" size={13} />
        </button>
      </div>

      <div className="ink-nb-cal-weekdays">
        {WEEKDAY_NAMES.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>
      <div className="ink-nb-cal-grid">
        {cells.map((c, idx) => {
          if (!c) return <span key={`empty-${idx}`} className="ink-nb-cal-cell empty" />;
          const hit = dayPageLookup.get(c.iso);
          const targetPage = hit?.dayPage ?? hit?.anyPage ?? null;
          const isCurrent = targetPage !== null && targetPage === currentPage;
          return (
            <button
              key={c.iso}
              type="button"
              disabled={targetPage === null}
              className={`ink-nb-cal-cell${targetPage ? ' mapped' : ''}${hit?.written ? ' written' : ''}${isCurrent ? ' current' : ''}`}
              title={
                targetPage
                  ? `${c.iso} → Page ${targetPage}${hit?.written ? ' (has ink)' : ''}`
                  : `${c.iso} (unmapped)`
              }
              onClick={() => {
                if (targetPage) onSelectPage(targetPage);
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
              key={`y-${p.page}`}
              type="button"
              className={`notes-btn small${p.page === currentPage ? ' active' : ''}`}
              onClick={() => onSelectPage(p.page)}
            >
              Year: {p.label}
            </button>
          ))}
          {monthPages.monthPageList.map((p) => (
            <button
              key={`m-${p.page}`}
              type="button"
              className={`notes-btn small${p.page === currentPage ? ' active' : ''}`}
              onClick={() => onSelectPage(p.page)}
            >
              Month p.{p.page}
            </button>
          ))}
          {monthPages.weekPageList.map((p) => (
            <button
              key={`w-${p.page}`}
              type="button"
              className={`notes-btn small${p.page === currentPage ? ' active' : ''}`}
              onClick={() => onSelectPage(p.page)}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}

      {/* Detection & manual override actions */}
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
          Ask AI to detect dates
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
        <span>Page {currentPage}:</span>
        <select value={editKind} onChange={(e) => setEditKind(e.target.value as InkNotebookPageKind)}>
          <option value="day">day</option>
          <option value="week">week</option>
          <option value="month">month</option>
          <option value="year">year</option>
          <option value="other">other</option>
        </select>
        <input
          type="text"
          placeholder="YYYY-MM-DD / YYYY-Www / YYYY-MM"
          value={editDate}
          onChange={(e) => setEditDate(e.target.value)}
        />
        <button type="submit" className="notes-btn small" disabled={busy}>
          Set page date
        </button>
      </form>

      {status && <div className="ink-nb-cal-status" role="status">{status}</div>}
      {error && <div className="ink-nb-cal-error" role="alert">{error}</div>}
    </div>
  );
}
