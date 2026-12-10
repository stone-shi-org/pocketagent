import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import type {
  AgentStatusCounts,
  AgentStatusSummary,
  HubAgentSummaryHostEntry,
  HubAgentSummaryResponse,
  HubAgentSummaryTotals,
} from '@pocketagent/protocol';
import {
  AGENT_SUMMARY_BUCKETS,
  bucketCount,
  buildSummaryDots,
  countsForCodingAgents,
  countsForPocketAgents,
  countsForQueued,
  formatAgentSummaryCountsLabel,
  hostAgentsHash,
  miniPanelHostStatusLabel,
  totalBucketCount,
} from '../agent/agent-summary-buckets.js';
import {
  AGENT_STATUS_PANEL_FALLBACK_HEIGHT,
  AGENT_STATUS_PANEL_MARGIN,
  AGENT_STATUS_PANEL_WIDTH,
  clampAgentStatusPanelPos,
  loadAgentStatusPanelPos,
  saveAgentStatusPanelPos,
  type AgentStatusPanelPos,
} from '../agent/agent-status-panel-pref.js';
import { DRAG_CLICK_THRESHOLD, moveFromDrag } from '../notes/floating-panel.js';
import { AgentBucketDot } from './AgentSummaryParts.js';
import { AgentLiveDot } from './AgentLiveDock.js';
import { Icon } from './Icon.js';

const ROW_MAX_DOTS = 10;
const KEYBOARD_STEP = 20;

const ZERO_TOTALS: AgentStatusCounts = {
  needYou: 0,
  running: 0,
  unread: 0,
  idle: 0,
  queued: 0,
};

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest('button, a, input, select, textarea, [role="button"], [data-no-drag]'),
  );
}

function headerInset(): number {
  if (typeof document === 'undefined') return 0;
  const bar = document.querySelector('.tab-bar');
  if (!bar) return 0;
  const bottom = bar.getBoundingClientRect().bottom;
  return bottom > 0 ? Math.round(bottom) : 0;
}

export interface AgentStatusPanelBodyProps {
  mode: 'hub' | 'standalone';
  hubData: HubAgentSummaryResponse | null;
  standaloneData: AgentStatusSummary | null;
  totals: HubAgentSummaryTotals | null;
  loading: boolean;
  error: string | null;
  /** Displayed in standalone header (`Agents · <hostLabel>`). */
  hostLabel?: string | null;
  /** Expand button: opens `#/hub/agents` (Hub) or `#/agents` (standalone). */
  onExpand: () => void;
  /** Desktop only: docks the floating panel back into the LIVE tile / pill. */
  onMinimize?: () => void;
  /** Hub mode: opens that host's Agents view (`#/h/<hostId>/agents`). */
  onOpenHostAgents?: (hostId: string) => void;
  /** Standalone mode: opens this host's Agents view (`#/agents`). */
  onOpenStandaloneAgents?: () => void;
  /** Clicking `need` when > 0 opens the first pending approval's deep link. */
  onOpenFirstNeed?: () => void;
  /** Optional drag props attached to the header bar by the desktop floating wrapper. */
  dragProps?: {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  };
}

function DotStrip({ counts, maxDots = ROW_MAX_DOTS }: { counts: AgentStatusCounts; maxDots?: number }): JSX.Element {
  const { dots, overflow, total } = buildSummaryDots(counts, maxDots);
  if (total === 0) {
    return (
      <span className="agent-status-row-empty" aria-hidden="true">
        —
      </span>
    );
  }
  return (
    <span className="agent-status-row-dots" aria-hidden="true">
      {dots.map((bucket, idx) => (
        <AgentLiveDot key={`${bucket}-${idx}`} bucket={bucket} />
      ))}
      {overflow > 0 && <span className="agent-live-overflow">+{overflow}</span>}
    </span>
  );
}

function HubHostLine({
  entry,
  onOpenHostAgents,
}: {
  entry: HubAgentSummaryHostEntry;
  onOpenHostAgents?: (hostId: string) => void;
}): JSX.Element {
  const statusText = miniPanelHostStatusLabel(entry);
  const unavailable = entry.status !== 'ok';
  const href = hostAgentsHash(entry.hostId);
  const ariaLabel =
    entry.status === 'ok'
      ? `${entry.label}: ${formatAgentSummaryCountsLabel(entry.summary)} — open Agents view`
      : `${entry.label}: ${statusText} — open Agents view`;

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onOpenHostAgents?.(entry.hostId);
  };

  return (
    <a
      className={`agent-status-row${unavailable ? ' is-unavailable' : ''}`}
      href={href}
      onClick={handleClick}
      data-panel-host-id={entry.hostId}
      data-host-status={entry.status}
      aria-label={ariaLabel}
    >
      <span className="agent-status-row-name">{entry.label}</span>
      {entry.status === 'ok' ? (
        <DotStrip counts={entry.summary} />
      ) : (
        <span className={`agent-status-row-status is-${entry.status}`}>{statusText}</span>
      )}
    </a>
  );
}

/**
 * Pure presentational body shared by the desktop floating mini status panel and
 * the phone bottom sheet (`AgentStatusSheet`). Exported directly so unit tests
 * can snapshot Hub, standalone, empty, and overflow states via `renderToStaticMarkup`.
 */
export function AgentStatusPanelBody({
  mode,
  hubData,
  standaloneData,
  totals,
  loading,
  error,
  hostLabel,
  onExpand,
  onMinimize,
  onOpenHostAgents,
  onOpenStandaloneAgents,
  onOpenFirstNeed,
  dragProps,
}: AgentStatusPanelBodyProps): JSX.Element {
  const counts: AgentStatusCounts = totals ?? ZERO_TOTALS;
  const activeTotal = totalBucketCount(counts);
  const hostCount = hubData?.hosts.length ?? 0;

  const titleText =
    mode === 'hub'
      ? hubData !== null
        ? `Agents · ${hostCount} ${hostCount === 1 ? 'host' : 'hosts'}`
        : 'Agents'
      : hostLabel
        ? `Agents · ${hostLabel}`
        : 'Agents';

  const expandLabel = mode === 'hub' ? 'Open Agents dashboard' : 'Open Agents view';

  return (
    <div className="agent-status-panel-inner" data-panel-mode={mode}>
      <div
        className={`agent-status-header${dragProps ? ' is-draggable' : ''}`}
        {...(dragProps
          ? {
              onPointerDown: dragProps.onPointerDown,
              onKeyDown: dragProps.onKeyDown,
              tabIndex: 0,
              role: 'group',
              'aria-label': `${titleText} — drag to reposition`,
              title: 'Drag to reposition panel',
            }
          : {})}
      >
        <span
          className={`agent-status-header-dot${activeTotal > 0 ? ' is-active' : ''}`}
          aria-hidden="true"
        />
        <span className="agent-status-header-title">{titleText}</span>
        <div className="agent-status-header-actions">
          <button
            type="button"
            className="agent-status-icon-btn"
            onClick={onExpand}
            aria-label={expandLabel}
            title={expandLabel}
          >
            <Icon name="maximize" size={13} />
          </button>
          {onMinimize && (
            <button
              type="button"
              className="agent-status-icon-btn"
              onClick={onMinimize}
              aria-label="Minimize status panel"
              title="Dock to LIVE tile"
            >
              <Icon name="minus" size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="agent-status-totals" role="list" aria-label={formatAgentSummaryCountsLabel(counts)}>
        {AGENT_SUMMARY_BUCKETS.map((bucket) => {
          const count = bucketCount(counts, bucket.key);
          const isZero = count === 0;
          const isClickableNeed = bucket.key === 'needYou' && count > 0 && Boolean(onOpenFirstNeed);
          const cellClass = `agent-status-total agent-status-total--${bucket.key}${isZero ? ' is-zero' : ''}${bucket.hollow ? ' is-hollow' : ''}${isClickableNeed ? ' is-actionable' : ''}`;

          const inner = (
            <>
              <span className="agent-status-total-num">{count}</span>
              <span className="agent-status-total-label">
                <AgentBucketDot bucket={bucket.key} size="sm" />
                <span>{bucket.miniLabel}</span>
              </span>
            </>
          );

          if (isClickableNeed) {
            return (
              <button
                key={bucket.key}
                type="button"
                role="listitem"
                className={cellClass}
                onClick={onOpenFirstNeed}
                data-bucket={bucket.key}
                aria-label={`${count} need you — open first pending approval`}
                title="Open first pending approval"
              >
                {inner}
              </button>
            );
          }

          return (
            <div
              key={bucket.key}
              role="listitem"
              className={cellClass}
              data-bucket={bucket.key}
              aria-label={`${count} ${bucket.label.toLowerCase()}`}
            >
              {inner}
            </div>
          );
        })}
      </div>

      <div className="agent-status-divider" aria-hidden="true" />

      {error && totals === null ? (
        <div className="agent-status-empty" role="alert">
          {error}
        </div>
      ) : loading && totals === null ? (
        <div className="agent-status-empty">Loading…</div>
      ) : mode === 'hub' ? (
        <div className="agent-status-rows" aria-label="Agents by host">
          {hubData && hubData.hosts.length > 0 ? (
            hubData.hosts.map((entry) => (
              <HubHostLine
                key={entry.hostId}
                entry={entry}
                {...(onOpenHostAgents ? { onOpenHostAgents } : {})}
              />
            ))
          ) : (
            <div className="agent-status-empty">No hosts registered</div>
          )}
        </div>
      ) : standaloneData ? (
        <div className="agent-status-rows" aria-label="Agents by kind">
          {(
            [
              {
                key: 'coding',
                label: 'Coding agents',
                counts: countsForCodingAgents(standaloneData),
              },
              {
                key: 'pocket',
                label: 'Pocket Agents',
                counts: countsForPocketAgents(standaloneData),
              },
              {
                key: 'queued',
                label: 'Queued',
                counts: countsForQueued(standaloneData),
              },
            ] as const
          ).map((row) => (
            <button
              key={row.key}
              type="button"
              className="agent-status-row agent-status-row--kind"
              onClick={onOpenStandaloneAgents}
              data-kind-row={row.key}
              aria-label={`${row.label}: ${formatAgentSummaryCountsLabel(row.counts)} — open Agents view`}
            >
              <span className="agent-status-row-name">{row.label}</span>
              <DotStrip counts={row.counts} />
            </button>
          ))}
        </div>
      ) : (
        <div className="agent-status-empty">No active agents</div>
      )}
    </div>
  );
}

export interface AgentStatusMiniPanelProps
  extends Omit<AgentStatusPanelBodyProps, 'dragProps' | 'onMinimize'> {
  onMinimize: () => void;
  /** Optional initial position override for tests; otherwise reads localStorage. */
  initialPos?: AgentStatusPanelPos;
}

/**
 * PA-252 desktop floating mini status panel (~250 px wide, translucent macOS
 * stats-widget style, always on top, draggable, remembers position per origin).
 */
export function AgentStatusMiniPanel({
  initialPos,
  ...bodyProps
}: AgentStatusMiniPanelProps): JSX.Element {
  const panelRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const measureSize = useCallback(() => {
    const rect = panelRef.current?.getBoundingClientRect();
    return {
      width: rect && rect.width > 0 ? Math.round(rect.width) : AGENT_STATUS_PANEL_WIDTH,
      height: rect && rect.height > 0 ? Math.round(rect.height) : AGENT_STATUS_PANEL_FALLBACK_HEIGHT,
    };
  }, []);

  const currentBounds = useCallback(
    () => ({
      width: typeof window === 'undefined' ? 1280 : window.innerWidth,
      height: typeof window === 'undefined' ? 800 : window.innerHeight,
      topInset: headerInset(),
      margin: AGENT_STATUS_PANEL_MARGIN,
    }),
    [],
  );

  const [pos, setPos] = useState<AgentStatusPanelPos>(() =>
    initialPos ??
    loadAgentStatusPanelPos(
      {
        width: typeof window === 'undefined' ? 1280 : window.innerWidth,
        height: typeof window === 'undefined' ? 800 : window.innerHeight,
        topInset: headerInset(),
        margin: AGENT_STATUS_PANEL_MARGIN,
      },
      { width: AGENT_STATUS_PANEL_WIDTH, height: AGENT_STATUS_PANEL_FALLBACK_HEIGHT },
    ),
  );
  const posRef = useRef(pos);
  posRef.current = pos;

  const reclamp = useCallback(() => {
    const next = clampAgentStatusPanelPos(posRef.current, measureSize(), currentBounds());
    setPos((prev) => (prev.x === next.x && prev.y === next.y ? prev : next));
  }, [measureSize, currentBounds]);

  useEffect(() => {
    reclamp();
  }, [reclamp, bodyProps.hubData?.hosts.length, bodyProps.mode]);

  useEffect(() => {
    window.addEventListener('resize', reclamp);
    return () => window.removeEventListener('resize', reclamp);
  }, [reclamp]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const handleHeaderPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (isInteractiveDragTarget(e.target)) return;
      e.preventDefault();
      const startPointer = { x: e.clientX, y: e.clientY };
      const startPos = posRef.current;
      const size = measureSize();
      let moved = false;

      const onMove = (moveEvent: PointerEvent): void => {
        const dx = moveEvent.clientX - startPointer.x;
        const dy = moveEvent.clientY - startPointer.y;
        if (!moved && Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
        if (!moved) {
          moved = true;
          setIsDragging(true);
        }
        const next = moveFromDrag(startPos, dx, dy, size, currentBounds());
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => {
          setPos(next);
          rafRef.current = null;
        });
      };

      const onUp = (upEvent: PointerEvent): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        if (moved) {
          const dx = upEvent.clientX - startPointer.x;
          const dy = upEvent.clientY - startPointer.y;
          const finalPos = moveFromDrag(startPos, dx, dy, size, currentBounds());
          setPos(finalPos);
          saveAgentStatusPanelPos(finalPos);
          setIsDragging(false);
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [measureSize, currentBounds],
  );

  const handleDragKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -KEYBOARD_STEP;
      else if (e.key === 'ArrowRight') dx = KEYBOARD_STEP;
      else if (e.key === 'ArrowUp') dy = -KEYBOARD_STEP;
      else if (e.key === 'ArrowDown') dy = KEYBOARD_STEP;
      else return;
      e.preventDefault();
      const next = moveFromDrag(posRef.current, dx, dy, measureSize(), currentBounds());
      setPos(next);
      saveAgentStatusPanelPos(next);
    },
    [measureSize, currentBounds],
  );

  return (
    <aside
      ref={panelRef}
      className={`agent-status-panel${isDragging ? ' is-dragging' : ''}`}
      style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
      aria-label="Live agents status"
    >
      <AgentStatusPanelBody
        {...bodyProps}
        dragProps={{
          onPointerDown: handleHeaderPointerDown,
          onKeyDown: handleDragKeyDown,
        }}
      />
    </aside>
  );
}

export interface AgentStatusSheetProps
  extends Omit<AgentStatusPanelBodyProps, 'dragProps' | 'onMinimize'> {
  onClose: () => void;
}

/**
 * PA-252 phone bottom sheet showing the mini status panel's content when
 * tapping the header `LIVE` pill (reusing the `.sheet-backdrop` + `.sheet`
 * pattern from `HostSheet`).
 */
export function AgentStatusSheet({
  onClose,
  onExpand,
  onOpenHostAgents,
  onOpenStandaloneAgents,
  onOpenFirstNeed,
  ...rest
}: AgentStatusSheetProps): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="sheet-backdrop" onClick={onClose} role="presentation">
      <div
        className="sheet agent-status-sheet"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Live agents status"
      >
        <AgentStatusPanelBody
          {...rest}
          onExpand={() => {
            onClose();
            onExpand();
          }}
          {...(onOpenHostAgents
            ? {
                onOpenHostAgents: (hostId) => {
                  onClose();
                  onOpenHostAgents(hostId);
                },
              }
            : {})}
          {...(onOpenStandaloneAgents
            ? {
                onOpenStandaloneAgents: () => {
                  onClose();
                  onOpenStandaloneAgents();
                },
              }
            : {})}
          {...(onOpenFirstNeed
            ? {
                onOpenFirstNeed: () => {
                  onClose();
                  onOpenFirstNeed();
                },
              }
            : {})}
        />
        <button type="button" className="sheet-cancel" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
