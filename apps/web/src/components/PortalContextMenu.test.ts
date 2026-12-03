import { describe, expect, it } from 'vitest';
import { computeContextMenuPosition, computePointerMenuPosition } from './PortalContextMenu.js';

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
});
