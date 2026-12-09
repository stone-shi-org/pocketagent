/**
 * Compute the scrollTop needed on `.terminal-host.fixed-grid` (an adopted tmux
 * pane that must not be resized) so the active cursor row stays visible above
 * the keybar/soft keyboard when the viewport shrinks.
 */
export function computeCursorScrollTop(params: {
  cursorY: number;
  rows: number;
  screenHeight: number;
  scrollTop: number;
  clientHeight: number;
  bottomPadding?: number;
}): number | null {
  const { cursorY, rows, screenHeight, scrollTop, clientHeight, bottomPadding = 8 } = params;
  if (rows <= 0 || screenHeight <= 0 || clientHeight <= 0) return null;
  const rowHeight = screenHeight / rows;
  const cursorTop = Math.max(0, cursorY * rowHeight);
  const cursorBottom = (cursorY + 1) * rowHeight + bottomPadding;
  if (cursorBottom > scrollTop + clientHeight) {
    return Math.max(0, Math.round(cursorBottom - clientHeight));
  }
  if (cursorTop < scrollTop) {
    return Math.max(0, Math.round(cursorTop));
  }
  return null;
}
