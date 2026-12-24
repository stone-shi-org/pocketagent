import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Minimal deterministic React hook harness (apps/web has no jsdom dependency)
// that executes `SessionRoute`'s real `useState` / `useRef` / `useEffect` hooks
// with exact React `Object.is` dependency comparison so any unstable callback
// prop slipping back into `useEffect` deps immediately fails this test.
interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, mockApi, AgentPageStub, TerminalPageStub } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    cursor: { state: 0, ref: 0, effect: 0 },
  },
  mockApi: {
    getSession: vi.fn(),
  },
  AgentPageStub: vi.fn(() => null),
  TerminalPageStub: vi.fn(() => null),
}));

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.states = [];
  hookState.refs = [];
  hookState.effects = [];
  hookState.cursor = { state: 0, ref: 0, effect: 0 };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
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
  Suspense: ({ children }: { children?: unknown }) => children ?? null,
  lazy: <T,>(factory: () => Promise<{ default: T }>) => factory,
  useState: <T,>(initial: T | (() => T)) => {
    const idx = hookState.cursor.state++;
    if (idx >= hookState.states.length) {
      hookState.states.push(typeof initial === 'function' ? (initial as () => T)() : initial);
    }
    const setState = (next: T | ((prev: T) => T)) => {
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

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
}));

vi.mock('./AgentPage.js', () => ({
  AgentPage: AgentPageStub,
}));

vi.mock('../lazy-pages.js', () => ({
  TerminalPage: TerminalPageStub,
}));

import { SessionRoute } from './SessionRoute.js';

function renderRoute(props: Parameters<typeof SessionRoute>[0]): JSX.Element {
  hookState.cursor = { state: 0, ref: 0, effect: 0 };
  const el = SessionRoute(props);
  flushEffects();
  return el;
}

describe('SessionRoute (PA-199 regression — Fix 1)', () => {
  beforeEach(() => {
    resetHooks();
    mockApi.getSession.mockReset();
  });

  afterEach(() => {
    resetHooks();
  });

  it('does not refetch or unmount AgentPage when callers pass new inline onResumed/onApiError lambdas on every render', async () => {
    mockApi.getSession.mockResolvedValue({ id: 'sess-1', transport: 'structured' });

    const el1 = renderRoute({
      sessionId: 'sess-1',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    expect(mockApi.getSession).toHaveBeenCalledTimes(1);
    expect(el1.props.children).toBe('Opening session…');

    // Resolve the initial `getSession` lookup and re-render with fresh inline lambdas
    // (simulating DesktopShell's 5 s poller re-rendering with new callback identities).
    await Promise.resolve();
    await Promise.resolve();

    const el2 = renderRoute({
      sessionId: 'sess-1',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    expect(el2.type).toBe(AgentPageStub);
    expect(mockApi.getSession).toHaveBeenCalledTimes(1);

    // Several more renders with brand-new inline callbacks and refreshed `projects`
    // slices (simulating DesktopShell's 5 s fleet poll) must keep AgentPage mounted
    // and never call `getSession` again or reset transport back to null.
    for (let i = 0; i < 4; i++) {
      const el = renderRoute({
        sessionId: 'sess-1',
        projects: [],
        onBack: () => {},
        onApiError: () => {},
        onResumed: () => {},
      });
      expect(el.type).toBe(AgentPageStub);
      expect(el.props.projects).toEqual([]);
    }
    expect(mockApi.getSession).toHaveBeenCalledTimes(1);
  });

  it('invokes the latest onApiError ref when getSession rejects and refetches only when sessionId changes', async () => {
    let rejectSession!: (err: Error) => void;
    mockApi.getSession.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSession = reject;
        }),
    );

    const staleOnApiError = vi.fn();
    const freshOnApiError = vi.fn();

    renderRoute({
      sessionId: 'sess-old',
      onBack: () => {},
      onApiError: staleOnApiError,
      onResumed: () => {},
    });
    // Parent re-renders with a newer `onApiError` before the request settles.
    renderRoute({
      sessionId: 'sess-old',
      onBack: () => {},
      onApiError: freshOnApiError,
      onResumed: () => {},
    });
    expect(mockApi.getSession).toHaveBeenCalledTimes(1);

    const boom = new Error('gone');
    rejectSession(boom);
    await Promise.resolve();
    await Promise.resolve();

    expect(staleOnApiError).not.toHaveBeenCalled();
    expect(freshOnApiError).toHaveBeenCalledWith(boom);

    // Navigating to a different sessionId DOES trigger a fresh `getSession` lookup.
    mockApi.getSession.mockResolvedValueOnce({ id: 'sess-next', transport: 'structured' });
    renderRoute({
      sessionId: 'sess-next',
      onBack: () => {},
      onApiError: freshOnApiError,
      onResumed: () => {},
    });
    expect(mockApi.getSession).toHaveBeenCalledTimes(2);
    expect(mockApi.getSession).toHaveBeenLastCalledWith('sess-next');
  });

  it('never renders a stale resolved AgentPage for one frame when sessionId changes in place', async () => {
    mockApi.getSession.mockResolvedValueOnce({ id: 'sess-old', transport: 'structured' });

    renderRoute({
      sessionId: 'sess-old',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    await Promise.resolve();
    await Promise.resolve();

    const oldEl = renderRoute({
      sessionId: 'sess-old',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    expect(oldEl.type).toBe(AgentPageStub);
    expect(oldEl.key).toBe('sess-old');
    expect(oldEl.props.initialSession.id).toBe('sess-old');

    // Switch sessionId directly (e.g. resumeAndSend -> onResumed(newId)):
    // the very first render for `sess-new` must show the spinner rather than
    // mounting/reusing AgentPage with `sess-old`'s SessionInfo.
    let resolveNew!: (info: { id: string; transport: 'structured' }) => void;
    mockApi.getSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNew = resolve;
        }),
    );

    const transitionEl = renderRoute({
      sessionId: 'sess-new',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    expect(transitionEl.type).not.toBe(AgentPageStub);
    expect(transitionEl.props.children).toBe('Opening session…');

    resolveNew({ id: 'sess-new', transport: 'structured' });
    await Promise.resolve();
    await Promise.resolve();

    const newEl = renderRoute({
      sessionId: 'sess-new',
      onBack: () => {},
      onApiError: () => {},
      onResumed: () => {},
    });
    expect(newEl.type).toBe(AgentPageStub);
    expect(newEl.key).toBe('sess-new');
    expect(newEl.props.initialSession.id).toBe('sess-new');
  });
});
