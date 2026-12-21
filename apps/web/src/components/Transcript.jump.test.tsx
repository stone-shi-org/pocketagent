import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEvents, emptyTranscript, groupIntoTurns } from '../agent/transcript.js';
import {
  findJumpTargetTurnIndex,
  JUMP_HIGHLIGHT_DURATION_MS,
  Transcript,
  turnMatchesEventId,
  type TranscriptJumpTarget,
} from './Transcript.js';

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    layoutEffects: [] as EffectEntry[],
    effects: [] as EffectEntry[],
    callbacks: [] as Array<{ deps: readonly unknown[] | undefined; fn: unknown }>,
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 },
  },
}));

function resetHooks(): void {
  for (const eff of hookState.layoutEffects) eff.cleanup?.();
  for (const eff of hookState.effects) eff.cleanup?.();
  hookState.states = [];
  hookState.refs = [];
  hookState.layoutEffects = [];
  hookState.effects = [];
  hookState.callbacks = [];
  hookState.memos = [];
  hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function flushList(list: EffectEntry[]): void {
  for (const eff of list) {
    if (eff.pending) {
      const fn = eff.pending;
      eff.pending = null;
      eff.cleanup?.();
      eff.cleanup = null;
      const ret = fn();
      if (typeof ret === 'function') eff.cleanup = ret;
    }
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const idx = hookState.cursor.state++;
      if (idx >= hookState.states.length) {
        hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookState.states[idx] as T;
        hookState.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
      };
      return [hookState.states[idx] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor.ref++;
      if (idx >= hookState.refs.length) hookState.refs.push({ current: initial });
      return hookState.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.callback++;
      const entry = hookState.callbacks[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        hookState.callbacks[idx] = { deps, fn };
      }
      return hookState.callbacks[idx]!.fn as T;
    },
    useMemo: <T,>(fn: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const entry = hookState.memos[idx];
      if (!entry || depsChanged(entry.deps, deps)) {
        hookState.memos[idx] = { deps, value: fn() };
      }
      return hookState.memos[idx]!.value as T;
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.layoutEffect++;
      const entry = hookState.layoutEffects[idx];
      if (!entry) {
        hookState.layoutEffects[idx] = { deps, pending: fn, cleanup: null };
      } else if (depsChanged(entry.deps, deps)) {
        entry.deps = deps;
        entry.pending = fn;
      }
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.effect++;
      const entry = hookState.effects[idx];
      if (!entry) {
        hookState.effects[idx] = { deps, pending: fn, cleanup: null };
      } else if (depsChanged(entry.deps, deps)) {
        entry.deps = deps;
        entry.pending = fn;
      }
    },
  };
});

describe('findJumpTargetTurnIndex & turnMatchesEventId (PA-323)', () => {
  const sampleItems = applyEvents(emptyTranscript(), [
    { kind: 'notice', level: 'info', text: 'Session initialized' },
    { kind: 'user_prompt', id: 'hist_0', text: 'First prompt about auth' },
    { kind: 'text', id: 'ans_0', text: 'Auth middleware explanation' },
    { kind: 'user_prompt', id: 'hist_1', text: 'Second prompt about sqlite' },
    {
      kind: 'tool_use',
      id: 'tool_1',
      name: 'read_file',
      summary: 'read_file db/index.ts',
      filePath: 'db/index.ts',
      input: { path: 'db/index.ts' },
    },
    { kind: 'text', id: 'ans_1', text: 'FTS5 schema details' },
  ]).items;

  const turns = groupIntoTurns(sampleItems).map((turn, idx) => ({
    key: `h_${turn.key}_${idx}`,
    turn,
  }));

  it('matches prompt, assistant text, and tool_use event IDs accurately', () => {
    expect(turnMatchesEventId(turns[1]!.turn, 'hist_0')).toBe(true);
    expect(turnMatchesEventId(turns[1]!.turn, 'ans_0')).toBe(true);
    expect(turnMatchesEventId(turns[2]!.turn, 'tool_1')).toBe(true);
    expect(turnMatchesEventId(turns[2]!.turn, 'hist_0')).toBe(false);
  });

  it('prefers eventId over turnIndex (safe even when a sliced history window shifts indices)', () => {
    // Even if turnIndex is 42 (from a full transcript before slicing), eventId finds the exact turn.
    expect(findJumpTargetTurnIndex(turns, { eventId: 'hist_1', turnIndex: 42 })).toBe(2);
    expect(findJumpTargetTurnIndex(turns, { eventId: 'tool_1', turnIndex: 0 })).toBe(2);
  });

  it('falls back to searchable turnIndex skipping notice-only leading turns', () => {
    expect(findJumpTargetTurnIndex(turns, { turnIndex: 0 })).toBe(1);
    expect(findJumpTargetTurnIndex(turns, { turnIndex: 1 })).toBe(2);
  });
});

describe('Transcript jump-to-turn scroll and highlight pulse (PA-323)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    resetHooks();
  });

  afterEach(() => {
    resetHooks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function collectTurnPanels(node: unknown): Array<{ props: Record<string, unknown> }> {
    const out: Array<{ props: Record<string, unknown> }> = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        for (const c of n) walk(c);
        return;
      }
      const el = n as { type?: unknown; props?: Record<string, unknown> };
      if (el.props && typeof el.props.turnKey === 'string') {
        out.push({ props: el.props });
      }
      if (el.props && 'children' in el.props) walk(el.props.children);
    };
    walk(node);
    return out;
  }

  it('scrolls smoothly to the matched turn, pulses highlight, and clears after timeout or user interaction', () => {
    const historyItems = applyEvents(emptyTranscript(), [
      { kind: 'user_prompt', id: 'u0', text: 'Turn zero prompt' },
      { kind: 'text', id: 'a0', text: 'Turn zero reply' },
      { kind: 'user_prompt', id: 'u1', text: 'Turn one prompt' },
      { kind: 'text', id: 'a1', text: 'Turn one reply' },
      { kind: 'user_prompt', id: 'u2', text: 'Turn two prompt' },
      { kind: 'text', id: 'a2', text: 'Turn two reply' },
    ]).items;

    const scrollTo = vi.fn();
    const fakeContainer = {
      scrollTop: 0,
      scrollHeight: 2400,
      clientHeight: 600,
      scrollTo,
      getBoundingClientRect: () => ({ top: 100, height: 600, width: 800 }),
    } as unknown as HTMLDivElement;

    const fakeHeaderTops: Record<string, number> = {
      h_u_u0: 120,
      h_u_u1: 720,
      h_u_u2: 1420,
    };

    const render = (jumpTarget: TranscriptJumpTarget | null) => {
      hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
      const tree = Transcript({
        state: emptyTranscript(),
        history: historyItems,
        jumpTarget,
      }) as { ref?: { current: unknown }; props: Record<string, unknown> };

      // Attach container ref (`scrollRef`) and each TurnPanel's header ref
      tree.ref!.current = fakeContainer;
      const panels = collectTurnPanels(tree);
      for (const panel of panels) {
        const key = panel.props.turnKey as string;
        const setHeaderRef = panel.props.setHeaderRef as ((el: HTMLElement | null) => void) | undefined;
        setHeaderRef?.({
          offsetTop: fakeHeaderTops[key] ?? 0,
          getBoundingClientRect: () => ({
            top: fakeHeaderTops[key] ?? 0,
            height: 44,
            width: 760,
          }),
        } as unknown as HTMLElement);
      }

      flushList(hookState.layoutEffects);
      flushList(hookState.effects);
      return { tree, panels };
    };

    // Mount with jumpTarget pointing to turn 1 (`eventId: 'u1'`)
    const jumpTarget: TranscriptJumpTarget = { eventId: 'u1', turnIndex: 1 };
    render(jumpTarget);

    // Tail auto-follow must NOT have snapped scrollTop to scrollHeight (2400)
    expect(fakeContainer.scrollTop).toBe(0);
    // Smooth scroll targeted turn 1: relativeTop = (720 - 100 + 0) = 620, minus 72px headroom = 548
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 548, behavior: 'smooth' });

    // Re-render reflects highlighted state on turn 1 only
    let afterJump = render(jumpTarget);
    expect(
      afterJump.panels.map((p) => [p.props.turnKey, p.props.jumpHighlighted]),
    ).toEqual([
      ['h_u_u0', false],
      ['h_u_u1', true],
      ['h_u_u2', false],
    ]);

    // Clearing via timer after JUMP_HIGHLIGHT_DURATION_MS
    vi.advanceTimersByTime(JUMP_HIGHLIGHT_DURATION_MS);
    afterJump = render(jumpTarget);
    expect(afterJump.panels.every((p) => p.props.jumpHighlighted === false)).toBe(true);

    // Re-jumping with a fresh nonce highlights again, then clears immediately on user pointerdown
    const jumpAgain: TranscriptJumpTarget = { eventId: 'u0', turnIndex: 0, nonce: 2 };
    render(jumpAgain);
    let highlighted = render(jumpAgain);
    expect(highlighted.panels[0]?.props.jumpHighlighted).toBe(true);
    expect(typeof highlighted.tree.props.onPointerDown).toBe('function');

    (highlighted.tree.props.onPointerDown as () => void)();
    highlighted = render(jumpAgain);
    expect(highlighted.panels[0]?.props.jumpHighlighted).toBe(false);
  });
});
