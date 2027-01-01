import type * as ReactModule from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Deterministic React hook harness (apps/web runs in Node without jsdom) that
// executes the real `PromptBox` hooks, effects, and event handlers so in-place
// `sessionId` transitions and async `onSend` resume races are pinned directly.
interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

interface MemoEntry {
  deps: readonly unknown[] | undefined;
  value: unknown;
}

const { hookState, mockApi } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    memos: [] as MemoEntry[],
    effects: [] as EffectEntry[],
    cursor: { state: 0, ref: 0, memo: 0, effect: 0 },
  },
  mockApi: {
    getPromptHistory: vi.fn().mockResolvedValue({ entries: [] }),
    recordPromptHistory: vi.fn().mockResolvedValue({ entry: null }),
    deletePromptHistoryEntry: vi.fn().mockResolvedValue({ ok: true }),
    getPlannerSettings: vi.fn().mockResolvedValue({
      autocompleteModelId: null,
      autocompleteContextLevel: 'basic',
      autocompleteLogText: false,
    }),
    completePrompt: vi.fn().mockResolvedValue({ completion: '', contextLevel: 'basic' }),
    postAutocompleteMetrics: vi.fn().mockResolvedValue({ ok: true }),
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) {
    eff.cleanup?.();
  }
  hookState.states = [];
  hookState.refs = [];
  hookState.memos = [];
  hookState.effects = [];
  hookState.cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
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

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactModule>();
  return {
    ...actual,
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
    useMemo: <T,>(factory: () => T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = factory();
        hookState.memos[idx] = { deps, value };
        return value;
      }
      return existing.value as T;
    },
    useCallback: <T,>(fn: T, deps?: readonly unknown[]) => {
      const idx = hookState.cursor.memo++;
      const existing = hookState.memos[idx];
      if (!existing || depsChanged(existing.deps, deps)) {
        hookState.memos[idx] = { deps, value: fn };
        return fn;
      }
      return existing.value as T;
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
    useSyncExternalStore: <T,>(_sub: unknown, getSnapshot: () => T) => getSnapshot(),
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
  useHostEndpoint: () => ({ id: 'local', basePath: '' }),
}));

vi.mock('../hooks/useMediaQuery.js', () => ({
  useMediaQuery: () => true,
}));

vi.mock('../audio/devices.js', () => ({
  useAudioInputDevices: () => ({
    devices: [],
    selectedDeviceId: null,
    selectDevice: () => {},
  }),
}));

vi.mock('../audio/audio-context.js', () => ({
  unlockAudioContext: vi.fn().mockResolvedValue(true),
}));

import { PromptBox } from './PromptBox.js';

interface ElementNode {
  type?: unknown;
  props?: Record<string, unknown>;
}

function findElement(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
): ElementNode | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementNode;
  if (predicate(el)) return el;
  return findElement(el.props?.children, predicate);
}

function renderPromptBox(props: Parameters<typeof PromptBox>[0]): ElementNode {
  hookState.cursor = { state: 0, ref: 0, memo: 0, effect: 0 };
  const tree = PromptBox(props) as unknown as ElementNode;
  flushEffects();
  return tree;
}

function getTextarea(tree: ElementNode): ElementNode {
  const el = findElement(tree, (n) => n.type === 'textarea');
  if (!el) throw new Error('textarea not found');
  return el;
}

function getSendButton(tree: ElementNode): ElementNode {
  const el = findElement(
    tree,
    (n) => n.type === 'button' && n.props?.['aria-label'] === 'Send prompt',
  );
  if (!el) throw new Error('Send prompt button not found');
  return el;
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    key(i: number) {
      return Array.from(store.keys())[i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
  };
}

describe('PromptBox draft isolation and async resume clearing', () => {
  const originalStorage = globalThis.sessionStorage;
  let storage: Storage;

  beforeEach(() => {
    resetHooks();
    storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: storage,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    resetHooks();
    if (originalStorage === undefined) {
      delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: originalStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it('never leaks the sent prompt into a resumed session draft when sessionId switches before async onSend resolves', async () => {
    const promptText =
      '1 - I have x86sim installed on homesrv and have mcp server configured, use that for build';
    storage.setItem('pocketagent:draft:sess-old', promptText);

    let resolveSend!: (ok: boolean) => void;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );

    const tree1 = renderPromptBox({
      sessionId: 'sess-old',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(tree1).props?.value).toBe(promptText);

    // User taps Send on the finished session (starts async `resumeAndSend`).
    (getSendButton(tree1).props?.onClick as () => void)();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(promptText, undefined, undefined);

    // Simulate `continueFinishedSession` calling `onResumed('sess-new')` and
    // switching `sessionId` in place BEFORE `sent.then(...)` runs.
    const tree2 = renderPromptBox({
      sessionId: 'sess-new',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });

    // The new session must render empty and MUST NOT have the old prompt
    // written into its sessionStorage slot.
    expect(getTextarea(tree2).props?.value).toBe('');
    expect(storage.getItem('pocketagent:draft:sess-new')).toBeNull();

    // Now the async `onSend` promise settles (`true`): the old session's draft
    // key is also cleaned up, and a fresh PromptBox mount for `sess-new` stays empty.
    resolveSend(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(storage.getItem('pocketagent:draft:sess-old')).toBeNull();
    expect(storage.getItem('pocketagent:draft:sess-new')).toBeNull();

    resetHooks();
    const freshNewTree = renderPromptBox({
      sessionId: 'sess-new',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(freshNewTree).props?.value).toBe('');
  });

  it('clears the old session draft even if PromptBox unmounts before async onSend resolves', async () => {
    const promptText = 'resume and implement the plan';
    storage.setItem('pocketagent:draft:sess-old', promptText);

    let resolveSend!: (ok: boolean) => void;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );

    const tree = renderPromptBox({
      sessionId: 'sess-old',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    (getSendButton(tree).props?.onClick as () => void)();

    // Keyed parent unmounts the old PromptBox on `onResumed('sess-new')` before `sent.then` fires.
    resetHooks();
    expect(storage.getItem('pocketagent:draft:sess-new')).toBeNull();

    resolveSend(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(storage.getItem('pocketagent:draft:sess-old')).toBeNull();
    expect(storage.getItem('pocketagent:draft:sess-new')).toBeNull();
  });

  it('isolates unsent drafts when sessionId changes in place between two sessions', () => {
    storage.setItem('pocketagent:draft:sess-a', 'draft for A');
    storage.setItem('pocketagent:draft:sess-b', 'draft for B');

    const treeA = renderPromptBox({
      sessionId: 'sess-a',
      onSend: () => true,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(treeA).props?.value).toBe('draft for A');

    const treeB = renderPromptBox({
      sessionId: 'sess-b',
      onSend: () => true,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(treeB).props?.value).toBe('draft for B');
    expect(storage.getItem('pocketagent:draft:sess-a')).toBe('draft for A');
    expect(storage.getItem('pocketagent:draft:sess-b')).toBe('draft for B');

    // Re-render `sess-b` after effect sync: both storage entries stay intact.
    const treeB2 = renderPromptBox({
      sessionId: 'sess-b',
      onSend: () => true,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(treeB2).props?.value).toBe('draft for B');
    expect(storage.getItem('pocketagent:draft:sess-a')).toBe('draft for A');
    expect(storage.getItem('pocketagent:draft:sess-b')).toBe('draft for B');
  });

  it('guards against double-submitting while async onSend is in flight and keeps the draft if send fails', async () => {
    const promptText = 'keep me on failure';
    storage.setItem('pocketagent:draft:sess-retry', promptText);

    let resolveSend!: (ok: boolean) => void;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        }),
    );

    const tree1 = renderPromptBox({
      sessionId: 'sess-retry',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    const sendClick = getSendButton(tree1).props?.onClick as () => void;
    sendClick();
    // Rapid second tap before re-render must be ignored.
    sendClick();
    expect(onSend).toHaveBeenCalledTimes(1);

    const treeInFlight = renderPromptBox({
      sessionId: 'sess-retry',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getSendButton(treeInFlight).props?.disabled).toBe(true);
    expect(getTextarea(treeInFlight).props?.readOnly).toBe(true);

    // Async send fails -> draft stays intact and Send re-enables for retry.
    resolveSend(false);
    await Promise.resolve();
    await Promise.resolve();

    const treeAfterFailure = renderPromptBox({
      sessionId: 'sess-retry',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(treeAfterFailure).props?.value).toBe(promptText);
    expect(getTextarea(treeAfterFailure).props?.readOnly).toBe(false);
    expect(getSendButton(treeAfterFailure).props?.disabled).toBe(false);
    expect(storage.getItem('pocketagent:draft:sess-retry')).toBe(promptText);
  });

  it('clears synchronous live sends immediately from both state and sessionStorage', () => {
    const promptText = 'run the unit tests';
    storage.setItem('pocketagent:draft:sess-live', promptText);
    const onSend = vi.fn(() => true);

    const tree1 = renderPromptBox({
      sessionId: 'sess-live',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    (getSendButton(tree1).props?.onClick as () => void)();

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(storage.getItem('pocketagent:draft:sess-live')).toBeNull();

    const tree2 = renderPromptBox({
      sessionId: 'sess-live',
      onSend,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    expect(getTextarea(tree2).props?.value).toBe('');
    expect(storage.getItem('pocketagent:draft:sess-live')).toBeNull();
  });

  it('debounces sessionStorage draft writes on typing, cancels pending writes on send, and flushes on unmount', () => {
    vi.useFakeTimers();
    try {
      const onSend = vi.fn(() => true);
      let tree = renderPromptBox({
        sessionId: 'sess-debounce',
        onSend,
        disabled: false,
        autocompleteModelEnabled: false,
      });

      const ta = getTextarea(tree);
      (ta.props?.onChange as (e: { target: { value: string; selectionStart: number; selectionEnd: number } }) => void)({
        target: { value: 'hello world', selectionStart: 11, selectionEnd: 11 },
      });
      tree = renderPromptBox({
        sessionId: 'sess-debounce',
        onSend,
        disabled: false,
        autocompleteModelEnabled: false,
      });

      // Not written synchronously on the keystroke.
      expect(storage.getItem('pocketagent:draft:sess-debounce')).toBeNull();

      // Sending immediately cancels the pending debounced write so the sent
      // prompt never resurrects in sessionStorage after the timer elapses.
      (getSendButton(tree).props?.onClick as () => void)();
      vi.advanceTimersByTime(500);
      expect(storage.getItem('pocketagent:draft:sess-debounce')).toBeNull();

      // Typing a new unsent draft flushes to sessionStorage on unmount before
      // the debounce timer fires so reload/close never drops typed text.
      tree = renderPromptBox({
        sessionId: 'sess-debounce',
        onSend,
        disabled: false,
        autocompleteModelEnabled: false,
      });
      (getTextarea(tree).props?.onChange as (e: { target: { value: string; selectionStart: number; selectionEnd: number } }) => void)({
        target: { value: 'unsent note', selectionStart: 11, selectionEnd: 11 },
      });
      renderPromptBox({
        sessionId: 'sess-debounce',
        onSend,
        disabled: false,
        autocompleteModelEnabled: false,
      });
      expect(storage.getItem('pocketagent:draft:sess-debounce')).toBeNull();
      resetHooks(); // simulates unmount cleanup
      expect(storage.getItem('pocketagent:draft:sess-debounce')).toBe('unsent note');
    } finally {
      vi.useRealTimers();
    }
  });

  it('bails out of redundant caret updates when onSelect/onKeyUp report the same selection', () => {
    let tree = renderPromptBox({
      sessionId: 'sess-caret',
      onSend: () => true,
      disabled: false,
      autocompleteModelEnabled: false,
    });
    const ta = getTextarea(tree);
    (ta.props?.onChange as (e: { target: { value: string; selectionStart: number; selectionEnd: number } }) => void)({
      target: { value: 'abc', selectionStart: 3, selectionEnd: 3 },
    });
    tree = renderPromptBox({
      sessionId: 'sess-caret',
      onSend: () => true,
      disabled: false,
      autocompleteModelEnabled: false,
    });

    const caretIdx = hookState.states.findIndex(
      (s) =>
        s !== null &&
        typeof s === 'object' &&
        'start' in s &&
        'end' in s &&
        (s as { start: number; end: number }).start === 3 &&
        (s as { start: number; end: number }).end === 3,
    );
    expect(caretIdx).toBeGreaterThanOrEqual(0);
    const prevCaretRef = hookState.states[caretIdx];

    const ta2 = getTextarea(tree);
    (ta2.props?.onSelect as (e: { currentTarget: { selectionStart: number; selectionEnd: number } }) => void)({
      currentTarget: { selectionStart: 3, selectionEnd: 3 },
    });
    (ta2.props?.onKeyUp as (e: { currentTarget: { selectionStart: number; selectionEnd: number } }) => void)({
      currentTarget: { selectionStart: 3, selectionEnd: 3 },
    });
    (ta2.props?.onMouseUp as (e: { currentTarget: { selectionStart: number; selectionEnd: number } }) => void)({
      currentTarget: { selectionStart: 3, selectionEnd: 3 },
    });

    // Exact same object reference -> React skips re-rendering on all three events.
    expect(hookState.states[caretIdx]).toBe(prevCaretRef);
  });
});
