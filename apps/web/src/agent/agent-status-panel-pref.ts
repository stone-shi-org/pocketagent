import { clampPosition, type ViewportBounds } from '../notes/floating-panel.js';

/**
 * PA-252 (Epic PA-249): persistence and viewport-clamping helpers for the
 * floating live-agents mini status panel. Stored in `localStorage`, which is
 * naturally scoped per origin.
 */

export interface AgentStatusPanelPos {
  x: number;
  y: number;
}

export const AGENT_STATUS_PANEL_WIDTH = 252;
export const AGENT_STATUS_PANEL_FALLBACK_HEIGHT = 216;
export const AGENT_STATUS_PANEL_MARGIN = 16;
export const AGENT_STATUS_PANEL_POS_KEY = 'pocketagent:agent-status-panel.pos.v1';
export const AGENT_STATUS_PANEL_OPEN_KEY = 'pocketagent:agent-status-panel.open.v1';

/** Default placement: bottom-right corner inside the viewport margin. */
export function defaultAgentStatusPanelPos(
  bounds: ViewportBounds,
  size: { width: number; height: number } = {
    width: AGENT_STATUS_PANEL_WIDTH,
    height: AGENT_STATUS_PANEL_FALLBACK_HEIGHT,
  },
): AgentStatusPanelPos {
  const margin = bounds.margin ?? AGENT_STATUS_PANEL_MARGIN;
  return clampPosition(
    bounds.width - size.width - margin,
    bounds.height - size.height - margin,
    size.width,
    size.height,
    { ...bounds, margin },
  );
}

export function clampAgentStatusPanelPos(
  pos: AgentStatusPanelPos,
  size: { width: number; height: number },
  bounds: ViewportBounds,
): AgentStatusPanelPos {
  return clampPosition(pos.x, pos.y, size.width, size.height, {
    ...bounds,
    margin: bounds.margin ?? AGENT_STATUS_PANEL_MARGIN,
  });
}

export function loadAgentStatusPanelPos(
  bounds: ViewportBounds,
  size: { width: number; height: number } = {
    width: AGENT_STATUS_PANEL_WIDTH,
    height: AGENT_STATUS_PANEL_FALLBACK_HEIGHT,
  },
): AgentStatusPanelPos {
  const fallback = defaultAgentStatusPanelPos(bounds, size);
  try {
    const raw = localStorage.getItem(AGENT_STATUS_PANEL_POS_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const candidate = parsed as Partial<AgentStatusPanelPos>;
    if (
      typeof candidate.x !== 'number' ||
      !Number.isFinite(candidate.x) ||
      typeof candidate.y !== 'number' ||
      !Number.isFinite(candidate.y)
    ) {
      return fallback;
    }
    return clampAgentStatusPanelPos({ x: candidate.x, y: candidate.y }, size, bounds);
  } catch {
    return fallback;
  }
}

export function saveAgentStatusPanelPos(pos: AgentStatusPanelPos): void {
  try {
    localStorage.setItem(
      AGENT_STATUS_PANEL_POS_KEY,
      JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }),
    );
  } catch {
    /* ignore unavailable storage */
  }
}

/**
 * Remembered desktop open/docked preference (defaults to `false` = docked into
 * the LIVE tile / pill so the floating panel does not obscure existing screens
 * until opened, and remembers open or closed once toggled).
 */
export function loadAgentStatusPanelOpenPref(): boolean {
  try {
    return localStorage.getItem(AGENT_STATUS_PANEL_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveAgentStatusPanelOpenPref(open: boolean): void {
  try {
    localStorage.setItem(AGENT_STATUS_PANEL_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* ignore unavailable storage */
  }
}
