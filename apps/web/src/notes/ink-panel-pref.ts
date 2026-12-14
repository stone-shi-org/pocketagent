import { clampPosition, type ViewportBounds } from './floating-panel.js';

export type InkPanelDockMode = 'docked' | 'floating';
export type InkPanelTab = 'all' | 'flagged' | 'inked';

export interface InkPanelPref {
  mode: InkPanelDockMode;
  collapsed: boolean;
  x?: number;
  y?: number;
}

export const INK_PANEL_WIDTH = 176;
export const INK_PANEL_FLOAT_WIDTH = 204;
export const INK_PANEL_FLOAT_HEIGHT = 480;
export const INK_PANEL_MARGIN = 12;

export const DEFAULT_INK_PANEL_PREF: InkPanelPref = {
  mode: 'docked',
  collapsed: false,
};

const STORAGE_KEY = 'pocketagent:ink-pages-panel:v1';

export function clampInkPanelPosition(pref: InkPanelPref, bounds: ViewportBounds): InkPanelPref {
  if (typeof pref.x !== 'number' || typeof pref.y !== 'number') return pref;
  const h = pref.collapsed ? 42 : Math.min(INK_PANEL_FLOAT_HEIGHT, Math.max(200, bounds.height - 32));
  const clamped = clampPosition(pref.x, pref.y, INK_PANEL_FLOAT_WIDTH, h, {
    ...bounds,
    margin: bounds.margin ?? INK_PANEL_MARGIN,
  });
  if (clamped.x === pref.x && clamped.y === pref.y) return pref;
  return { ...pref, x: clamped.x, y: clamped.y };
}

export function loadInkPanelPref(): InkPanelPref {
  if (typeof window === 'undefined') return { ...DEFAULT_INK_PANEL_PREF };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_INK_PANEL_PREF };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_INK_PANEL_PREF };
    }
    const base: InkPanelPref = {
      mode: parsed.mode === 'floating' ? 'floating' : 'docked',
      collapsed: parsed.collapsed === true,
    };
    if (
      typeof parsed.x === 'number' &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === 'number' &&
      Number.isFinite(parsed.y)
    ) {
      base.x = Math.round(parsed.x);
      base.y = Math.round(parsed.y);
    }
    return base;
  } catch {
    return { ...DEFAULT_INK_PANEL_PREF };
  }
}

export function saveInkPanelPref(pref: InkPanelPref): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage quota / private mode failures.
  }
}
