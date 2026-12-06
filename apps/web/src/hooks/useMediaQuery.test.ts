import { describe, expect, it } from 'vitest';
import {
  DESKTOP_QUERY,
  SIDEBAR_DOCK_QUERY,
  WIDE_PANE_QUERY,
} from './useMediaQuery.js';

describe('responsive breakpoints', () => {
  it('supports narrow side-by-side fine-pointer desktop windows while preserving coarse-pointer mobile rules', () => {
    expect(DESKTOP_QUERY).toContain('(min-width: 500px) and (pointer: fine)');
    expect(DESKTOP_QUERY).toContain(
      '(min-width: 700px) and (min-height: 700px) and (pointer: coarse)',
    );
  });

  it('separates sidebar docking and wide-pane chrome breakpoints from desktop eligibility', () => {
    expect(SIDEBAR_DOCK_QUERY).toBe('(min-width: 900px)');
    expect(WIDE_PANE_QUERY).toBe('(min-width: 820px)');
  });
});
