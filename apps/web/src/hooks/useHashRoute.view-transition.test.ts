import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Minimal deterministic React hook harness (apps/web has no jsdom dependency)
// exercising `useHashRoute`'s real `useState` / `useRef` / `useCallback` /
// `useEffect` and `react-dom`'s `flushSync` with deferred `startViewTransition`
// callbacks and intervening `hashchange` events.
interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, flushSyncSpy } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    callbacks: [] as Array<{ fn: unknown; deps: readonly unknown[] | undefined }>,
    effects: [] as EffectEntry[],
    cursor: { state: 0, ref: 0, callback: 0, effect: 0 },
    setStateCalls: 0,
  },
  flushSyncSpy: vi.fn((fn: () => void) => fn()),
}));

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.states = [];
  hookState.refs = [];
  hookState.callbacks = [];
  hookState.effects = [];
  hookState.cursor = { state: 0, ref: 0, callback: 0, effect: 0 };
  hookState.setStateCalls = 0;
}

function flushEffects(): void {
  for (const eff of hookState.effects) {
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

vi.mock('react', () => ({
  useState: <T,>(initial: T | (() => T)) => {
    const idx = hookState.cursor.state++;
    if (idx >= hookState.states.length) {
      hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
    }
    const setState = (next: T | ((prev: T) => T)) => {
      hookState.setStateCalls += 1;
      hookState.states[idx] =
        typeof next === 'function'
          ? (next as (prev: T) => T)(hookState.states[idx] as T)
          : next;
    };
    return [hookState.states[idx], setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = hookState.cursor.ref++;
    if (idx >= hookState.refs.length) {
      hookState.refs.push({ current: initial });
    }
    return hookState.refs[idx] as { current: T };
  },
  useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
    const idx = hookState.cursor.callback++;
    const existing = hookState.callbacks[idx];
    if (!existing || depsChanged(existing.deps, deps)) {
      hookState.callbacks[idx] = { fn, deps };
    }
    return hookState.callbacks[idx]!.fn as T;
  },
  useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
    const idx = hookState.cursor.effect++;
    const existing = hookState.effects[idx];
    if (!existing) {
      hookState.effects.push({ deps, pending: fn, cleanup: null });
    } else if (depsChanged(existing.deps, deps)) {
      existing.deps = deps;
      existing.pending = fn;
    }
  },
}));

vi.mock('react-dom', () => ({
  flushSync: (fn: () => void) => flushSyncSpy(fn),
}));

import { cancelActiveIosViewTransition } from '../agent/ios-navigation.js';
import { useHashRoute } from './useHashRoute.js';

interface DeferredTransition {
  callback: () => void;
  resolveFinished: () => void;
  rejectFinished: (reason?: unknown) => void;
  skipTransition: ReturnType<typeof vi.fn>;
}

function createTestEnv(opts: {
  initialHash?: string;
  iosNative?: boolean;
  nativeClass?: 'ios-native' | 'android-native' | null;
  hasStartViewTransition?: boolean;
  reducedMotion?: boolean;
  desktop?: boolean;
  throwOnStart?: boolean;
}) {
  const target = new EventTarget();
  let currentHash = opts.initialHash ?? '#/';
  const dataset: Record<string, string | undefined> = {};
  const resolvedClass =
    opts.nativeClass !== undefined
      ? opts.nativeClass
      : opts.iosNative === false
        ? null
        : 'ios-native';
  const classes = new Set<string>(resolvedClass ? [resolvedClass] : []);
  const transitions: DeferredTransition[] = [];

  const startViewTransition = vi.fn((callback: () => void) => {
    if (opts.throwOnStart) {
      throw new Error('startViewTransition failed');
    }
    let resolveFinished!: () => void;
    let rejectFinished!: (reason?: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => {
      resolveFinished = resolve;
      rejectFinished = reject;
    });
    const skipTransition = vi.fn();
    transitions.push({ callback, resolveFinished, rejectFinished, skipTransition });
    return { finished, skipTransition };
  });

  const doc: Record<string, unknown> = {
    documentElement: {
      dataset,
      classList: { contains: (name: string) => classes.has(name) },
    },
  };
  if (opts.hasStartViewTransition !== false) {
    doc.startViewTransition = startViewTransition;
  }

  const win = {
    location: {
      get hash(): string {
        return currentHash;
      },
      set hash(val: string) {
        currentHash = val;
      },
    },
    matchMedia: (query: string) => ({
      matches: query.includes('prefers-reduced-motion')
        ? Boolean(opts.reducedMotion)
        : Boolean(opts.desktop),
    }),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };

  (globalThis as unknown as { window: unknown }).window = win;
  (globalThis as unknown as { document: unknown }).document = doc;

  const fireHashChange = (): void => {
    win.dispatchEvent(new Event('hashchange'));
  };

  return { win, doc, dataset, transitions, startViewTransition, fireHashChange };
}

function renderUseHashRoute() {
  hookState.cursor = { state: 0, ref: 0, callback: 0, effect: 0 };
  const result = useHashRoute();
  flushEffects();
  return result;
}

describe('useHashRoute View Transitions coordination (PA-347 Round 1)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  beforeEach(() => {
    resetHooks();
    flushSyncSpy.mockClear();
    cancelActiveIosViewTransition();
  });

  afterEach(() => {
    resetHooks();
    cancelActiveIosViewTransition();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  });

  it('ignores hashchange for an in-flight View Transition target and commits only inside the deferred transition callback', async () => {
    const env = createTestEnv({ initialHash: '#/', iosNative: true });

    const [initialRoute, navigate] = renderUseHashRoute();
    let route = initialRoute;
    expect(route).toEqual({ name: 'list' });

    // Start navigation from list -> settings; browser defers the capture callback.
    navigate({ name: 'settings' });
    expect(env.win.location.hash).toBe('#/settings');
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);
    expect(env.dataset.iosNavDirection).toBe('push');
    expect(hookState.setStateCalls).toBe(0);

    // An unrelated re-render occurs before capture completes (overwriting locationRef
    // back to the still-rendered old route) and hashchange fires before the browser
    // invokes the transition callback.
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });

    env.fireHashChange();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });
    expect(hookState.setStateCalls).toBe(0);
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);

    // Now the browser finishes capturing the old frame and invokes the callback.
    env.transitions[0]!.callback();
    expect(flushSyncSpy).toHaveBeenCalledTimes(1);
    expect(hookState.setStateCalls).toBe(1);
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'settings' });

    // Transition finishes and cleans up direction attribute.
    env.transitions[0]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.dataset.iosNavDirection).toBeUndefined();

    // Reverse (pop) navigation also defers commit past hashchange.
    navigate({ name: 'list' });
    expect(env.win.location.hash).toBe('#/');
    expect(env.dataset.iosNavDirection).toBe('pop');
    expect(env.startViewTransition).toHaveBeenCalledTimes(2);

    env.fireHashChange();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'settings' });

    env.transitions[1]!.callback();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });

    env.transitions[1]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.dataset.iosNavDirection).toBeUndefined();
  });

  it('clears the in-flight guard and still commits the target route if a transition skips/rejects before invoking its callback', async () => {
    const env = createTestEnv({ initialHash: '#/', iosNative: true });

    const [initialRoute, navigate] = renderUseHashRoute();
    let route = initialRoute;
    expect(route).toEqual({ name: 'list' });

    navigate({ name: 'settings' });
    env.fireHashChange();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });

    // Simulate a skipped/aborted View Transition whose `finished` rejects
    // without ever calling the update callback.
    env.transitions[0]!.rejectFinished(new Error('Transition skipped'));
    await Promise.resolve();
    await Promise.resolve();

    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'settings' });
    expect(env.dataset.iosNavDirection).toBeUndefined();

    // Subsequent external hashchange (e.g. Back button) is not stuck.
    env.win.location.hash = '#/';
    env.fireHashChange();
    expect(env.startViewTransition).toHaveBeenCalledTimes(2);
    expect(env.dataset.iosNavDirection).toBe('pop');
    env.transitions[1]!.callback();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });
  });

  it('falls back synchronously when startViewTransition throws and clears in-flight state', () => {
    const env = createTestEnv({ initialHash: '#/', iosNative: true, throwOnStart: true });

    const [, navigate] = renderUseHashRoute();
    navigate({ name: 'settings' });
    let [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'settings' });
    expect(env.dataset.iosNavDirection).toBeUndefined();

    // Matching hashchange is a no-op; external hashchange still works.
    const callsBefore = hookState.setStateCalls;
    env.fireHashChange();
    expect(hookState.setStateCalls).toBe(callsBefore);

    env.win.location.hash = '#/';
    env.fireHashChange();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });
  });

  it('preserves immediate fallback commits for non-ios-native, missing API, and prefers-reduced-motion', () => {
    for (const cfg of [
      { iosNative: false, hasStartViewTransition: true, reducedMotion: false },
      { iosNative: true, hasStartViewTransition: false, reducedMotion: false },
      { iosNative: true, hasStartViewTransition: true, reducedMotion: true },
    ]) {
      resetHooks();
      const env = createTestEnv({ initialHash: '#/', ...cfg });
      const [, navigate] = renderUseHashRoute();

      navigate({ name: 'settings' });
      expect(env.startViewTransition).not.toHaveBeenCalled();
      let [route] = renderUseHashRoute();
      expect(route).toEqual({ name: 'settings' });

      // External hashchange (e.g. Back button or deep link) updates synchronously.
      env.win.location.hash = '#/agents';
      env.fireHashChange();
      [route] = renderUseHashRoute();
      expect(route).toEqual({ name: 'agents' });
    }
  });

  it('handles external hashchange events normally and supersedes stale in-flight transitions cleanly', async () => {
    const env = createTestEnv({ initialHash: '#/', iosNative: true });

    const [initialRoute, navigate] = renderUseHashRoute();
    let route = initialRoute;
    expect(route).toEqual({ name: 'list' });

    // Start navigate -> settings (deferred), then before capture an external
    // hashchange jumps elsewhere (#/agents).
    navigate({ name: 'settings' });
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);

    env.win.location.hash = '#/agents';
    env.fireHashChange();
    // Same depth (settings=1 -> agents=1) commits immediately and skips stale transition 0.
    expect(env.transitions[0]!.skipTransition).toHaveBeenCalledTimes(1);
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'agents' });

    // Late invocation of the superseded callback must NOT regress the route back to settings.
    env.transitions[0]!.callback();
    env.transitions[0]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'agents' });
  });

  it('animates external hashchange from steady state and cancels an in-flight transition if returning to the already-rendered route', async () => {
    const env = createTestEnv({ initialHash: '#/', iosNative: true });

    const [initialRoute, navigate] = renderUseHashRoute();
    let route = initialRoute;
    expect(route).toEqual({ name: 'list' });

    // External hashchange (e.g. deep link or user editing URL) starts a deferred push transition.
    env.win.location.hash = '#/settings';
    env.fireHashChange();
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);
    expect(env.dataset.iosNavDirection).toBe('push');
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });

    // Before capture finishes, user returns to `#/` (the route still on screen).
    navigate({ name: 'list' });
    expect(env.transitions[0]!.skipTransition).toHaveBeenCalledTimes(1);
    expect(env.dataset.iosNavDirection).toBeUndefined();
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);

    // Late callback + settlement from the cancelled transition must remain a no-op.
    env.transitions[0]!.callback();
    env.transitions[0]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });
  });

  it('coordinates push/pop View Transitions cleanly under html.android-native (PA-374)', async () => {
    const env = createTestEnv({ initialHash: '#/', nativeClass: 'android-native' });

    const [initialRoute, navigate] = renderUseHashRoute();
    let route = initialRoute;
    expect(route).toEqual({ name: 'list' });

    navigate({ name: 'chat', conversationId: 'conv-42' });
    expect(env.win.location.hash).toBe('#/c/conv-42');
    expect(env.startViewTransition).toHaveBeenCalledTimes(1);
    expect(env.dataset.nativeNavDirection).toBe('push');

    env.fireHashChange();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });

    env.transitions[0]!.callback();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'chat', conversationId: 'conv-42' });

    env.transitions[0]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.dataset.nativeNavDirection).toBeUndefined();

    // Pop back to home (e.g. triggered by Android Predictive Back -> pocketagent:navigate action:'back')
    navigate({ name: 'list' });
    expect(env.dataset.nativeNavDirection).toBe('pop');
    expect(env.startViewTransition).toHaveBeenCalledTimes(2);
    env.transitions[1]!.callback();
    [route] = renderUseHashRoute();
    expect(route).toEqual({ name: 'list' });
    env.transitions[1]!.resolveFinished();
    await Promise.resolve();
    await Promise.resolve();
    expect(env.dataset.nativeNavDirection).toBeUndefined();
  });
});
