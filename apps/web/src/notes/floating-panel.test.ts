import { describe, expect, it } from 'vitest';
import {
  clampPanelSize,
  clampPosition,
  loadPanelLayout,
  moveFromDrag,
  PANEL_DEFAULT_H,
  PANEL_DEFAULT_W,
  PANEL_MARGIN,
  PANEL_MIN_H,
  PANEL_MIN_W,
  resizeFromDrag,
  resizeWindowFromDrag,
  serializePanelLayout,
} from './floating-panel.js';

describe('floating-panel math (PA-201)', () => {
  const vp = { width: 1440, height: 900 };

  it('clamps panel sizes to [min, viewport - 2*margin]', () => {
    expect(clampPanelSize(100, 100, vp)).toEqual({ width: PANEL_MIN_W, height: PANEL_MIN_H });
    expect(clampPanelSize(2000, 2000, vp)).toEqual({
      width: vp.width - 2 * PANEL_MARGIN,
      height: vp.height - 2 * PANEL_MARGIN,
    });
    expect(clampPanelSize(Number.NaN, Number.POSITIVE_INFINITY, vp)).toEqual({
      width: PANEL_DEFAULT_W,
      height: PANEL_DEFAULT_H,
    });
  });

  it('clamps coordinates inside viewport bounds respecting topInset', () => {
    const bounds = { width: 1200, height: 800, topInset: 44, margin: 20 };
    expect(clampPosition(-50, 0, 400, 500, bounds)).toEqual({ x: 20, y: 64 });
    expect(clampPosition(2000, 2000, 400, 500, bounds)).toEqual({ x: 780, y: 280 });
  });

  it('moves elements via drag while keeping them onscreen', () => {
    const bounds = { width: 1000, height: 700, topInset: 40, margin: 12 };
    expect(moveFromDrag({ x: 200, y: 200 }, 50, -30, { width: 140, height: 40 }, bounds)).toEqual({
      x: 250,
      y: 170,
    });
    expect(moveFromDrag({ x: 200, y: 200 }, -500, -500, { width: 140, height: 40 }, bounds)).toEqual({
      x: 12,
      y: 52,
    });
  });

  it('resizes bottom-right anchored panel from left/top/top-left edges', () => {
    expect(resizeFromDrag({ width: 460, height: 620 }, -40, -30, 'top-left', vp)).toEqual({
      width: 500,
      height: 650,
    });
    expect(resizeFromDrag({ width: 460, height: 620 }, 500, 500, 'top-left', vp)).toEqual({
      width: PANEL_MIN_W,
      height: PANEL_MIN_H,
    });
  });

  it('resizes a freely positioned window keeping the opposite edge anchored', () => {
    const bounds = { width: 1440, height: 900, topInset: 40, margin: 20 };
    const start = { x: 500, y: 200, width: 460, height: 500 };

    const leftResized = resizeWindowFromDrag(start, -60, 0, 'left', bounds);
    expect(leftResized).toEqual({ x: 440, y: 200, width: 520, height: 500 });
    expect(leftResized.x + leftResized.width).toBe(start.x + start.width);

    const brResized = resizeWindowFromDrag(start, 80, 70, 'bottom-right', bounds);
    expect(brResized).toEqual({ x: 500, y: 200, width: 540, height: 570 });
  });

  it('round-trips serialized layouts and falls back cleanly on malformed JSON', () => {
    const raw = serializePanelLayout({
      open: true,
      maximized: false,
      width: 520,
      height: 640,
      x: 300,
      y: 120,
      launcherX: 900,
      launcherY: 700,
    });
    const loaded = loadPanelLayout(raw, vp, { topInset: 40, fullViewportHeight: 900 });
    expect(loaded).toEqual({
      open: true,
      maximized: false,
      width: 520,
      height: 640,
      x: 300,
      y: 120,
      launcherX: 900,
      launcherY: 700,
    });

    const fallback = loadPanelLayout('{bad-json', vp);
    expect(fallback).toEqual({
      open: false,
      maximized: false,
      width: PANEL_DEFAULT_W,
      height: PANEL_DEFAULT_H,
    });
  });
});
