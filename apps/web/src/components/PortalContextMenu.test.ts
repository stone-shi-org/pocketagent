import { describe, expect, it } from 'vitest';
import {
  clampMenuToViewport,
  computeContextMenuPosition,
  computePointerMenuPosition,
  computeSubmenuPosition,
  shouldIgnorePortalScroll,
} from './PortalContextMenu.js';

describe('PortalContextMenu positioning', () => {
  it('anchors right-click menus at pointer coordinates when room allows', () => {
    const pos = computePointerMenuPosition(
      { x: 180, y: 240 },
      { width: 1280, height: 800 },
      180,
      196,
    );
    expect(pos).toEqual({ left: 180, top: 240, openUpward: false });
  });

  it('clamps right-click menus horizontally inside viewport margins', () => {
    const nearRight = computePointerMenuPosition(
      { x: 1250, y: 200 },
      { width: 1280, height: 800 },
      140,
      200,
    );
    expect(nearRight.left).toBe(1072);

    const nearLeft = computePointerMenuPosition(
      { x: 2, y: 200 },
      { width: 1280, height: 800 },
      140,
      200,
    );
    expect(nearLeft.left).toBe(8);
  });

  it('flips right-click menus upward near the bottom viewport edge', () => {
    const pos = computePointerMenuPosition(
      { x: 150, y: 740 },
      { width: 1280, height: 800 },
      180,
      196,
    );
    expect(pos).toEqual({ left: 150, bottom: 60, openUpward: true });
  });

  it('anchors trigger-button menus aligned to trigger right edge', () => {
    const pos = computeContextMenuPosition(
      { top: 120, bottom: 144, right: 260 },
      { width: 1280, height: 800 },
      180,
      188,
    );
    expect(pos).toEqual({ left: 72, top: 148, openUpward: false });
  });

  it('shifts tall downward menus upward so every item stays inside the viewport', () => {
    // Menu opens at top=110 with actual rendered height=740 inside an 820px viewport:
    // bottom would overflow (850 > 812), so clamp shifts top up to 820 - 740 - 8 = 72.
    const box = clampMenuToViewport(
      { left: 72, top: 110, openUpward: false },
      { width: 220, height: 740 },
      { width: 1440, height: 820 },
    );
    expect(box).toEqual({ left: 72, top: 72, maxHeight: 804 });
  });

  it('pins menus taller than the viewport to top margin with scrollable maxHeight', () => {
    const box = clampMenuToViewport(
      { left: 72, top: 110, openUpward: false },
      { width: 220, height: 920 },
      { width: 1440, height: 640 },
    );
    expect(box).toEqual({ left: 72, top: 8, maxHeight: 624 });
  });

  it('clamps upward-opening menus so they never overflow above the top viewport edge', () => {
    const box = clampMenuToViewport(
      { left: 100, bottom: 450, openUpward: true },
      { width: 200, height: 420 },
      { width: 1280, height: 800 },
    );
    expect(box).toEqual({ left: 100, top: 8, maxHeight: 784 });
  });

  it('positions flyout submenus to the right and flips left near the right viewport edge', () => {
    const rightSide = computeSubmenuPosition(
      { top: 200, left: 80, right: 290 },
      { width: 190, height: 150 },
      { width: 1440, height: 900 },
    );
    expect(rightSide).toEqual({ left: 288, top: 195, maxHeight: 884 });

    const flippedLeft = computeSubmenuPosition(
      { top: 760, left: 1200, right: 1410 },
      { width: 190, height: 180 },
      { width: 1440, height: 900 },
    );
    expect(flippedLeft).toEqual({ left: 1012, top: 712, maxHeight: 884 });
  });

  it('ignores capture-phase scroll events originating inside a portal context menu', () => {
    const insideMenu = {
      closest: (selector: string) =>
        selector === '[data-portal-context-menu="1"]' ? {} : null,
    } as unknown as EventTarget;
    const outsideSidebar = {
      closest: () => null,
    } as unknown as EventTarget;

    expect(shouldIgnorePortalScroll(insideMenu)).toBe(true);
    expect(shouldIgnorePortalScroll(outsideSidebar)).toBe(false);
    expect(shouldIgnorePortalScroll(null)).toBe(false);
  });
});
