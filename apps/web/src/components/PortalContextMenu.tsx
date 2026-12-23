import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.js';

export interface ContextMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  openUpward: boolean;
}

export interface ClampedMenuBox {
  left: number;
  top: number;
  maxHeight: number;
}

const DEFAULT_MENU_WIDTH = 196;
const MENU_MARGIN = 8;
const SUBMENU_OVERLAP_PX = 2;
const SUBMENU_PADDING_TOP_PX = 5;
const SUBMENU_CLOSE_DELAY_MS = 140;
const INLINE_SUBMENU_MAX_VIEWPORT_WIDTH = 560;
const PORTAL_MENU_ATTR = 'data-portal-context-menu';

/**
 * Computes fixed viewport coordinates for a portaled context menu anchored to a
 * trigger button (e.g. a `...` action button), aligning right edges and
 * flipping upward when there is not enough room below.
 */
export function computeContextMenuPosition(
  triggerRect: { top: number; bottom: number; right: number },
  viewport: { width: number; height: number },
  estimatedHeight: number,
  menuWidth = 188,
): ContextMenuPosition {
  const maxLeft = Math.max(MENU_MARGIN, viewport.width - menuWidth - MENU_MARGIN);
  const left = Math.round(
    Math.max(MENU_MARGIN, Math.min(triggerRect.right - menuWidth, maxLeft)),
  );
  const spaceBelow = viewport.height - triggerRect.bottom - MENU_MARGIN;
  const spaceAbove = triggerRect.top - MENU_MARGIN;
  const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
  if (openUpward) {
    return {
      left,
      bottom: Math.round(Math.max(MENU_MARGIN, viewport.height - triggerRect.top + 4)),
      openUpward: true,
    };
  }
  return {
    left,
    top: Math.round(Math.max(MENU_MARGIN, triggerRect.bottom + 4)),
    openUpward: false,
  };
}

/**
 * Computes fixed viewport coordinates for a right-click (`contextmenu`) menu
 * anchored directly at the pointer `(x, y)`, clamped inside viewport margins
 * and flipping upward when opening near the bottom edge.
 */
export function computePointerMenuPosition(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  estimatedHeight: number,
  menuWidth = DEFAULT_MENU_WIDTH,
): ContextMenuPosition {
  const maxLeft = Math.max(MENU_MARGIN, viewport.width - menuWidth - MENU_MARGIN);
  const left = Math.round(Math.max(MENU_MARGIN, Math.min(point.x, maxLeft)));
  const spaceBelow = viewport.height - point.y - MENU_MARGIN;
  const spaceAbove = point.y - MENU_MARGIN;
  const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
  if (openUpward) {
    return {
      left,
      bottom: Math.round(Math.max(MENU_MARGIN, viewport.height - point.y)),
      openUpward: true,
    };
  }
  return {
    left,
    top: Math.round(Math.max(MENU_MARGIN, point.y)),
    openUpward: false,
  };
}

/**
 * Clamps a rendered menu's actual width and height inside the viewport.
 *
 * When a menu overflows below its anchor (or above when `openUpward`), shifts
 * it vertically so the entire menu remains visible without scrolling whenever
 * its height fits within `viewport.height - 2 * margin`. Only when the menu is
 * taller than the viewport itself does it pin to `margin` and rely on internal
 * scrolling via `maxHeight`.
 */
export function clampMenuToViewport(
  pos: ContextMenuPosition,
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = MENU_MARGIN,
): ClampedMenuBox {
  const maxLeft = Math.max(margin, viewport.width - menuSize.width - margin);
  const left = Math.round(Math.max(margin, Math.min(pos.left, maxLeft)));
  const maxHeight = Math.max(120, Math.floor(viewport.height - margin * 2));
  const fitsViewport = menuSize.height <= maxHeight;

  let top: number;
  if (pos.openUpward && pos.bottom !== undefined) {
    const anchorBottom = viewport.height - pos.bottom;
    const idealTop = anchorBottom - menuSize.height;
    top = fitsViewport
      ? Math.round(Math.max(margin, Math.min(idealTop, viewport.height - menuSize.height - margin)))
      : margin;
  } else {
    const idealTop = pos.top ?? margin;
    if (idealTop + menuSize.height <= viewport.height - margin) {
      top = Math.round(Math.max(margin, idealTop));
    } else if (fitsViewport) {
      top = Math.round(Math.max(margin, viewport.height - menuSize.height - margin));
    } else {
      top = margin;
    }
  }

  return { left, top, maxHeight };
}

/**
 * Computes fixed viewport coordinates for a desktop flyout submenu anchored to
 * its parent menu trigger row. Prefers opening to the right, flips left when
 * near the right viewport edge, and clamps vertically inside viewport margins.
 */
export function computeSubmenuPosition(
  triggerRect: { top: number; right: number; left: number },
  submenuSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = MENU_MARGIN,
): ClampedMenuBox {
  const rightCandidate = triggerRect.right - SUBMENU_OVERLAP_PX;
  const leftCandidate = triggerRect.left - submenuSize.width + SUBMENU_OVERLAP_PX;
  let preferredLeft = rightCandidate;
  if (
    rightCandidate + submenuSize.width > viewport.width - margin &&
    leftCandidate >= margin
  ) {
    preferredLeft = leftCandidate;
  }
  return clampMenuToViewport(
    {
      left: preferredLeft,
      top: triggerRect.top - SUBMENU_PADDING_TOP_PX,
      openUpward: false,
    },
    submenuSize,
    viewport,
    margin,
  );
}

/**
 * Returns true when a capture-phase `scroll` event originated inside a portaled
 * context menu (or its flyout submenu) so scrolling a tall menu does not close
 * it, while scrolling background containers still dismisses it.
 */
export function shouldIgnorePortalScroll(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { closest?: (selector: string) => unknown };
  if (typeof el.closest !== 'function') return false;
  return el.closest(`[${PORTAL_MENU_ATTR}="1"]`) !== null;
}

/** Convenience helper for `onContextMenu` handlers on left-panel rows. */
export function positionFromContextMenuEvent(
  event: MouseEvent,
  estimatedHeight: number,
  menuWidth = DEFAULT_MENU_WIDTH,
): ContextMenuPosition {
  event.preventDefault();
  event.stopPropagation();
  return computePointerMenuPosition(
    { x: event.clientX, y: event.clientY },
    { width: window.innerWidth, height: window.innerHeight },
    estimatedHeight,
    menuWidth,
  );
}

/** Convenience helper for `...` trigger buttons opening the same portal menu. */
export function positionFromTriggerElement(
  triggerEl: HTMLElement,
  estimatedHeight: number,
  menuWidth = DEFAULT_MENU_WIDTH,
): ContextMenuPosition {
  return computeContextMenuPosition(
    triggerEl.getBoundingClientRect(),
    { width: window.innerWidth, height: window.innerHeight },
    estimatedHeight,
    menuWidth,
  );
}

interface PortalContextMenuProps {
  pos: ContextMenuPosition;
  onClose: () => void;
  ariaLabel?: string;
  children: ReactNode;
}

/**
 * Shared fixed-position context menu portaled to `document.body` so sidebar
 * scroll containers never clip it. Measures its actual rendered box to keep
 * every item inside the viewport, allows internal scrolling when taller than
 * the viewport, and closes on outside click, Escape, resize, or outside scroll.
 */
export function PortalContextMenu({
  pos,
  onClose,
  ariaLabel,
  children,
}: PortalContextMenuProps): JSX.Element | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<ClampedMenuBox | null>(null);

  const measureAndClamp = useCallback(() => {
    const el = menuRef.current;
    if (!el || typeof window === 'undefined') {
      setBox(null);
      return;
    }
    const rect = el.getBoundingClientRect();
    const naturalHeight = Math.max(rect.height, el.scrollHeight);
    const next = clampMenuToViewport(
      pos,
      { width: rect.width, height: naturalHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setBox((prev) =>
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }, [pos]);

  useLayoutEffect(() => {
    measureAndClamp();
    const el = menuRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      measureAndClamp();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureAndClamp]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    const onResize = (): void => {
      onClose();
    };
    const onScroll = (e: Event): void => {
      if (shouldIgnorePortalScroll(e.target)) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;

  const style = box
    ? {
        left: `${box.left}px`,
        top: `${box.top}px`,
        bottom: 'auto' as const,
        maxHeight: `${box.maxHeight}px`,
      }
    : {
        left: `${pos.left}px`,
        ...(pos.openUpward
          ? { bottom: `${pos.bottom}px`, top: 'auto' as const }
          : { top: `${pos.top}px`, bottom: 'auto' as const }),
      };

  return createPortal(
    <>
      <div
        className="menu-backdrop vault-portal-backdrop"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
        role="presentation"
      />
      <div
        ref={menuRef}
        className="menu project-menu vault-tree-portal-menu"
        role="menu"
        aria-label={ariaLabel}
        data-portal-context-menu="1"
        style={style}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}

export interface MenuSubmenuProps {
  label: string;
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}

function shouldUseInlineSubmenu(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth < INLINE_SUBMENU_MAX_VIEWPORT_WIDTH) return true;
  try {
    return Boolean(window.matchMedia?.('(pointer: coarse)').matches);
  } catch {
    return false;
  }
}

/**
 * Nested submenu item for `PortalContextMenu`.
 *
 * - On desktop fine-pointer viewports, opens a portaled flyout menu to the
 *   right (or left near the viewport edge) on hover, click, or ArrowRight so
 *   the parent menu's `overflow-y: auto` never clips it.
 * - On narrow viewports or touch devices, expands inline below the trigger row.
 */
export function MenuSubmenu({
  label,
  disabled = false,
  title,
  children,
}: MenuSubmenuProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [inlineMode, setInlineMode] = useState<boolean>(() => shouldUseInlineSubmenu());
  const [flyoutBox, setFlyoutBox] = useState<ClampedMenuBox | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  const openFlyout = useCallback(() => {
    if (disabled) return;
    cancelClose();
    const inline = shouldUseInlineSubmenu();
    setInlineMode(inline);
    setOpen(true);
  }, [cancelClose, disabled]);

  useLayoutEffect(() => {
    if (!open || inlineMode || typeof window === 'undefined') {
      setFlyoutBox(null);
      return;
    }
    const triggerEl = triggerRef.current;
    const flyoutEl = flyoutRef.current;
    if (!triggerEl || !flyoutEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const flyoutRect = flyoutEl.getBoundingClientRect();
    const naturalHeight = Math.max(flyoutRect.height, flyoutEl.scrollHeight);
    const next = computeSubmenuPosition(
      triggerRect,
      { width: flyoutRect.width || DEFAULT_MENU_WIDTH, height: naturalHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setFlyoutBox(next);
  }, [open, inlineMode]);

  const handleTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      openFlyout();
      requestAnimationFrame(() => {
        const first = flyoutRef.current?.querySelector<HTMLElement>(
          'button:not(:disabled), a[href]',
        );
        first?.focus();
      });
    } else if (e.key === 'ArrowLeft' && open) {
      e.preventDefault();
      setOpen(false);
    }
  };

  const handleFlyoutKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'ArrowLeft' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className="menu-item menu-submenu-trigger"
        disabled={disabled}
        title={title}
        onMouseEnter={() => {
          if (!shouldUseInlineSubmenu()) openFlyout();
        }}
        onMouseLeave={() => {
          if (!shouldUseInlineSubmenu()) scheduleClose();
        }}
        onClick={(e) => {
          e.stopPropagation();
          if (disabled) return;
          cancelClose();
          const inline = shouldUseInlineSubmenu();
          setInlineMode(inline);
          setOpen((prev) => !prev);
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="menu-item-label">{label}</span>
        <Icon
          name={inlineMode && open ? 'chevron-down' : 'chevron-right'}
          size={14}
          className="menu-submenu-chevron"
        />
      </button>

      {open && inlineMode && (
        <div className="menu-submenu-inline" role="menu" aria-label={label}>
          {children}
        </div>
      )}

      {open &&
        !inlineMode &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={flyoutRef}
            className="menu project-menu vault-tree-portal-menu vault-tree-portal-submenu"
            role="menu"
            aria-label={label}
            data-portal-context-menu="1"
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleClose}
            onKeyDown={handleFlyoutKeyDown}
            style={
              flyoutBox
                ? {
                    left: `${flyoutBox.left}px`,
                    top: `${flyoutBox.top}px`,
                    bottom: 'auto',
                    maxHeight: `${flyoutBox.maxHeight}px`,
                  }
                : {
                    left: `${Math.round((triggerRef.current?.getBoundingClientRect().right ?? 0) - SUBMENU_OVERLAP_PX)}px`,
                    top: `${Math.round((triggerRef.current?.getBoundingClientRect().top ?? MENU_MARGIN) - SUBMENU_PADDING_TOP_PX)}px`,
                    bottom: 'auto',
                  }
            }
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}
