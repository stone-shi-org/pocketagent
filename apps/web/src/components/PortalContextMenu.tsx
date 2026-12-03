import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface ContextMenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  openUpward: boolean;
}

const DEFAULT_MENU_WIDTH = 196;
const MENU_MARGIN = 8;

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
 * scroll containers never clip it. Closes on outside click, right-click on the
 * backdrop, Escape, resize, or scroll.
 */
export function PortalContextMenu({
  pos,
  onClose,
  ariaLabel,
  children,
}: PortalContextMenuProps): JSX.Element | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [clampedLeft, setClampedLeft] = useState<number>(pos.left);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || typeof window === 'undefined') {
      setClampedLeft(pos.left);
      return;
    }
    const width = el.getBoundingClientRect().width;
    const maxLeft = Math.max(MENU_MARGIN, window.innerWidth - width - MENU_MARGIN);
    setClampedLeft(Math.round(Math.max(MENU_MARGIN, Math.min(pos.left, maxLeft))));
  }, [pos.left]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    const onScrollOrResize = (): void => {
      onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [onClose]);

  if (typeof document === 'undefined') return null;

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
        style={{
          left: `${clampedLeft}px`,
          ...(pos.openUpward
            ? { bottom: `${pos.bottom}px`, top: 'auto' }
            : { top: `${pos.top}px`, bottom: 'auto' }),
        }}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}
