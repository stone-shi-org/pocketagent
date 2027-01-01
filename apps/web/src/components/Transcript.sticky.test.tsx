import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Deterministic React hook harness (apps/web has no jsdom dependency) that
// faithfully models React 18's commitMutationEffects (detach changed ref
// callbacks before layout) and commitLayoutEffects (attach refs & run layout
// effects in order), reproducing the exact race where unstable ref callbacks
// wiped sibling header heights to 0 and collapsed stacked sticky pills into 1.
interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

interface CallbackEntry {
  deps: readonly unknown[] | undefined;
  fn: unknown;
}

interface MemoEntry {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

const { hookState } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    layoutEffects: [] as EffectEntry[],
    effects: [] as EffectEntry[],
    callbacks: [] as CallbackEntry[],
    memos: [] as MemoEntry[],
    cursor: { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 },
    onSetState: null as ((idx: number, changed: boolean) => void) | null,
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
  hookState.onSetState = null;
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
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        const changed = !Object.is(prev, resolved);
        hookState.states[idx] = resolved;
        hookState.onSetState?.(idx, changed);
      };
      return [hookState.states[idx], setState] as const;
    },
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const prev = hookState.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.memos[idx] = { deps, value: factory() };
      }
      return hookState.memos[idx]!.value as T;
    },
    useContext: <T,>(ctx: ReactModule.Context<T>) => (ctx as unknown as { _currentValue: T })._currentValue,
    useRef: <T,>(initial: T) => {
      const idx = hookState.cursor.ref++;
      if (idx >= hookState.refs.length) {
        hookState.refs.push({ current: initial });
      }
      return hookState.refs[idx] as { current: T };
    },
    useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.callback++;
      const prev = hookState.callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        hookState.callbacks[idx] = { deps, fn };
      }
      return hookState.callbacks[idx]!.fn as T;
    },
    useLayoutEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.layoutEffect++;
      const prev = hookState.layoutEffects[idx];
      if (!prev) {
        hookState.layoutEffects.push({ deps, pending: fn, cleanup: null });
      } else if (depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.pending = fn;
      }
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = hookState.cursor.effect++;
      const prev = hookState.effects[idx];
      if (!prev) {
        hookState.effects.push({ deps, pending: fn, cleanup: null });
      } else if (depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        prev.pending = fn;
      }
    },
  };
});

import { Transcript, computeActiveStickyTops, useStackedOffsets } from './Transcript.js';
import { emptyTranscript } from '../agent/transcript.js';

function fakeElement(width: number, height: number): HTMLElement {
  return {
    getBoundingClientRect: () => ({
      width,
      height,
      top: 0,
      bottom: height,
      left: 0,
      right: width,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  } as unknown as HTMLElement;
}

describe('useStackedOffsets sticky pill stacking', () => {
  const originalWindow = globalThis.window;
  const originalResizeObserver = globalThis.ResizeObserver;
  let resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean }> = [];

  beforeEach(() => {
    resetHooks();
    resizeObservers = [];
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      private entry: { cb: ResizeObserverCallback; targets: Element[]; disconnected: boolean };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, targets: [], disconnected: false };
        resizeObservers.push(this.entry);
      }
      observe(target: Element): void {
        this.entry.targets.push(target);
      }
      unobserve(): void {}
      disconnect(): void {
        this.entry.disconnected = true;
      }
    };
  });

  afterEach(() => {
    resetHooks();
    (globalThis as unknown as { window: typeof originalWindow }).window = originalWindow;
    (globalThis as unknown as { ResizeObserver: typeof originalResizeObserver }).ResizeObserver =
      originalResizeObserver;
  });

  function renderHook(keys: readonly string[], containerRef?: { current: HTMLElement | null }) {
    hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
    return useStackedOffsets(keys, containerRef);
  }

  it('keeps per-turn ref callbacks stable across renders so a mid-commit child recompute never zeroes sibling heights', () => {
    const keys = ['u1', 'u2', 'u3', 'u4'];
    const els = new Map<string, HTMLElement>([
      ['u1', fakeElement(360, 40)],
      ['u2', fakeElement(360, 42)],
      ['u3', fakeElement(360, 38)],
      ['u4', fakeElement(360, 40)],
    ]);
    const containerRef = { current: fakeElement(390, 800) };

    // Initial mount: attach all header refs and run layout effects.
    const r1 = renderHook(keys, containerRef);
    const prevCallbacks = new Map<string, (el: HTMLElement | null) => void>();
    for (const key of keys) {
      const cb = r1.getHeaderRef(key);
      prevCallbacks.set(key, cb);
      cb(els.get(key)!);
    }
    flushList(hookState.layoutEffects);
    flushList(hookState.effects);

    const r2 = renderHook(keys, containerRef);
    expect(r2.heights).toEqual([40, 42, 38, 40]);

    // Simulate React 18 commit when Transcript re-renders alongside TurnPanel 0's
    // `isOverflowing` flipping `canExpand` (same keys):
    // 1. Mutation phase detaches any ref callback whose function identity changed.
    const nextCallbacks = new Map<string, (el: HTMLElement | null) => void>();
    for (const key of keys) {
      const nextCb = r2.getHeaderRef(key);
      const prevCb = prevCallbacks.get(key)!;
      expect(nextCb).toBe(prevCb);
      nextCallbacks.set(key, nextCb);
      if (nextCb !== prevCb) prevCb(null);
    }
    // 2. Layout phase visits child 0 first: attaches child 0 (if changed) and runs
    //    child 0's `onHeightChange` -> `recompute()` BEFORE visiting children 1..3.
    if (nextCallbacks.get('u1') !== prevCallbacks.get('u1')) {
      nextCallbacks.get('u1')!(els.get('u1')!);
    }
    r2.recompute();
    // 3. Layout phase visits remaining children and parent (keySignature unchanged,
    //    so parent's layout effect does NOT run).
    for (const key of ['u2', 'u3', 'u4']) {
      if (nextCallbacks.get(key) !== prevCallbacks.get(key)) {
        nextCallbacks.get(key)!(els.get(key)!);
      }
    }
    flushList(hookState.layoutEffects);

    // Every turn must retain its real height so the 3 sticky pills stack cleanly.
    const r3 = renderHook(keys, containerRef);
    expect(r3.heights).toEqual([40, 42, 38, 40]);

    const tops = computeActiveStickyTops([0, 1, 2, 3], new Set([1, 2, 3]), r3.heights);
    expect(tops.get(1)).toBe(0);
    expect(tops.get(2)).toBe(50); // 42 + 8
    expect(tops.get(3)).toBe(96); // 50 + 38 + 8
  });

  it('preserves live turn refs when history turns prepend in front of them', () => {
    const containerRef = { current: fakeElement(390, 800) };
    const liveEl = fakeElement(360, 40);

    const r1 = renderHook(['u_live'], containerRef);
    const liveCb1 = r1.getHeaderRef('u_live');
    liveCb1(liveEl);
    flushList(hookState.layoutEffects);

    // History arrives with two older turns before `u_live`.
    const keys2 = ['h_u1', 'h_u2', 'u_live'];
    const r2 = renderHook(keys2, containerRef);
    expect(r2.getHeaderRef('u_live')).toBe(liveCb1);
    r2.getHeaderRef('h_u1')(fakeElement(360, 36));
    r2.getHeaderRef('h_u2')(fakeElement(360, 44));
    flushList(hookState.layoutEffects);

    const r3 = renderHook(keys2, containerRef);
    expect(r3.heights).toEqual([36, 44, 40]);
  });

  it('re-measures via ResizeObserver when a hidden container becomes visible without wiping heights while hidden', () => {
    let visible = false;
    const containerRef = {
      current: {
        getBoundingClientRect: () => ({
          width: visible ? 390 : 0,
          height: visible ? 800 : 0,
        }),
      } as unknown as HTMLElement,
    };
    const makeHeader = (h: number) =>
      ({
        getBoundingClientRect: () => ({
          width: visible ? 360 : 0,
          height: visible ? h : 0,
        }),
      }) as unknown as HTMLElement;

    const keys = ['u1', 'u2', 'u3'];
    const r1 = renderHook(keys, containerRef);
    r1.getHeaderRef('u1')(makeHeader(40));
    r1.getHeaderRef('u2')(makeHeader(40));
    r1.getHeaderRef('u3')(makeHeader(40));
    flushList(hookState.layoutEffects);
    flushList(hookState.effects);

    // Mounted while hidden (`display: none`): ResizeObserver is attached.
    expect(resizeObservers).toHaveLength(1);
    const rHidden = renderHook(keys, containerRef);
    expect(rHidden.heights).toEqual([]);

    // Tab becomes visible -> ResizeObserver fires -> real heights measured.
    visible = true;
    resizeObservers[0]!.cb([], {} as ResizeObserver);
    const rVisible = renderHook(keys, containerRef);
    expect(rVisible.heights).toEqual([40, 40, 40]);

    // Switching away to another tab (`display: none`) must not wipe heights back to 0.
    visible = false;
    resizeObservers[0]!.cb([], {} as ResizeObserver);
    const rHiddenAgain = renderHook(keys, containerRef);
    expect(rHiddenAgain.heights).toEqual([40, 40, 40]);
  });

  it('converges without hitting React 18 nested layout-effect update limit when history is omitted', () => {
    const state = {
      ...emptyTranscript(),
      items: [
        { type: 'text' as const, key: 'u1', role: 'user' as const, text: 'First prompt', streaming: false },
        { type: 'text' as const, key: 'a1', role: 'assistant' as const, text: 'First answer', streaming: false },
      ],
    };

    const containerEl = {
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 400,
      getBoundingClientRect: () => ({
        width: 400,
        height: 400,
        top: 0,
        bottom: 400,
        left: 0,
        right: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLDivElement;

    // Model React 18's `dispatchSetState` eager-bailout rule: after any
    // synchronous commit (`alternateLanesDirty = true`), a subsequent `setState`
    // call during `useLayoutEffect` skips the eager bailout even when the
    // updater returns `prev`, scheduling another nested commit until React
    // throws error #185 at NESTED_UPDATE_LIMIT = 50.
    let alternateLanesDirty = false;
    let scheduled = false;
    let setStateCalls = 0;

    hookState.onSetState = (_idx, changed) => {
      setStateCalls++;
      if (changed || alternateLanesDirty) {
        scheduled = true;
      }
    };

    let commits = 0;
    const renderTranscript = (): void => {
      hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
      const tree = Transcript({ state });
      // Attach container ref on mount (the root `<div className="transcript" ref={scrollRef}>`).
      const rootRef = (tree as unknown as { ref?: { current: HTMLDivElement | null } }).ref;
      if (rootRef && rootRef.current === null) {
        rootRef.current = containerEl;
      }
    };

    renderTranscript();
    do {
      commits++;
      if (commits > 50) {
        throw new Error('Minified React error #185: Maximum update depth exceeded');
      }
      scheduled = false;
      flushList(hookState.layoutEffects);
      if (scheduled) {
        alternateLanesDirty = true;
        renderTranscript();
      }
    } while (scheduled);

    expect(commits).toBeLessThanOrEqual(2);
    expect(setStateCalls).toBeLessThanOrEqual(2);
  });

  it('freezes sticky after MAX_STICKY_LAYOUT_PASSES so oscillating geometry never triggers React #185', () => {
    const state = {
      ...emptyTranscript(),
      items: [
        { type: 'text' as const, key: 'u0', role: 'user' as const, text: 'Prompt 0', streaming: false },
        { type: 'text' as const, key: 'a0', role: 'assistant' as const, text: 'Answer 0', streaming: false },
        { type: 'text' as const, key: 'u1', role: 'user' as const, text: 'Prompt 1', streaming: false },
        { type: 'text' as const, key: 'a1', role: 'assistant' as const, text: 'Answer 1', streaming: false },
        { type: 'text' as const, key: 'u2', role: 'user' as const, text: 'Prompt 2', streaming: false },
        { type: 'text' as const, key: 'a2', role: 'assistant' as const, text: 'Answer 2', streaming: false },
        { type: 'text' as const, key: 'u3', role: 'user' as const, text: 'Prompt 3', streaming: false },
        { type: 'text' as const, key: 'a3', role: 'assistant' as const, text: 'Answer 3', streaming: false },
      ],
    };

    const containerEl = {
      scrollTop: 500,
      scrollHeight: 2000,
      clientHeight: 600,
      getBoundingClientRect: () => ({
        width: 400,
        height: 600,
        top: 0,
        bottom: 600,
        left: 0,
        right: 400,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLDivElement;

    const stickyByKey = new Map<string, boolean>();
    const makeHeader = (key: string, fixedTop: number | null) =>
      ({
        getBoundingClientRect: () => {
          const isSticky = stickyByKey.get(key) ?? false;
          // For turn `u3`, simulate a boundary geometry that flips past the
          // sticky threshold whenever `sticky` toggles (which would otherwise
          // ping-pong `stickySignature` indefinitely across layout passes).
          const top = fixedTop !== null ? fixedTop : isSticky ? 200 : 100;
          return {
            width: 360,
            height: 40,
            top,
            bottom: top + 40,
            left: 0,
            right: 360,
            x: 0,
            y: top,
            toJSON: () => ({}),
          };
        },
      }) as unknown as HTMLElement;

    const headers = new Map<string, HTMLElement>([
      ['u0', makeHeader('u0', -300)],
      ['u1', makeHeader('u1', 10)],
      ['u2', makeHeader('u2', 58)],
      ['u3', makeHeader('u3', null)],
    ]);

    const collectTurnPanels = (node: unknown): Array<{ key: string; sticky: boolean; setHeaderRef?: (el: HTMLElement | null) => void }> => {
      if (!node || typeof node !== 'object') return [];
      if (Array.isArray(node)) return node.flatMap(collectTurnPanels);
      const el = node as { key?: unknown; props?: { sticky?: unknown; setHeaderRef?: unknown; children?: unknown } };
      const out: Array<{ key: string; sticky: boolean; setHeaderRef?: (el: HTMLElement | null) => void }> = [];
      if (typeof el.key === 'string' && el.props && typeof el.props.sticky === 'boolean') {
        out.push({
          key: el.key,
          sticky: el.props.sticky,
          ...(typeof el.props.setHeaderRef === 'function'
            ? { setHeaderRef: el.props.setHeaderRef as (el: HTMLElement | null) => void }
            : {}),
        });
      }
      if (el.props?.children !== undefined) {
        out.push(...collectTurnPanels(el.props.children));
      }
      return out;
    };

    let alternateLanesDirty = false;
    let scheduled = false;
    let setStateCalls = 0;

    hookState.onSetState = (_idx, changed) => {
      setStateCalls++;
      if (changed || alternateLanesDirty) {
        scheduled = true;
      }
    };

    let commits = 0;
    const renderTranscript = (): void => {
      hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
      const tree = Transcript({ state });
      const rootRef = (tree as unknown as { ref?: { current: HTMLDivElement | null } }).ref;
      if (rootRef && rootRef.current === null) {
        rootRef.current = containerEl;
      }
      for (const panel of collectTurnPanels(tree)) {
        stickyByKey.set(panel.key, panel.sticky);
        panel.setHeaderRef?.(headers.get(panel.key) ?? null);
      }
    };

    renderTranscript();
    do {
      commits++;
      if (commits > 50) {
        throw new Error('Minified React error #185: Maximum update depth exceeded');
      }
      scheduled = false;
      flushList(hookState.layoutEffects);
      if (scheduled) {
        alternateLanesDirty = true;
        renderTranscript();
      }
    } while (scheduled);

    expect(commits).toBeLessThanOrEqual(6);
    expect(setStateCalls).toBeLessThanOrEqual(6);
  });

  it('unpins prompt bars when a phone rotates into landscape and restores portrait pinning on rotate back', () => {
    const state = {
      ...emptyTranscript(),
      items: [
        { type: 'text' as const, key: 'u0', role: 'user' as const, text: 'Prompt 0', streaming: false },
        { type: 'text' as const, key: 'a0', role: 'assistant' as const, text: 'Answer 0', streaming: false },
        { type: 'text' as const, key: 'u1', role: 'user' as const, text: 'Prompt 1', streaming: false },
        { type: 'text' as const, key: 'a1', role: 'assistant' as const, text: 'Answer 1', streaming: false },
        { type: 'text' as const, key: 'u2', role: 'user' as const, text: 'Prompt 2', streaming: false },
        { type: 'text' as const, key: 'a2', role: 'assistant' as const, text: 'Answer 2', streaming: false },
        { type: 'text' as const, key: 'u3', role: 'user' as const, text: 'Prompt 3', streaming: false },
        { type: 'text' as const, key: 'a3', role: 'assistant' as const, text: 'Answer 3', streaming: false },
      ],
    };

    const windowListeners = new Map<string, Set<() => void>>();
    const mockWin: Record<string, unknown> = {
      innerWidth: 393,
      innerHeight: 720,
      matchMedia: () => ({
        matches: false, // Phone UI (DESKTOP_QUERY does not match)
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
      addEventListener: (type: string, fn: () => void) => {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: () => void) => {
        windowListeners.get(type)?.delete(fn);
      },
    };
    (globalThis as unknown as { window: Record<string, unknown> }).window = mockWin;

    let containerHeight = 530;
    let containerWidth = 393;
    const containerEl = {
      scrollTop: 1500,
      scrollHeight: 3000,
      clientHeight: 530,
      getBoundingClientRect: () => ({
        width: containerWidth,
        height: containerHeight,
        top: 0,
        bottom: containerHeight,
        left: 0,
        right: containerWidth,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLDivElement;

    const makeHeader = (top: number) =>
      ({
        getBoundingClientRect: () => ({
          width: containerWidth - 24,
          height: 40,
          top,
          bottom: top + 40,
          left: 12,
          right: containerWidth - 12,
          x: 12,
          y: top,
          toJSON: () => ({}),
        }),
      }) as unknown as HTMLElement;

    const headers = new Map<string, HTMLElement>([
      ['u0', makeHeader(-1200)],
      ['u1', makeHeader(-800)],
      ['u2', makeHeader(10)],
      ['u3', makeHeader(58)],
    ]);

    const collectPanels = (
      node: unknown,
    ): Array<{
      key: string;
      sticky: boolean;
      docked: boolean;
      setHeaderRef?: (el: HTMLElement | null) => void;
    }> => {
      if (!node || typeof node !== 'object') return [];
      if (Array.isArray(node)) return node.flatMap(collectPanels);
      const el = node as {
        key?: unknown;
        props?: {
          sticky?: unknown;
          docked?: unknown;
          setHeaderRef?: unknown;
          children?: unknown;
        };
      };
      const out: Array<{
        key: string;
        sticky: boolean;
        docked: boolean;
        setHeaderRef?: (el: HTMLElement | null) => void;
      }> = [];
      if (typeof el.key === 'string' && el.props && typeof el.props.sticky === 'boolean') {
        out.push({
          key: el.key,
          sticky: el.props.sticky,
          docked: Boolean(el.props.docked),
          ...(typeof el.props.setHeaderRef === 'function'
            ? { setHeaderRef: el.props.setHeaderRef as (el: HTMLElement | null) => void }
            : {}),
        });
      }
      if (el.props?.children !== undefined) {
        out.push(...collectPanels(el.props.children));
      }
      return out;
    };

    const findGlassPanel = (node: unknown): { className: string; panelHeight: string } | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findGlassPanel(item);
          if (found) return found;
        }
        return null;
      }
      const el = node as {
        props?: { className?: string; style?: Record<string, string>; children?: unknown };
      };
      if (typeof el.props?.className === 'string' && el.props.className.includes('transcript-glass-panel')) {
        return {
          className: el.props.className,
          panelHeight: el.props.style?.['--prompt-dock-height'] ?? '',
        };
      }
      return el.props?.children !== undefined ? findGlassPanel(el.props.children) : null;
    };

    const renderCycle = () => {
      let tree: unknown;
      for (let pass = 0; pass < 4; pass++) {
        hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
        tree = Transcript({ state });
        const rootRef = (tree as unknown as { ref?: { current: HTMLDivElement | null } }).ref;
        if (rootRef && rootRef.current === null) {
          rootRef.current = containerEl;
        }
        for (const panel of collectPanels(tree)) {
          panel.setHeaderRef?.(headers.get(panel.key) ?? null);
        }
        flushList(hookState.layoutEffects);
        flushList(hookState.effects);
      }
      return tree;
    };

    // Portrait iPhone (393x720, container 530px): pins and docks up to 2 prompt bars.
    const portraitTree = renderCycle();
    const portraitPanels = collectPanels(portraitTree);
    expect(portraitPanels.filter((p) => p.sticky).map((p) => p.key)).toEqual(['u2', 'u3']);
    expect(portraitPanels.filter((p) => p.docked).map((p) => p.key)).toEqual(['u2', 'u3']);
    expect(findGlassPanel(portraitTree)?.className).toContain('visible');

    // Rotate to landscape iPhone (852x393, container 200px): disables pinning completely.
    mockWin.innerWidth = 852;
    mockWin.innerHeight = 393;
    containerWidth = 852;
    containerHeight = 200;
    for (const fn of windowListeners.get('orientationchange') ?? []) fn();
    const landscapeTree = renderCycle();
    const landscapePanels = collectPanels(landscapeTree);
    expect(landscapePanels.filter((p) => p.sticky)).toEqual([]);
    expect(landscapePanels.filter((p) => p.docked)).toEqual([]);
    expect(findGlassPanel(landscapeTree)).toEqual({
      className: 'transcript-glass-panel',
      panelHeight: '0px',
    });

    // Rotate back to portrait: restores portrait sticky pinning (up to 2).
    mockWin.innerWidth = 393;
    mockWin.innerHeight = 720;
    containerWidth = 393;
    containerHeight = 530;
    for (const fn of windowListeners.get('resize') ?? []) fn();
    const restoredTree = renderCycle();
    const restoredPanels = collectPanels(restoredTree);
    expect(restoredPanels.filter((p) => p.sticky).map((p) => p.key)).toEqual(['u2', 'u3']);
    expect(restoredPanels.filter((p) => p.docked).map((p) => p.key)).toEqual(['u2', 'u3']);
  });

  it('jumps to the top of a prompt reply when clicking its docked bar while ignoring nested buttons and header text selection', () => {
    const state = {
      ...emptyTranscript(),
      items: [
        { type: 'text' as const, key: 'u0', role: 'user' as const, text: 'Prompt 0', streaming: false },
        { type: 'text' as const, key: 'a0', role: 'assistant' as const, text: 'Answer 0', streaming: false },
        { type: 'text' as const, key: 'u1', role: 'user' as const, text: 'Prompt 1', streaming: false },
        { type: 'text' as const, key: 'a1', role: 'assistant' as const, text: 'Answer 1', streaming: false },
        { type: 'text' as const, key: 'u2', role: 'user' as const, text: 'Prompt 2', streaming: false },
        { type: 'text' as const, key: 'a2', role: 'assistant' as const, text: 'Answer 2', streaming: false },
        { type: 'text' as const, key: 'u3', role: 'user' as const, text: 'Prompt 3', streaming: false },
        { type: 'text' as const, key: 'a3', role: 'assistant' as const, text: 'Answer 3', streaming: false },
        { type: 'text' as const, key: 'u4', role: 'user' as const, text: 'Prompt 4', streaming: false },
        { type: 'text' as const, key: 'a4', role: 'assistant' as const, text: 'Answer 4', streaming: false },
      ],
    };

    let activeSelection: { toString: () => string; anchorNode: unknown } | null = null;
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      innerWidth: 1440,
      innerHeight: 900,
      matchMedia: (q: string) => ({
        matches: !q.includes('prefers-reduced-motion'),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
      getSelection: () => activeSelection,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const scrollTo = vi.fn();
    const containerEl = {
      scrollTop: 2500,
      scrollHeight: 4000,
      clientHeight: 700,
      scrollTo,
      getBoundingClientRect: () => ({
        width: 900,
        height: 700,
        top: 0,
        bottom: 700,
        left: 0,
        right: 900,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLDivElement;

    const makeStaticBox = (top: number, height: number) =>
      ({
        getBoundingClientRect: () => ({
          width: 860,
          height,
          top,
          bottom: top + height,
          left: 20,
          right: 880,
          x: 20,
          y: top,
          toJSON: () => ({}),
        }),
      }) as unknown as HTMLElement;

    const makeFlowBox = (flowTop: number, height: number) =>
      ({
        getBoundingClientRect: () => {
          const top = flowTop - containerEl.scrollTop;
          return {
            width: 860,
            height,
            top,
            bottom: top + height,
            left: 20,
            right: 880,
            x: 20,
            y: top,
            toJSON: () => ({}),
          };
        },
      }) as unknown as HTMLElement;

    // Turns 2, 3, 4 are currently docked at top; Turn 2's `.turn-body` is at
    // flow offset 1400 in the scroll content regardless of current `scrollTop`.
    const headers = new Map<string, HTMLElement>([
      ['u0', makeStaticBox(-2490, 40)],
      ['u1', makeStaticBox(-1800, 40)],
      ['u2', makeStaticBox(10, 40)],
      ['u3', makeStaticBox(58, 40)],
      ['u4', makeStaticBox(106, 40)],
    ]);
    const bodies = new Map<string, HTMLElement>([
      ['u0', makeFlowBox(62, 600)],
      ['u1', makeFlowBox(752, 600)],
      ['u2', makeFlowBox(1400, 700)],
      ['u3', makeFlowBox(2150, 700)],
      ['u4', makeFlowBox(2900, 1100)],
    ]);

    type PanelElement = {
      type: (props: Record<string, unknown>) => unknown;
      key: string;
      props: {
        turnIdx: number;
        sticky: boolean;
        docked: boolean;
        setHeaderRef?: (el: HTMLElement | null) => void;
        setBodyRef?: (el: HTMLElement | null) => void;
        onJumpToReply?: (turnIdx: number) => void;
      };
    };

    const collectPanels = (node: unknown): PanelElement[] => {
      if (!node || typeof node !== 'object') return [];
      if (Array.isArray(node)) return node.flatMap(collectPanels);
      const el = node as {
        type?: unknown;
        key?: unknown;
        props?: PanelElement['props'] & { children?: unknown };
      };
      const out: PanelElement[] = [];
      const componentFn =
        typeof el.type === 'function'
          ? el.type
          : el.type && typeof el.type === 'object' && typeof (el.type as { type?: unknown }).type === 'function'
            ? (el.type as { type: (props: Record<string, unknown>) => unknown }).type
            : null;
      if (
        componentFn &&
        typeof el.key === 'string' &&
        el.props &&
        typeof el.props.sticky === 'boolean'
      ) {
        out.push({
          type: componentFn as (props: Record<string, unknown>) => unknown,
          key: el.key,
          props: el.props,
        });
      }
      if (el.props?.children !== undefined) {
        out.push(...collectPanels(el.props.children));
      }
      return out;
    };

    let panels: PanelElement[] = [];
    for (let pass = 0; pass < 4; pass++) {
      hookState.cursor = { state: 0, ref: 0, layoutEffect: 0, effect: 0, callback: 0, memo: 0 };
      const tree = Transcript({ state });
      const rootRef = (tree as unknown as { ref?: { current: HTMLDivElement | null } }).ref;
      if (rootRef && rootRef.current === null) {
        rootRef.current = containerEl;
      }
      panels = collectPanels(tree);
      for (const panel of panels) {
        panel.props.setHeaderRef?.(headers.get(panel.key) ?? null);
        panel.props.setBodyRef?.(bodies.get(panel.key) ?? null);
      }
      flushList(hookState.layoutEffects);
      flushList(hookState.effects);
    }

    const panel0 = panels.find((p) => p.key === 'u0')!;
    const panel2 = panels.find((p) => p.key === 'u2')!;
    expect(panel0.props.docked).toBe(false);
    expect(panel2.props.docked).toBe(true);

    // Direct jump callback from Turn 2 computes destination stack [u0, u1, u2] = 10 + 40 + 8 + 40 + 8 + 40 + 10 = 156,
    // placing Turn 2's body (scroll offset 1400) directly beneath the docked stack at scrollTop = 1244.
    panel2.props.onJumpToReply!(panel2.props.turnIdx);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1244, behavior: 'smooth' });

    // Render TurnPanel for u0 (undocked) and u2 (docked) to test click & keyboard gating.
    const findTag = (node: unknown, tag: string): { props: Record<string, unknown> } | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findTag(item, tag);
          if (found) return found;
        }
        return null;
      }
      const el = node as { type?: unknown; props?: Record<string, unknown> };
      if (el.type === tag) return { props: el.props ?? {} };
      return el.props?.children !== undefined ? findTag(el.props.children, tag) : null;
    };

    const renderPanelHeader = (panel: PanelElement) => {
      resetHooks();
      const rendered = panel.type(panel.props);
      return findTag(rendered, 'header')!;
    };

    // Undocked Turn 0 header is not click-to-jump interactive.
    const undockedHeader = renderPanelHeader(panel0);
    expect(undockedHeader.props.onClick).toBeUndefined();
    expect(undockedHeader.props.title).toBeUndefined();

    // Docked Turn 2 header is click-to-jump interactive.
    const dockedHeader = renderPanelHeader(panel2);
    expect(dockedHeader.props.title).toBe('Jump to top of reply');
    const onHeaderClick = dockedHeader.props.onClick as (e: unknown) => void;
    expect(typeof onHeaderClick).toBe('function');

    const headerNode = { contains: (n: unknown) => n === promptTextNode };
    const promptTextNode = { closest: () => null };
    const buttonNode = { closest: (sel: string) => (sel.includes('button') ? buttonNode : null) };
    const outsideNode = {};

    // Clicking a nested button (Copy / Expand) does not jump.
    scrollTo.mockClear();
    onHeaderClick({ target: buttonNode, currentTarget: headerNode });
    expect(scrollTo).not.toHaveBeenCalled();

    // Selecting text inside the prompt header does not jump.
    activeSelection = { toString: () => 'Prompt 2', anchorNode: promptTextNode };
    onHeaderClick({ target: promptTextNode, currentTarget: headerNode });
    expect(scrollTo).not.toHaveBeenCalled();

    // Text selected elsewhere in the reply does NOT block clicking the docked header.
    activeSelection = { toString: () => 'Answer text', anchorNode: outsideNode };
    onHeaderClick({ target: promptTextNode, currentTarget: headerNode });
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1244, behavior: 'smooth' });

    // Keyboard activation (Enter / Space) on `.prompt-text` also jumps.
    scrollTo.mockClear();
    const promptTextEl = findTag(dockedHeader.props.children, 'div')!;
    expect(promptTextEl.props.role).toBe('button');
    expect(promptTextEl.props.tabIndex).toBe(0);
    const preventDefault = vi.fn();
    (promptTextEl.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 1244, behavior: 'smooth' });
  });
});
