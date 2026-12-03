import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clampPanelSize,
  clampPosition,
  DEFAULT_PANEL_LAYOUT,
  DRAG_CLICK_THRESHOLD,
  LAUNCHER_MARGIN,
  loadPanelLayout,
  moveFromDrag,
  PANEL_DEFAULT_H,
  PANEL_DEFAULT_W,
  PANEL_LAYOUT_STORAGE_KEY,
  PANEL_MARGIN,
  resizeFromDrag,
  resizeWindowFromDrag,
  serializePanelLayout,
  type PanelLayout,
  type ResizeEdge,
} from './floating-panel.js';

const KEYBOARD_STEP = 20;

export interface UseFloatingPanelOptions {
  storageKey?: string;
  defaultOpen?: boolean;
  defaultWidth?: number;
  defaultHeight?: number;
}

/** Height of the top tab bar (when present), which the floating window stays below. */
function headerInset(): number {
  if (typeof document === 'undefined') return 0;
  const bar = document.querySelector('.tab-bar');
  if (!bar) return 0;
  const bottom = bar.getBoundingClientRect().bottom;
  return bottom > 0 ? Math.round(bottom) : 0;
}

function viewport(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight - headerInset() };
}

function viewportBounds(margin: number) {
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    topInset: headerInset(),
    margin,
  };
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'button, select, option, input, textarea, a, [role="button"], [role="menu"], [role="menuitem"], [data-no-drag]',
    ),
  );
}

/**
 * PA-201 (ported from IQB `useFloatingPanel.ts`):
 * State + pointer handling for the floating Notes AI chat pill & window:
 * open/minimized, maximized, movable launcher pill, movable expanded window,
 * and 6-edge/corner resizing — persisted in `localStorage`.
 */
export function useFloatingPanel(options: UseFloatingPanelOptions = {}) {
  const storageKey = options.storageKey ?? PANEL_LAYOUT_STORAGE_KEY;
  const defaultOpen = options.defaultOpen ?? false;
  const defaultWidth = options.defaultWidth ?? PANEL_DEFAULT_W;
  const defaultHeight = options.defaultHeight ?? PANEL_DEFAULT_H;

  const [layout, setLayout] = useState<PanelLayout>(() => ({
    ...DEFAULT_PANEL_LAYOUT,
    open: defaultOpen,
    width: defaultWidth,
    height: defaultHeight,
  }));
  const [isResizing, setIsResizing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [topInset, setTopInset] = useState(0);
  const loadedRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const justDraggedRef = useRef(false);

  useEffect(() => {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(storageKey);
    } catch {
      /* ignore */
    }
    const inset = headerInset();
    setTopInset(inset);
    setLayout(
      loadPanelLayout(raw, viewport(), {
        defaultOpen,
        defaultWidth,
        defaultHeight,
        topInset: inset,
        fullViewportHeight: window.innerHeight,
      }),
    );
    loadedRef.current = true;
  }, [storageKey, defaultOpen, defaultWidth, defaultHeight]);

  useEffect(() => {
    if (!loadedRef.current || isResizing || isDragging) return;
    try {
      localStorage.setItem(storageKey, serializePanelLayout(layout));
    } catch {
      /* ignore */
    }
  }, [layout, isResizing, isDragging, storageKey]);

  useEffect(() => {
    const onResize = (): void => {
      const inset = headerInset();
      setTopInset(inset);
      setLayout((prev) => {
        const size = clampPanelSize(prev.width, prev.height, viewport());
        let nextX = prev.x;
        let nextY = prev.y;
        if (typeof prev.x === 'number' && typeof prev.y === 'number') {
          const clamped = clampPosition(prev.x, prev.y, size.width, size.height, {
            width: window.innerWidth,
            height: window.innerHeight,
            topInset: inset,
            margin: PANEL_MARGIN,
          });
          nextX = clamped.x;
          nextY = clamped.y;
        }
        let nextLX = prev.launcherX;
        let nextLY = prev.launcherY;
        if (typeof prev.launcherX === 'number' && typeof prev.launcherY === 'number') {
          const clampedL = clampPosition(prev.launcherX, prev.launcherY, 180, 44, {
            width: window.innerWidth,
            height: window.innerHeight,
            topInset: inset,
            margin: LAUNCHER_MARGIN,
          });
          nextLX = clampedL.x;
          nextLY = clampedL.y;
        }
        if (
          size.width === prev.width &&
          size.height === prev.height &&
          nextX === prev.x &&
          nextY === prev.y &&
          nextLX === prev.launcherX &&
          nextLY === prev.launcherY
        ) {
          return prev;
        }
        return {
          ...prev,
          ...size,
          ...(nextX !== undefined && nextY !== undefined ? { x: nextX, y: nextY } : {}),
          ...(nextLX !== undefined && nextLY !== undefined ? { launcherX: nextLX, launcherY: nextLY } : {}),
        };
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const open = useCallback(() => setLayout((prev) => (prev.open ? prev : { ...prev, open: true })), []);
  const minimize = useCallback(
    () => setLayout((prev) => (prev.open ? { ...prev, open: false } : prev)),
    [],
  );
  const toggleMaximize = useCallback(
    () => setLayout((prev) => ({ ...prev, maximized: !prev.maximized })),
    [],
  );
  const resetSize = useCallback(() => {
    setLayout((prev) => {
      const next: PanelLayout = {
        open: prev.open,
        maximized: false,
        ...clampPanelSize(defaultWidth, defaultHeight, viewport()),
      };
      if (prev.launcherX !== undefined && prev.launcherY !== undefined) {
        next.launcherX = prev.launcherX;
        next.launcherY = prev.launcherY;
      }
      return next;
    });
  }, [defaultWidth, defaultHeight]);

  const consumeJustDragged = useCallback(() => {
    if (!justDraggedRef.current) return false;
    justDraggedRef.current = false;
    return true;
  }, []);

  const startLauncherDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const pill = e.currentTarget;
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const rect = pill.getBoundingClientRect();
    const startPos = { x: rect.left, y: rect.top };
    const itemSize = { width: rect.width, height: rect.height };
    let moved = false;
    let prevUserSelect = '';
    let pending: { x: number; y: number } | null = null;

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
        moved = true;
        justDraggedRef.current = true;
        setIsDragging(true);
        prevUserSelect = document.body.style.userSelect;
        document.body.style.userSelect = 'none';
        try {
          pill.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      pending = { x: ev.clientX, y: ev.clientY };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (!pending) return;
        const pos = moveFromDrag(
          startPos,
          pending.x - startClientX,
          pending.y - startClientY,
          itemSize,
          viewportBounds(LAUNCHER_MARGIN),
        );
        setLayout((prev) => ({ ...prev, launcherX: pos.x, launcherY: pos.y }));
      });
    };

    const onEnd = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (moved) {
        try {
          pill.releasePointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        const pos = moveFromDrag(
          startPos,
          ev.clientX - startClientX,
          ev.clientY - startClientY,
          itemSize,
          viewportBounds(LAUNCHER_MARGIN),
        );
        setLayout((prev) => ({ ...prev, launcherX: pos.x, launcherY: pos.y }));
        document.body.style.userSelect = prevUserSelect;
        setIsDragging(false);
        setTimeout(() => {
          justDraggedRef.current = false;
        }, 0);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }, []);

  const startWindowDrag = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if (isInteractiveDragTarget(e.target)) return;
    const header = e.currentTarget;
    const winEl = header.closest('.notes-floating-chat-window') as HTMLElement | null;
    if (!winEl) return;

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const rect = winEl.getBoundingClientRect();
    const wasMaximized = layoutRef.current.maximized;
    let startPos = { x: rect.left, y: rect.top };
    let itemSize = { width: rect.width, height: rect.height };
    let moved = false;
    let prevUserSelect = '';
    let pending: { x: number; y: number } | null = null;

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startClientX;
      const dy = ev.clientY - startClientY;
      if (!moved) {
        if (Math.hypot(dx, dy) < DRAG_CLICK_THRESHOLD) return;
        moved = true;
        if (wasMaximized) {
          const restored = clampPanelSize(
            layoutRef.current.width,
            layoutRef.current.height,
            viewport(),
          );
          const ratioX =
            rect.width > 0
              ? Math.max(0.15, Math.min(0.85, (startClientX - rect.left) / rect.width))
              : 0.5;
          const anchored = clampPosition(
            startClientX - restored.width * ratioX,
            startClientY - Math.min(24, Math.max(10, startClientY - rect.top)),
            restored.width,
            restored.height,
            viewportBounds(PANEL_MARGIN),
          );
          startPos = anchored;
          itemSize = restored;
          setLayout((prev) => ({
            ...prev,
            maximized: false,
            ...restored,
            x: anchored.x,
            y: anchored.y,
          }));
        }
        setIsDragging(true);
        prevUserSelect = document.body.style.userSelect;
        document.body.style.userSelect = 'none';
        try {
          header.setPointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      pending = { x: ev.clientX, y: ev.clientY };
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (!pending) return;
        const pos = moveFromDrag(
          startPos,
          pending.x - startClientX,
          pending.y - startClientY,
          itemSize,
          viewportBounds(PANEL_MARGIN),
        );
        setLayout((prev) => ({ ...prev, x: pos.x, y: pos.y }));
      });
    };

    const onEnd = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (moved) {
        try {
          header.releasePointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        const pos = moveFromDrag(
          startPos,
          ev.clientX - startClientX,
          ev.clientY - startClientY,
          itemSize,
          viewportBounds(PANEL_MARGIN),
        );
        setLayout((prev) => ({ ...prev, x: pos.x, y: pos.y }));
        document.body.style.userSelect = prevUserSelect;
        setIsDragging(false);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  }, []);

  const startResize = useCallback(
    (edge: ResizeEdge) => (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const handle = e.currentTarget;
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = (handle.parentElement ?? handle).getBoundingClientRect();
      const hasCustomPos =
        typeof layoutRef.current.x === 'number' && typeof layoutRef.current.y === 'number';
      const usePositioned =
        hasCustomPos || edge === 'right' || edge === 'bottom' || edge === 'bottom-right';
      const startRect = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        ...clampPanelSize(rect.width, rect.height, viewport()),
      };
      setLayout((prev) => ({
        ...prev,
        width: startRect.width,
        height: startRect.height,
        maximized: false,
        ...(usePositioned ? { x: startRect.x, y: startRect.y } : {}),
      }));
      setIsResizing(true);
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';

      let pending: { x: number; y: number } | null = null;
      const applyResize = (clientX: number, clientY: number): void => {
        const dx = clientX - startX;
        const dy = clientY - startY;
        if (usePositioned) {
          const next = resizeWindowFromDrag(startRect, dx, dy, edge, viewportBounds(PANEL_MARGIN));
          setLayout((prev) => ({ ...prev, ...next }));
        } else {
          const size = resizeFromDrag(startRect, dx, dy, edge, viewport());
          setLayout((prev) => ({ ...prev, ...size }));
        }
      };

      const onMove = (ev: PointerEvent): void => {
        pending = { x: ev.clientX, y: ev.clientY };
        if (rafRef.current !== null) return;
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          if (!pending) return;
          applyResize(pending.x, pending.y);
        });
      };
      const onEnd = (ev: PointerEvent): void => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onEnd);
        handle.removeEventListener('pointercancel', onEnd);
        try {
          handle.releasePointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        applyResize(ev.clientX, ev.clientY);
        document.body.style.userSelect = prevUserSelect;
        setIsResizing(false);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onEnd);
      handle.addEventListener('pointercancel', onEnd);
    },
    [],
  );

  const keyResize = useCallback(
    (edge: ResizeEdge) => (e: React.KeyboardEvent<HTMLElement>) => {
      let dx = 0;
      let dy = 0;
      if (edge !== 'top' && edge !== 'bottom') {
        if (e.key === 'ArrowLeft') dx = -KEYBOARD_STEP;
        else if (e.key === 'ArrowRight') dx = KEYBOARD_STEP;
      }
      if (edge !== 'left' && edge !== 'right') {
        if (e.key === 'ArrowUp') dy = -KEYBOARD_STEP;
        else if (e.key === 'ArrowDown') dy = KEYBOARD_STEP;
      }
      if (!dx && !dy) return;
      e.preventDefault();
      const rect = (e.currentTarget.parentElement ?? e.currentTarget).getBoundingClientRect();
      const hasCustomPos =
        typeof layoutRef.current.x === 'number' && typeof layoutRef.current.y === 'number';
      if (hasCustomPos || edge === 'right' || edge === 'bottom' || edge === 'bottom-right') {
        const next = resizeWindowFromDrag(
          { x: Math.round(rect.left), y: Math.round(rect.top), width: rect.width, height: rect.height },
          dx,
          dy,
          edge,
          viewportBounds(PANEL_MARGIN),
        );
        setLayout((prev) => ({ ...prev, ...next, maximized: false }));
      } else {
        const size = resizeFromDrag(
          { width: rect.width, height: rect.height },
          dx,
          dy,
          edge,
          viewport(),
        );
        setLayout((prev) => ({ ...prev, ...size, maximized: false }));
      }
    },
    [],
  );

  return {
    layout,
    isResizing,
    isDragging,
    topInset,
    open,
    minimize,
    toggleMaximize,
    resetSize,
    startResize,
    keyResize,
    startWindowDrag,
    startLauncherDrag,
    consumeJustDragged,
  };
}
