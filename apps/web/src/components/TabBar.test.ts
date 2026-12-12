import { describe, expect, it } from 'vitest';
import { computeTabDragTargetIndex, TAB_DRAG_THRESHOLD_PX } from './TabBar.js';

describe('TabBar drag reorder helper', () => {
  const fourEvenTabs = [
    { left: 0, width: 100 }, // mid 50
    { left: 100, width: 100 }, // mid 150
    { left: 200, width: 100 }, // mid 250
    { left: 300, width: 100 }, // mid 350
  ];

  it('requires a positive movement threshold before entering drag mode', () => {
    expect(TAB_DRAG_THRESHOLD_PX).toBeGreaterThanOrEqual(4);
  });

  it('does not swap a tab when clicking/jittering on its right half or before crossing a neighbor midpoint', () => {
    // Regression: clicking the right half of tab 1 (clientX = 180 > 150) used to jump it to index 2.
    expect(computeTabDragTargetIndex(180, 1, 0, 3, fourEvenTabs)).toBe(1);
    expect(computeTabDragTargetIndex(199, 1, 0, 3, fourEvenTabs)).toBe(1);
    expect(computeTabDragTargetIndex(249, 1, 0, 3, fourEvenTabs)).toBe(1);
    expect(computeTabDragTargetIndex(51, 1, 0, 3, fourEvenTabs)).toBe(1);
  });

  it('moves right only after crossing a right neighbor midpoint and stays stable after swap', () => {
    expect(computeTabDragTargetIndex(251, 1, 0, 3, fourEvenTabs)).toBe(2);
    // Once moved to index 2, staying at clientX = 252 must NOT bounce back left.
    expect(computeTabDragTargetIndex(252, 2, 0, 3, fourEvenTabs)).toBe(2);
    // Dragging past tab 3 midpoint jumps straight to index 3.
    expect(computeTabDragTargetIndex(360, 1, 0, 3, fourEvenTabs)).toBe(3);
  });

  it('moves left only after crossing a left neighbor midpoint and respects pinned partition bounds', () => {
    expect(computeTabDragTargetIndex(149, 2, 0, 3, fourEvenTabs)).toBe(1);
    expect(computeTabDragTargetIndex(40, 2, 0, 3, fourEvenTabs)).toBe(0);
    // Unpinned tab at index 2 cannot cross into pinned tabs [0, 1] when minIndex = 2.
    expect(computeTabDragTargetIndex(40, 2, 2, 3, fourEvenTabs)).toBe(2);
    // Pinned tab at index 0 cannot cross into unpinned tabs [2, 3] when maxIndex = 1.
    expect(computeTabDragTargetIndex(360, 0, 0, 1, fourEvenTabs)).toBe(1);
  });

  it('remains hysteresis-free across variable-width tabs', () => {
    const wideThenNarrow = [
      { left: 0, width: 200 }, // wide tab [0, 200]
      { left: 200, width: 80 }, // narrow tab [200, 280], mid 240
    ];
    expect(computeTabDragTargetIndex(245, 0, 0, 1, wideThenNarrow)).toBe(1);
    // After swap: narrow is [0, 80] (mid 40), wide is [80, 280]. Cursor at 245 stays at index 1.
    const narrowThenWide = [
      { left: 0, width: 80 },
      { left: 80, width: 200 },
    ];
    expect(computeTabDragTargetIndex(245, 1, 0, 1, narrowThenWide)).toBe(1);
  });
});
