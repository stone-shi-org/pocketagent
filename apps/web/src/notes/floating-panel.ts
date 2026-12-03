/**
 * PA-201 (ported from IQB `src/lib/floating-panel.ts`):
 * Pure size, position & drag maths for the floating Notes AI chat pill & window.
 * Kept DOM-free so clamping and drag calculations are directly unit-testable;
 * the React hook lives in `useFloatingPanel.ts`.
 */

export interface PanelLayout {
  open: boolean;
  maximized: boolean;
  width: number;
  height: number;
  /** Viewport left (px) for the expanded window when moved by the user. */
  x?: number;
  /** Viewport top (px) for the expanded window when moved by the user. */
  y?: number;
  /** Viewport left (px) for the minimized pill when moved by the user. */
  launcherX?: number;
  /** Viewport top (px) for the minimized pill when moved by the user. */
  launcherY?: number;
}

export type ResizeEdge = 'top' | 'left' | 'top-left' | 'right' | 'bottom' | 'bottom-right';

export interface Viewport {
  width: number;
  height: number;
}

export interface ViewportBounds extends Viewport {
  /** Height of any sticky header the floating widget must stay below. */
  topInset?: number;
  /** Edge padding inside the viewport. Defaults to PANEL_MARGIN. */
  margin?: number;
}

export const PANEL_MIN_W = 360;
export const PANEL_MIN_H = 400;
/** Gap kept between the window and every viewport edge. */
export const PANEL_MARGIN = 20;
/** Gap kept between the minimized launcher pill and every viewport edge. */
export const LAUNCHER_MARGIN = 12;
/** Pointer travel (px) before a press on the launcher pill counts as a drag instead of a click. */
export const DRAG_CLICK_THRESHOLD = 5;
export const PANEL_DEFAULT_W = 460;
export const PANEL_DEFAULT_H = 620;
export const PANEL_LAYOUT_STORAGE_KEY = 'pocketagent:vault-floating-chat.layout.v1';

export const DEFAULT_PANEL_LAYOUT: PanelLayout = {
  open: false,
  maximized: false,
  width: PANEL_DEFAULT_W,
  height: PANEL_DEFAULT_H,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Clamp a size to [minimum, viewport minus margins]. */
export function clampPanelSize(
  width: number,
  height: number,
  viewport: Viewport,
): { width: number; height: number } {
  const w = Number.isFinite(width) ? width : PANEL_DEFAULT_W;
  const h = Number.isFinite(height) ? height : PANEL_DEFAULT_H;
  return {
    width: Math.round(clamp(w, PANEL_MIN_W, viewport.width - 2 * PANEL_MARGIN)),
    height: Math.round(clamp(h, PANEL_MIN_H, viewport.height - 2 * PANEL_MARGIN)),
  };
}

/** Clamp a floating element's (left, top) viewport coordinates so it stays onscreen and below topInset. */
export function clampPosition(
  x: number,
  y: number,
  itemWidth: number,
  itemHeight: number,
  bounds: ViewportBounds,
): { x: number; y: number } {
  const margin = bounds.margin ?? PANEL_MARGIN;
  const topInset = Math.max(0, bounds.topInset ?? 0);
  const safeW = Number.isFinite(itemWidth) && itemWidth > 0 ? itemWidth : 0;
  const safeH = Number.isFinite(itemHeight) && itemHeight > 0 ? itemHeight : 0;
  const minX = margin;
  const maxX = Math.max(minX, bounds.width - safeW - margin);
  const minY = topInset + margin;
  const maxY = Math.max(minY, bounds.height - safeH - margin);
  const safeX = Number.isFinite(x) ? x : maxX;
  const safeY = Number.isFinite(y) ? y : maxY;
  return {
    x: Math.round(clamp(safeX, minX, maxX)),
    y: Math.round(clamp(safeY, minY, maxY)),
  };
}

/** New (x, y) viewport position after dragging an element by (dx, dy) from `start`. */
export function moveFromDrag(
  start: { x: number; y: number },
  dx: number,
  dy: number,
  itemSize: { width: number; height: number },
  bounds: ViewportBounds,
): { x: number; y: number } {
  return clampPosition(start.x + dx, start.y + dy, itemSize.width, itemSize.height, bounds);
}

/**
 * New size after dragging a resize handle by (dx, dy) from `start` for a
 * bottom-right anchored window.
 */
export function resizeFromDrag(
  start: { width: number; height: number },
  dx: number,
  dy: number,
  edge: ResizeEdge,
  viewport: Viewport,
): { width: number; height: number } {
  let width = start.width;
  let height = start.height;
  if (edge === 'left' || edge === 'top-left') width = start.width - dx;
  else if (edge === 'right' || edge === 'bottom-right') width = start.width + dx;
  if (edge === 'top' || edge === 'top-left') height = start.height - dy;
  else if (edge === 'bottom' || edge === 'bottom-right') height = start.height + dy;
  return clampPanelSize(width, height, viewport);
}

/**
 * New rect (x, y, width, height) after resizing a positioned window from any edge.
 * Keeps the opposite edge anchored while clamping to minimum size and viewport bounds.
 */
export function resizeWindowFromDrag(
  start: { x: number; y: number; width: number; height: number },
  dx: number,
  dy: number,
  edge: ResizeEdge,
  bounds: ViewportBounds,
): { x: number; y: number; width: number; height: number } {
  const margin = bounds.margin ?? PANEL_MARGIN;
  const topInset = Math.max(0, bounds.topInset ?? 0);
  const minX = margin;
  const minY = topInset + margin;
  const maxRight = Math.max(minX + PANEL_MIN_W, bounds.width - margin);
  const maxBottom = Math.max(minY + PANEL_MIN_H, bounds.height - margin);

  const rightEdge = start.x + start.width;
  const bottomEdge = start.y + start.height;

  let x = start.x;
  let y = start.y;
  let width = start.width;
  let height = start.height;

  if (edge === 'left' || edge === 'top-left') {
    const maxLeft = rightEdge - PANEL_MIN_W;
    x = Math.round(clamp(start.x + dx, minX, Math.max(minX, maxLeft)));
    width = Math.round(Math.max(PANEL_MIN_W, rightEdge - x));
  } else if (edge === 'right' || edge === 'bottom-right') {
    const maxW = Math.max(PANEL_MIN_W, maxRight - start.x);
    width = Math.round(clamp(start.width + dx, PANEL_MIN_W, maxW));
  }

  if (edge === 'top' || edge === 'top-left') {
    const maxTop = bottomEdge - PANEL_MIN_H;
    y = Math.round(clamp(start.y + dy, minY, Math.max(minY, maxTop)));
    height = Math.round(Math.max(PANEL_MIN_H, bottomEdge - y));
  } else if (edge === 'bottom' || edge === 'bottom-right') {
    const maxH = Math.max(PANEL_MIN_H, maxBottom - start.y);
    height = Math.round(clamp(start.height + dy, PANEL_MIN_H, maxH));
  }

  return { x, y, width, height };
}

/** Parse a stored layout; anything missing or malformed falls back to defaults. */
export function loadPanelLayout(
  raw: string | null | undefined,
  viewport: Viewport,
  opts: {
    defaultOpen?: boolean;
    defaultWidth?: number;
    defaultHeight?: number;
    topInset?: number;
    fullViewportHeight?: number;
  } = {},
): PanelLayout {
  let parsed: Partial<PanelLayout> = {};
  if (raw) {
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Partial<PanelLayout>;
      }
    } catch {
      /* ignore malformed JSON */
    }
  }
  const defaultW = opts.defaultWidth ?? PANEL_DEFAULT_W;
  const defaultH = opts.defaultHeight ?? PANEL_DEFAULT_H;
  const size = clampPanelSize(
    typeof parsed.width === 'number' ? parsed.width : defaultW,
    typeof parsed.height === 'number' ? parsed.height : defaultH,
    viewport,
  );
  const fullHeight = opts.fullViewportHeight ?? viewport.height + (opts.topInset ?? 0);
  const out: PanelLayout = {
    open: typeof parsed.open === 'boolean' ? parsed.open : Boolean(opts.defaultOpen),
    maximized: parsed.maximized === true,
    ...size,
  };
  if (
    typeof parsed.x === 'number' &&
    Number.isFinite(parsed.x) &&
    typeof parsed.y === 'number' &&
    Number.isFinite(parsed.y)
  ) {
    const pos = clampPosition(parsed.x, parsed.y, size.width, size.height, {
      width: viewport.width,
      height: fullHeight,
      topInset: opts.topInset ?? 0,
      margin: PANEL_MARGIN,
    });
    out.x = pos.x;
    out.y = pos.y;
  }
  if (
    typeof parsed.launcherX === 'number' &&
    Number.isFinite(parsed.launcherX) &&
    typeof parsed.launcherY === 'number' &&
    Number.isFinite(parsed.launcherY)
  ) {
    const lpos = clampPosition(parsed.launcherX, parsed.launcherY, 180, 44, {
      width: viewport.width,
      height: fullHeight,
      topInset: opts.topInset ?? 0,
      margin: LAUNCHER_MARGIN,
    });
    out.launcherX = lpos.x;
    out.launcherY = lpos.y;
  }
  return out;
}

export function serializePanelLayout(layout: PanelLayout): string {
  const payload: PanelLayout = {
    open: layout.open,
    maximized: layout.maximized,
    width: layout.width,
    height: layout.height,
  };
  if (
    typeof layout.x === 'number' &&
    Number.isFinite(layout.x) &&
    typeof layout.y === 'number' &&
    Number.isFinite(layout.y)
  ) {
    payload.x = Math.round(layout.x);
    payload.y = Math.round(layout.y);
  }
  if (
    typeof layout.launcherX === 'number' &&
    Number.isFinite(layout.launcherX) &&
    typeof layout.launcherY === 'number' &&
    Number.isFinite(layout.launcherY)
  ) {
    payload.launcherX = Math.round(layout.launcherX);
    payload.launcherY = Math.round(layout.launcherY);
  }
  return JSON.stringify(payload);
}
