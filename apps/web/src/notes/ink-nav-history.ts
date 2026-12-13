/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Back / Forward page navigation stack
 * for hyperlinked PDF planners ("back to the week" after following a day link).
 */

export const MAX_INK_NAV_HISTORY = 200;

export interface InkNavHistoryState {
  stack: readonly number[];
  /** Current pointer into `stack`, or `-1` when empty. */
  index: number;
}

export function createInkNavHistory(initialPage = 1): InkNavHistoryState {
  const page = Math.max(1, Math.trunc(initialPage));
  return { stack: [page], index: 0 };
}

export function canGoBackInkNav(state: InkNavHistoryState): boolean {
  return state.index > 0;
}

export function canGoForwardInkNav(state: InkNavHistoryState): boolean {
  return state.index >= 0 && state.index < state.stack.length - 1;
}

export function currentInkNavPage(state: InkNavHistoryState): number | null {
  if (state.index < 0 || state.index >= state.stack.length) return null;
  return state.stack[state.index] ?? null;
}

/**
 * Records navigation to `targetPage`, deduplicating consecutive identical pages,
 * discarding forward entries after `index`, and capping stack size.
 */
export function pushInkNavPage(
  state: InkNavHistoryState,
  targetPage: number,
  maxEntries = MAX_INK_NAV_HISTORY,
): InkNavHistoryState {
  const page = Math.max(1, Math.trunc(targetPage));
  if (currentInkNavPage(state) === page) return state;

  const prefix = state.index >= 0 ? state.stack.slice(0, state.index + 1) : [];
  prefix.push(page);
  if (prefix.length > maxEntries) {
    const excess = prefix.length - maxEntries;
    prefix.splice(0, excess);
  }
  return { stack: prefix, index: prefix.length - 1 };
}

export function goBackInkNav(
  state: InkNavHistoryState,
): { state: InkNavHistoryState; page: number } | null {
  if (!canGoBackInkNav(state)) return null;
  const nextIndex = state.index - 1;
  const page = state.stack[nextIndex]!;
  return { state: { stack: state.stack, index: nextIndex }, page };
}

export function goForwardInkNav(
  state: InkNavHistoryState,
): { state: InkNavHistoryState; page: number } | null {
  if (!canGoForwardInkNav(state)) return null;
  const nextIndex = state.index + 1;
  const page = state.stack[nextIndex]!;
  return { state: { stack: state.stack, index: nextIndex }, page };
}
