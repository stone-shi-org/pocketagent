import { describe, expect, it } from 'vitest';
import { computeVisualViewportBox } from './useVisualViewportBox.js';
import { computeCursorScrollTop } from '../terminal/viewport.js';

describe('computeVisualViewportBox', () => {
  it('returns null when nothing covers the layout viewport', () => {
    expect(computeVisualViewportBox({ height: 844, offsetTop: 0, scale: 1 }, 844)).toBeNull();
    expect(computeVisualViewportBox(null, 844)).toBeNull();
  });

  it('returns the shrunk visual viewport box as soon as the iOS keyboard opens (even at offsetTop 0)', () => {
    expect(computeVisualViewportBox({ height: 508.4, offsetTop: 0, scale: 1 }, 844)).toEqual({
      top: 0,
      height: 508,
    });
  });

  it('tracks non-zero offsetTop when iOS pans the visual viewport', () => {
    expect(computeVisualViewportBox({ height: 508, offsetTop: 120.6, scale: 1 }, 844)).toEqual({
      top: 121,
      height: 508,
    });
  });

  it('ignores pinch-zoomed viewports so zoom is not mistaken for a keyboard', () => {
    expect(computeVisualViewportBox({ height: 422, offsetTop: 80, scale: 2 }, 844)).toBeNull();
  });
});

describe('computeCursorScrollTop', () => {
  it('scrolls an adopted fixed-grid terminal down to reveal a bottom cursor row after keyboard shrink', () => {
    // 40-row adopted tmux pane (600px tall, 15px/row), cursor on row 38, host shrunk to 340px.
    const next = computeCursorScrollTop({
      cursorY: 38,
      rows: 40,
      screenHeight: 600,
      scrollTop: 0,
      clientHeight: 340,
    });
    // cursorBottom = 39 * 15 + 8 = 593; 593 - 340 = 253
    expect(next).toBe(253);
  });

  it('returns null when the cursor row is already visible', () => {
    expect(
      computeCursorScrollTop({
        cursorY: 5,
        rows: 40,
        screenHeight: 600,
        scrollTop: 0,
        clientHeight: 340,
      }),
    ).toBeNull();
  });

  it('scrolls up when the cursor row sits above the current scrollTop', () => {
    expect(
      computeCursorScrollTop({
        cursorY: 2,
        rows: 40,
        screenHeight: 600,
        scrollTop: 250,
        clientHeight: 340,
      }),
    ).toBe(30);
  });
});
