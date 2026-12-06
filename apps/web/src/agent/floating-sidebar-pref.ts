import { clampPosition, type ViewportBounds } from '../notes/floating-panel.js';

/**
 * PA-219: Persistence and viewport-clamping helpers for the collapsed desktop
 * sidebar floating panel. Reuses `clampPosition` from `notes/floating-panel.ts`
 * so boundary math stays in one place.
 */

export interface FloatingSidebarPos {
  x: number;
  y: number;
}

export const FLOATING_SIDEBAR_WIDTH = 248;
export const FLOATING_SIDEBAR_FALLBACK_HEIGHT = 280;
export const FLOATING_SIDEBAR_MINIMIZED_HEIGHT = 40;
export const FLOATING_SIDEBAR_MARGIN = 12;
export const FLOATING_SIDEBAR_IDLE_MS = 10_000;
export const FLOATING_SIDEBAR_STORAGE_KEY = 'pocketagent:floating-sidebar.pos.v1';
export const FLOATING_SIDEBAR_MINIMIZED_KEY = 'pocketagent:floating-sidebar.minimized.v1';

export function defaultFloatingSidebarPos(opts: {
  topInset?: number;
  railWidth?: number;
} = {}): FloatingSidebarPos {
  const rail = Math.max(0, opts.railWidth ?? 0);
  const topInset = Math.max(0, opts.topInset ?? 0);
  return {
    x: rail + FLOATING_SIDEBAR_MARGIN,
    y: topInset + FLOATING_SIDEBAR_MARGIN,
  };
}

export function clampFloatingSidebarPos(
  pos: FloatingSidebarPos,
  size: { width: number; height: number },
  bounds: ViewportBounds,
): FloatingSidebarPos {
  return clampPosition(pos.x, pos.y, size.width, size.height, {
    ...bounds,
    margin: bounds.margin ?? FLOATING_SIDEBAR_MARGIN,
  });
}

export function loadFloatingSidebarPos(
  bounds: ViewportBounds,
  size: { width: number; height: number },
  opts: { railWidth?: number } = {},
): FloatingSidebarPos {
  const fallback = clampFloatingSidebarPos(
    defaultFloatingSidebarPos({ topInset: bounds.topInset, railWidth: opts.railWidth }),
    size,
    bounds,
  );
  try {
    const raw = localStorage.getItem(FLOATING_SIDEBAR_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const candidate = parsed as Partial<FloatingSidebarPos>;
    if (
      typeof candidate.x !== 'number' ||
      !Number.isFinite(candidate.x) ||
      typeof candidate.y !== 'number' ||
      !Number.isFinite(candidate.y)
    ) {
      return fallback;
    }
    return clampFloatingSidebarPos({ x: candidate.x, y: candidate.y }, size, bounds);
  } catch {
    return fallback;
  }
}

export function saveFloatingSidebarPos(pos: FloatingSidebarPos): void {
  try {
    localStorage.setItem(
      FLOATING_SIDEBAR_STORAGE_KEY,
      JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }),
    );
  } catch {
    /* ignore unavailable storage */
  }
}

export function getFloatingSidebarMinimizedPref(): boolean {
  try {
    return localStorage.getItem(FLOATING_SIDEBAR_MINIMIZED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setFloatingSidebarMinimizedPref(minimized: boolean): void {
  try {
    if (minimized) localStorage.setItem(FLOATING_SIDEBAR_MINIMIZED_KEY, '1');
    else localStorage.removeItem(FLOATING_SIDEBAR_MINIMIZED_KEY);
  } catch {
    /* ignore unavailable storage */
  }
}
