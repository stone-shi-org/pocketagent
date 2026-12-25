import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatDotState } from '@pocketagent/protocol';
import { ChatStatusDot } from './ChatStatusDot.js';
import { Icon } from './Icon.js';
import { nativeBridge } from '../native-bridge.js';

export interface Tab {
  id: string;
  title: string;
  /** The same status dot the sidebar row draws (PA-165) — see
      `chatDotState` — or null for none. */
  status: ChatDotState | null;
  /** Optional custom accessible label/tooltip for the status dot (e.g. waiting on subagent/timer). */
  statusLabel?: string | undefined;
  /** VS Code's name for the strip's one reusable, unpinned tab — a single
      click on a project-tree row lands here instead of opening a new tab.
      Shown in italics, same affordance VS Code uses. */
  preview: boolean;
  /** Pinned tabs stay grouped at the front of the tab strip and are skipped by
      "Close All" / "Close all except this one" invoked from other tabs. */
  pinned: boolean;
  /**
   * Which machine this tab is on, or null to say nothing (PA-67).
   *
   * Set only when tabs from more than one host are open at once, which is the
   * only time it carries information — and it is deliberately the *one* place
   * in the app where a host is rendered per row. The home screen's rows must
   * not do this (the standing "a chat is its title and, if running, a green
   * dot" convention, resolved there by grouping under a heading instead), but
   * a tab strip is chrome, and two hosts can genuinely have identically-titled
   * chats open side by side with nothing else to tell them apart.
   */
  hostLabel?: string | null;
  /** PA-205: Optional leading icon element (e.g. resolved note icon on Notes tabs). */
  icon?: JSX.Element | null;
}

interface Props {
  tabs: Tab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** Called once, on pointer up, with the full reordered id list. */
  onReorder: (orderedIds: string[]) => void;
  /** Right-click menu: "Pin tab" / "Unpin tab". */
  onTogglePin: (id: string) => void;
  /** Right-click menu: "Close All" — receives the tab that triggered it so a
      pinned tab closes on its own "Close All" while other pinned tabs remain. */
  onCloseAll: (sourceTabId?: string) => void;
  /** Right-click menu: "Close all except this one" — called with the id of
      the tab that was right-clicked. */
  onCloseOthers: (keepId: string) => void;
  /** Optional extra class name (e.g. `tab-bar--nested` for the inner note tab strip). */
  className?: string;
  /** Optional accessible label for the tablist container. */
  ariaLabel?: string;
  /** Optional `data-testid` for the tablist container. */
  testId?: string;
  /** When true, overflow tabs scroll horizontally and the active tab scrolls into view. */
  scrollOverflow?: boolean;
  /** Optional double-click callback on a tab (e.g. promote a preview tab to permanent). */
  onDoubleClickTab?: (id: string) => void;
  /** When true, middle-clicking a tab closes it (enabled for nested note tabs only). */
  closeOnMiddleClick?: boolean;
  /** Optional right-click menu action: "Close tabs to the right". */
  onCloseToRight?: (sourceTabId: string) => void;
  /** Optional right-click menu action: "Reveal in file tree". */
  onRevealInTree?: (id: string) => void;
  /** Optional predicate deciding whether "Reveal in file tree" is shown for a tab. */
  canRevealTab?: (id: string) => boolean;
  /** Optional leading chrome rendered before the tab-list dropdown (e.g. standalone minimized sidebar dock). */
  leadingSlot?: ReactNode;
}

/** Where a tab's right-click menu opens, and which tab it's for. */
interface ContextMenuState {
  tabId: string;
  x: number;
  y: number;
}

/** Minimum pointer travel (px) before a tab press turns into a drag-reorder. */
export const TAB_DRAG_THRESHOLD_PX = 6;

/**
 * Computes the destination index for a dragged tab using neighbor midpoints:
 * - Moving left only advances once `clientX` crosses a left neighbor's midpoint.
 * - Moving right only advances once `clientX` crosses a right neighbor's midpoint.
 *
 * Ignoring the dragged tab's own midpoint guarantees that clicking the right
 * half of a tab (or jittering inside its bounds) never teleports it right.
 */
export function computeTabDragTargetIndex(
  clientX: number,
  fromIndex: number,
  minIndex: number,
  maxIndex: number,
  rects: readonly { left: number; width: number }[],
): number {
  if (fromIndex < minIndex || fromIndex > maxIndex) return fromIndex;

  for (let i = minIndex; i < fromIndex; i++) {
    const rect = rects[i];
    if (!rect) continue;
    if (clientX < rect.left + rect.width / 2) {
      return i;
    }
  }

  for (let i = maxIndex; i > fromIndex; i--) {
    const rect = rects[i];
    if (!rect) continue;
    if (clientX > rect.left + rect.width / 2) {
      return i;
    }
  }

  return fromIndex;
}

/**
 * The desktop workspace's browser-style tab strip.
 *
 * Purely presentational — `DesktopShell` owns which sessions are open, which
 * one is active, and what happens when one closes. This only renders the
 * strip and reports gestures back up.
 *
 * Reordering uses pointer events with `setPointerCapture`, the same approach
 * `ApprovalSheet`'s drag handle uses, rather than the native HTML5 `draggable`
 * API — that fights touch scroll and image dragging. Each move re-measures
 * every tab's current on-screen position and re-derives the insertion point
 * from the pointer's x — simple enough for a strip with a handful of tabs,
 * and self-correcting since the next move always reads freshly rendered
 * positions rather than trusting stale ones.
 */
export function TabBar({
  tabs,
  activeId,
  onSelect,
  onClose,
  onReorder,
  onTogglePin,
  onCloseAll,
  onCloseOthers,
  className,
  ariaLabel,
  testId,
  scrollOverflow = false,
  onDoubleClickTab,
  closeOnMiddleClick = false,
  onCloseToRight,
  onRevealInTree,
  canRevealTab,
  leadingSlot,
}: Props): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const listTriggerRef = useRef<HTMLButtonElement>(null);
  const dragStateRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
  } | null>(null);
  const liveOrderRef = useRef<string[] | null>(null);
  const suppressClickRef = useRef(false);
  const [liveOrder, setLiveOrder] = useState<string[] | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  // Position, not just a boolean: both this and the right-click menu below
  // render `position: fixed` at explicit viewport coordinates rather than
  // `position: absolute` anchored to a relative ancestor — `.tab-bar` clips
  // its own overflow (see its doc comment) and `.workspace` above it does
  // too, so an absolutely-positioned popup nested inside either would render
  // and then immediately vanish, clipped before it could ever be seen.
  const [listMenuAt, setListMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const order = liveOrder ?? tabs.map((t) => t.id);
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const ordered = order.map((id) => byId.get(id)).filter((t): t is Tab => t !== undefined);

  // Keep the active tab visible when the strip overflows horizontally.
  useEffect(() => {
    if (!scrollOverflow || !activeId) return;
    const container = containerRef.current;
    if (!container) return;
    const el = Array.from(container.querySelectorAll<HTMLElement>('[data-tab-id]')).find(
      (node) => node.dataset.tabId === activeId,
    );
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [scrollOverflow, activeId, tabs.length]);

  function toggleTabList(): void {
    if (listMenuAt) {
      setListMenuAt(null);
      return;
    }
    const rect = listTriggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setListMenuAt({ x: rect.left, y: rect.bottom });
  }

  // Same Escape-to-close as `ProjectMenu`/`OverflowMenu`, shared across
  // whichever of the two popups (tab list, right-click menu) is open.
  useEffect(() => {
    if (!listMenuAt && !contextMenu) return;
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key !== 'Escape') return;
      setListMenuAt(null);
      setContextMenu(null);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listMenuAt, contextMenu]);

  function startDrag(e: React.PointerEvent<HTMLDivElement>, id: string): void {
    if (e.button !== 0) return;
    // A click on the close button lands here first (it's inside the tab); let
    // it through as a click instead of arming a drag.
    if ((e.target as HTMLElement).closest('button')) return;
    // Arm a potential drag without capturing the pointer or re-rendering yet;
    // actual drag mode starts only after passing `TAB_DRAG_THRESHOLD_PX` so
    // ordinary clicks and window-focus clicks never jitter or lose `onClick`.
    dragStateRef.current = {
      id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      active: false,
    };
  }

  function drag(e: React.PointerEvent<HTMLDivElement>): void {
    const state = dragStateRef.current;
    const container = containerRef.current;
    if (!state || state.pointerId !== e.pointerId || !container) return;
    // If the mouse button was released outside the tab before pointer capture
    // was acquired, abort the armed gesture cleanly.
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      dragStateRef.current = null;
      return;
    }
    if (!state.active) {
      if (Math.hypot(e.clientX - state.startX, e.clientY - state.startY) < TAB_DRAG_THRESHOLD_PX) {
        return;
      }
      state.active = true;
      try {
        // Capture on the stable `.tab-bar` container rather than the individual
        // tab element: reordering keyed tabs moves the tab node in the DOM, which
        // would release capture and fire `lostpointercapture` mid-drag.
        container.setPointerCapture(e.pointerId);
      } catch {
        /* ignore if element detached or capture unavailable */
      }
      setDraggingId(state.id);
    }

    const id = state.id;
    const items = Array.from(container.querySelectorAll<HTMLElement>('[data-tab-id]'));
    const ids = items.map((el) => el.dataset.tabId as string);
    const fromIndex = ids.indexOf(id);
    if (fromIndex === -1) return;
    const draggedTab = byId.get(id);
    if (!draggedTab) return;
    const pinnedCount = ids.filter((tid) => byId.get(tid)?.pinned).length;
    const minIndex = draggedTab.pinned ? 0 : pinnedCount;
    const maxIndex = draggedTab.pinned ? Math.max(0, pinnedCount - 1) : items.length - 1;
    const rects = items.map((el) => el.getBoundingClientRect());
    const toIndex = computeTabDragTargetIndex(e.clientX, fromIndex, minIndex, maxIndex, rects);
    if (toIndex === fromIndex) return;
    const next = ids.slice();
    next.splice(fromIndex, 1);
    next.splice(toIndex, 0, id);
    liveOrderRef.current = next;
    setLiveOrder(next);
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>): void {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const container = containerRef.current;
    if (container?.hasPointerCapture(e.pointerId)) {
      container.releasePointerCapture(e.pointerId);
    }
    const wasActive = state.active;
    const finalOrder = liveOrderRef.current;
    dragStateRef.current = null;
    liveOrderRef.current = null;
    if (wasActive) {
      setDraggingId(null);
      setLiveOrder(null);
      // Suppress the trailing synthetic click after a real drag so dropping a
      // reordered tab doesn't also unexpectedly switch selection.
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (finalOrder) onReorder(finalOrder);
    }
  }

  function cancelDrag(e: React.PointerEvent<HTMLDivElement>): void {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const container = containerRef.current;
    if (container?.hasPointerCapture(e.pointerId)) {
      container.releasePointerCapture(e.pointerId);
    }
    const wasActive = state.active;
    dragStateRef.current = null;
    liveOrderRef.current = null;
    if (wasActive) {
      setDraggingId(null);
      setLiveOrder(null);
    }
  }

  const renderTab = (tab: Tab): JSX.Element => (
    <div
      key={tab.id}
      data-tab-id={tab.id}
      role="tab"
      aria-selected={tab.id === activeId}
      className={[
        'tab',
        tab.id === activeId ? 'active' : '',
        tab.id === draggingId ? 'dragging' : '',
        tab.preview ? 'preview' : '',
        tab.pinned ? 'pinned' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onPointerDown={(e) => startDrag(e, tab.id)}
      onClick={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        if (tab.id !== activeId) nativeBridge.haptic('selection');
        onSelect(tab.id);
      }}
      onDoubleClick={() => onDoubleClickTab?.(tab.id)}
      onAuxClick={(e) => {
        if (closeOnMiddleClick && e.button === 1) {
          e.preventDefault();
          onClose(tab.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        const maxLeft = typeof window !== 'undefined' ? Math.max(8, window.innerWidth - 220) : e.clientX;
        const maxTop = typeof window !== 'undefined' ? Math.max(8, window.innerHeight - 240) : e.clientY;
        setContextMenu({
          tabId: tab.id,
          x: Math.min(e.clientX, maxLeft),
          y: Math.min(e.clientY, maxTop),
        });
      }}
      title={tab.pinned ? `${tab.title} (pinned)` : tab.title}
    >
      {tab.pinned && (
        <Icon name="pin" size={12} className="tab-pin-icon" aria-label="Pinned tab" />
      )}
      <ChatStatusDot state={tab.status} label={tab.statusLabel} />
      {tab.icon}
      {tab.hostLabel && <span className="tab-host">{tab.hostLabel}</span>}
      <span className="tab-title">{tab.title}</span>
      <button
        type="button"
        className="tab-close"
        onClick={(e) => {
          e.stopPropagation();
          onClose(tab.id);
        }}
        aria-label={`Close ${tab.title}`}
      >
        <Icon name="close" size={13} />
      </button>
    </div>
  );

  return (
    <>
      <div
        className={['tab-bar', scrollOverflow ? 'tab-bar--scrollable' : '', className ?? '']
          .filter(Boolean)
          .join(' ')}
        ref={containerRef}
        role="tablist"
        aria-label={ariaLabel}
        data-testid={testId}
        onPointerMove={drag}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
      >
        {leadingSlot && <div className="tab-bar-leading">{leadingSlot}</div>}

        {/* Chrome's own "search tabs" chevron: a fixed-width dropdown ahead of
            the (shrinking) tab strip, listing every open tab regardless of
            whether it currently has room to show its own label. */}
        <div className="tab-list-dropdown">
          <button
            type="button"
            ref={listTriggerRef}
            className="tab-list-trigger"
            onClick={toggleTabList}
            aria-label="List all tabs"
            aria-haspopup="menu"
            aria-expanded={listMenuAt !== null}
          >
            <Icon name="chevron-down" size={14} />
          </button>
          {listMenuAt && (
            <>
              <div className="menu-backdrop" onClick={() => setListMenuAt(null)} role="presentation" />
              <div
                className="menu tab-list-menu"
                role="menu"
                style={{ top: listMenuAt.y, left: listMenuAt.x }}
              >
                {ordered.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="menuitem"
                    className={[
                      tab.id === activeId ? 'active' : '',
                      tab.preview ? 'preview' : '',
                      tab.pinned ? 'pinned' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => {
                      setListMenuAt(null);
                      onSelect(tab.id);
                    }}
                  >
                    {tab.pinned && <Icon name="pin" size={12} className="tab-pin-icon" />}
                    <ChatStatusDot state={tab.status} label={tab.statusLabel} />
                    {tab.icon}
                    <span className="tab-list-item-title">
                      {tab.hostLabel ? `${tab.hostLabel} · ${tab.title}` : tab.title}
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {scrollOverflow ? (
          <div className="tab-bar-scroll">{ordered.map(renderTab)}</div>
        ) : (
          ordered.map(renderTab)
        )}
      </div>

      {contextMenu && (() => {
        const menuTab = ordered.find((t) => t.id === contextMenu.tabId);
        const menuIndex = ordered.findIndex((t) => t.id === contextMenu.tabId);
        const closeableOthersCount = ordered.filter(
          (t) => !t.pinned && t.id !== contextMenu.tabId,
        ).length;
        const closeableRightCount =
          menuIndex >= 0 ? ordered.slice(menuIndex + 1).filter((t) => !t.pinned).length : 0;
        const showReveal = Boolean(onRevealInTree) && (!canRevealTab || canRevealTab(contextMenu.tabId));
        return (
          <>
            <div className="menu-backdrop" onClick={() => setContextMenu(null)} role="presentation" />
            <div
              className="menu tab-context-menu"
              role="menu"
              style={{ top: contextMenu.y, left: contextMenu.x }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetId = contextMenu.tabId;
                  setContextMenu(null);
                  onTogglePin(targetId);
                }}
              >
                {menuTab?.pinned ? 'Unpin tab' : 'Pin tab'}
              </button>
              {showReveal && onRevealInTree && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const targetId = contextMenu.tabId;
                    setContextMenu(null);
                    onRevealInTree(targetId);
                  }}
                >
                  Reveal in file tree
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetId = contextMenu.tabId;
                  setContextMenu(null);
                  onClose(targetId);
                }}
              >
                Close
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={closeableOthersCount === 0}
                onClick={() => {
                  const targetId = contextMenu.tabId;
                  setContextMenu(null);
                  onCloseOthers(targetId);
                }}
              >
                Close all except this one
              </button>
              {onCloseToRight && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={closeableRightCount === 0}
                  onClick={() => {
                    const targetId = contextMenu.tabId;
                    setContextMenu(null);
                    onCloseToRight(targetId);
                  }}
                >
                  Close tabs to the right
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetId = contextMenu.tabId;
                  setContextMenu(null);
                  onCloseAll(targetId);
                }}
              >
                Close All
              </button>
            </div>
          </>
        );
      })()}
    </>
  );
}
