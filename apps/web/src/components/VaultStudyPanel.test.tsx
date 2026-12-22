import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DocFileEntry, LearningNoteContext } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { LessonHeaderStrip } from './LessonHeaderStrip.js';

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Unit tests for `LessonHeaderStrip`
 * and `VaultStudyPanel` covering mastery picker updates, 409 conflict handling,
 * prerequisite chips (`✓`/`◐`/`○`), linked trend/wiki back-references, linked
 * `labs/` scripts, annotations count, and Quiz Me / Run Micro-Lab actions.
 */

interface EffectEntry {
  deps: readonly unknown[] | undefined;
  pending: (() => void | (() => void)) | null;
  cleanup: (() => void) | null;
}

const { hookState, mockApi } = vi.hoisted(() => ({
  hookState: {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as EffectEntry[],
    memos: [] as Array<{ deps: readonly unknown[] | undefined; value: unknown }>,
    cursor: { state: 0, ref: 0, effect: 0, memo: 0 },
  },
  mockApi: {
    updateNoteMastery: vi.fn(),
  },
}));

function resetHooks(): void {
  for (const eff of hookState.effects) eff.cleanup?.();
  hookState.states = [];
  hookState.refs = [];
  hookState.effects = [];
  hookState.memos = [];
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock('react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('react');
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
      if (idx >= hookState.refs.length) hookState.refs.push({ current: initial });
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
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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
  };
});

vi.mock('../hosts/HostContext.js', () => ({
  useHostApi: () => mockApi,
}));

vi.mock('./annotations/useVisualViewportInset.js', () => ({
  useVisualViewportInset: () => undefined,
}));

import { VaultStudyPanel, type VaultStudyPanelProps } from './VaultStudyPanel.js';

interface ReactNodeLike {
  props?: Record<string, unknown> & { children?: unknown };
}

function findElement(
  node: unknown,
  predicate: (el: ReactNodeLike) => boolean,
): ReactNodeLike | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as ReactNodeLike;
  if (predicate(el)) return el;
  return findElement(el.props?.children, predicate);
}

const LESSON_CONTEXT: LearningNoteContext = {
  path: 'curriculum/track-1/02-attention.md',
  title: 'Scaled Dot-Product Attention',
  docType: 'lesson',
  track: 'track-1',
  trackTitle: 'Track 1: Transformers',
  order: 2,
  mastery: 2,
  lastReviewed: '2026-12-18',
  nextReview: '2026-12-25',
  due: false,
  overdueDays: 0,
  unlocked: true,
  prereqs: [
    {
      target: '01-linear-algebra',
      resolvedPath: 'curriculum/track-0/01-linear-algebra.md',
      title: 'Linear Algebra',
      mastery: 3,
      met: true,
    },
    {
      target: '01-softmax',
      resolvedPath: 'curriculum/track-1/01-softmax.md',
      title: 'Softmax Stability',
      mastery: 1,
      met: false,
    },
    {
      target: '00-einsum',
      resolvedPath: 'curriculum/track-0/00-einsum.md',
      title: 'Einsum Notation',
      mastery: 0,
      met: false,
    },
  ],
  dependentLessons: [
    {
      path: 'curriculum/track-1/03-flash-attention.md',
      title: 'FlashAttention',
      docType: 'lesson',
      lastVerified: null,
    },
  ],
  referencingPages: [
    {
      path: 'wiki/papers/deepseek-mla.md',
      title: 'DeepSeek Multi-Head Latent Attention',
      docType: 'paper',
      lastVerified: '2026-12-20',
    },
  ],
  referencedLessons: [],
};

const LAB_ENTRIES: DocFileEntry[] = [
  {
    path: 'labs/attention_lab.py',
    name: 'attention_lab.py',
    isDir: false,
    size: 512,
    mtimeMs: 1_700_000_000_000,
    kind: 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  },
];

function renderPanel(props: VaultStudyPanelProps): JSX.Element {
  hookState.cursor = { state: 0, ref: 0, effect: 0, memo: 0 };
  return VaultStudyPanel(props);
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('LessonHeaderStrip & VaultStudyPanel (PA-332)', () => {
  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
  });

  afterEach(() => {
    resetHooks();
  });

  it('renders LessonHeaderStrip with mastery badge, ✓/◐/○ prerequisite chips, and wiki back-references', () => {
    const html = renderToStaticMarkup(
      <LessonHeaderStrip
        noteContext={LESSON_CONTEXT}
        onNavigateNote={vi.fn()}
        onToggleStudy={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="lesson-header-strip"');
    expect(html).toContain('L2 · Core Mechanics');
    expect(html).toContain('✓');
    expect(html).toContain('Linear Algebra');
    expect(html).toContain('◐');
    expect(html).toContain('Softmax Stability');
    expect(html).toContain('○');
    expect(html).toContain('Einsum Notation');
    expect(html).toContain('DeepSeek Multi-Head Latent Attention');
  });

  it('renders prerequisite bridge on wiki notes referencing curriculum lessons', () => {
    const wikiContext: LearningNoteContext = {
      path: 'wiki/papers/deepseek-mla.md',
      title: 'DeepSeek MLA',
      docType: 'paper',
      track: null,
      trackTitle: null,
      order: null,
      mastery: null,
      lastReviewed: null,
      nextReview: null,
      due: false,
      overdueDays: 0,
      unlocked: true,
      prereqs: [],
      dependentLessons: [],
      referencingPages: [],
      referencedLessons: [
        {
          target: '02-attention',
          resolvedPath: 'curriculum/track-1/02-attention.md',
          title: 'Scaled Dot-Product Attention',
          mastery: 2,
          met: true,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <LessonHeaderStrip noteContext={wikiContext} onNavigateNote={vi.fn()} />,
    );
    expect(html).toContain('data-testid="lesson-header-curriculum-bridge"');
    expect(html).toContain('Prerequisite bridge');
    expect(html).toContain('Scaled Dot-Product Attention');
  });

  it('updates mastery via PATCH /learning/mastery and triggers callbacks + Quiz Me / Micro-Lab', async () => {
    const onMasteryUpdated = vi.fn().mockResolvedValue(undefined);
    const onRefreshLearning = vi.fn().mockResolvedValue(undefined);
    const onTriggerChatPrompt = vi.fn();

    mockApi.updateNoteMastery.mockResolvedValue({
      ok: true,
      vaultId: 'vault-k1',
      path: LESSON_CONTEXT.path,
      version: 'sha-v2-12345678',
      mastery: 3,
      lastReviewed: '2026-12-22',
      nextReview: '2026-12-29',
    });

    const props: VaultStudyPanelProps = {
      variant: 'docked',
      vaultId: 'vault-k1',
      notePath: LESSON_CONTEXT.path,
      noteTitle: LESSON_CONTEXT.title,
      noteVersion: 'sha-v1-12345678',
      noteContent: 'See `labs/attention_lab.py` for the runnable micro-lab.',
      entries: LAB_ENTRIES,
      noteContext: LESSON_CONTEXT,
      annotationsCount: 3,
      onMasteryUpdated,
      onRefreshLearning,
      onNavigateNote: vi.fn(),
      onTriggerChatPrompt,
      onClose: vi.fn(),
      onApiError: vi.fn(),
    };

    const tree = renderPanel(props);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('data-testid="vault-study-panel"');
    expect(html).toContain('2026-12-25');
    expect(html).toContain('labs/attention_lab.py');
    expect(html).toContain('3 annotations on this note');

    // Click mastery button [3]
    const btn3 = findElement(tree, (el) => el.props?.['data-testid'] === 'study-mastery-btn-3');
    expect(btn3).toBeTruthy();
    (btn3!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.updateNoteMastery).toHaveBeenCalledWith(
      'vault-k1',
      expect.objectContaining({
        path: LESSON_CONTEXT.path,
        mastery: 3,
        baseVersion: 'sha-v1-12345678',
      }),
    );
    expect(onMasteryUpdated).toHaveBeenCalledTimes(1);
    expect(onRefreshLearning).toHaveBeenCalledTimes(1);

    // Click Quiz Me & Run Micro-Lab
    const quizBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'study-quiz-me-btn');
    const labBtn = findElement(tree, (el) => el.props?.['data-testid'] === 'study-run-lab-btn');
    (quizBtn!.props!.onClick as () => void)();
    (labBtn!.props!.onClick as () => void)();
    expect(onTriggerChatPrompt).toHaveBeenCalledTimes(2);
    expect(onTriggerChatPrompt.mock.calls[0]?.[0]).toContain('Socratic');
    expect(onTriggerChatPrompt.mock.calls[1]?.[0]).toContain('labs/attention_lab.py');
  });

  it('handles 409 version_conflict cleanly and supports Reload latest recovery', async () => {
    const onReloadNote = vi.fn().mockResolvedValue(undefined);
    const onRefreshLearning = vi.fn().mockResolvedValue(undefined);

    mockApi.updateNoteMastery.mockRejectedValue(
      new ApiError('Version conflict on curriculum/track-1/02-attention.md', 409, 'version_conflict'),
    );

    const props: VaultStudyPanelProps = {
      variant: 'sheet',
      vaultId: 'vault-k1',
      notePath: LESSON_CONTEXT.path,
      noteTitle: LESSON_CONTEXT.title,
      noteVersion: 'stale-sha-1234',
      entries: [],
      noteContext: LESSON_CONTEXT,
      annotationsCount: 0,
      onReloadNote,
      onRefreshLearning,
      onNavigateNote: vi.fn(),
      onTriggerChatPrompt: vi.fn(),
      onClose: vi.fn(),
      onApiError: vi.fn(),
    };

    const tree = renderPanel(props);
    expect(renderToStaticMarkup(tree)).toContain('data-testid="vault-study-sheet"');

    const btn4 = findElement(tree, (el) => el.props?.['data-testid'] === 'study-mastery-btn-4');
    (btn4!.props!.onClick as () => void)();
    await flushMicrotasks();

    const conflictTree = renderPanel(props);
    const conflictHtml = renderToStaticMarkup(conflictTree);
    expect(conflictHtml).toContain('data-testid="study-mastery-conflict"');
    expect(conflictHtml).toContain('409 conflict');

    const reloadBtn = findElement(
      conflictTree,
      (el) => el.props?.['data-testid'] === 'study-conflict-reload-btn',
    );
    (reloadBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(onReloadNote).toHaveBeenCalledTimes(1);
    expect(onRefreshLearning).toHaveBeenCalledTimes(1);
    const clearedHtml = renderToStaticMarkup(renderPanel(props));
    expect(clearedHtml).not.toContain('data-testid="study-mastery-conflict"');
  });

  it('flushes dirty edits via onEnsureSavedBeforeMastery before PATCH /learning/mastery so unsaved typing is never discarded', async () => {
    const callOrder: string[] = [];
    let savedBuffer = 'Initial lesson text';
    const editorDraft = 'Initial lesson text\n\nMy unsaved study notes!';

    const onEnsureSavedBeforeMastery = vi.fn(async () => {
      callOrder.push('flush-save');
      savedBuffer = editorDraft;
      return { ok: true as const, version: 'sha-flushed-v2' };
    });
    const onMasteryUpdated = vi.fn(async () => {
      callOrder.push('mastery-updated');
    });
    mockApi.updateNoteMastery.mockImplementation(async () => {
      callOrder.push('patch-mastery');
      return {
        ok: true,
        vaultId: 'vault-k1',
        path: LESSON_CONTEXT.path,
        version: 'sha-mastery-v3',
        mastery: 3,
        lastReviewed: '2026-12-22',
        nextReview: '2026-12-29',
      };
    });

    const props: VaultStudyPanelProps = {
      variant: 'docked',
      vaultId: 'vault-k1',
      notePath: LESSON_CONTEXT.path,
      noteTitle: LESSON_CONTEXT.title,
      noteVersion: 'sha-stale-v1',
      hasUnsavedEdits: true,
      hasNoteConflict: false,
      onEnsureSavedBeforeMastery,
      entries: [],
      noteContext: LESSON_CONTEXT,
      annotationsCount: 0,
      onMasteryUpdated,
      onRefreshLearning: vi.fn().mockResolvedValue(undefined),
      onNavigateNote: vi.fn(),
      onTriggerChatPrompt: vi.fn(),
      onClose: vi.fn(),
      onApiError: vi.fn(),
    };

    const tree = renderPanel(props);
    const btn3 = findElement(tree, (el) => el.props?.['data-testid'] === 'study-mastery-btn-3');
    (btn3!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(callOrder).toEqual(['flush-save', 'patch-mastery', 'mastery-updated']);
    expect(savedBuffer).toContain('My unsaved study notes!');
    expect(mockApi.updateNoteMastery).toHaveBeenCalledWith(
      'vault-k1',
      expect.objectContaining({
        path: LESSON_CONTEXT.path,
        mastery: 3,
        baseVersion: 'sha-flushed-v2',
      }),
    );

    // If flush fails (e.g. save conflict), PATCH /learning/mastery is NOT called and typed text stays intact.
    resetHooks();
    vi.clearAllMocks();
    const failingProps: VaultStudyPanelProps = {
      ...props,
      onEnsureSavedBeforeMastery: vi.fn().mockResolvedValue({
        ok: false as const,
        reason: 'This note changed on disk. Resolve the conflict before updating mastery.',
      }),
    };
    const tree2 = renderPanel(failingProps);
    const btn4 = findElement(tree2, (el) => el.props?.['data-testid'] === 'study-mastery-btn-4');
    (btn4!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(mockApi.updateNoteMastery).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(renderPanel(failingProps))).toContain(
      'Resolve the conflict before updating mastery.',
    );
  });

  it('blocks mastery writes when dirty without flush callback or in conflict, and blocks Reload latest over dirty buffer', async () => {
    // 1. Dirty without flush callback -> refused without PATCH
    const dirtyNoFlushProps: VaultStudyPanelProps = {
      variant: 'docked',
      vaultId: 'vault-k1',
      notePath: LESSON_CONTEXT.path,
      noteTitle: LESSON_CONTEXT.title,
      noteVersion: 'sha-v1',
      hasUnsavedEdits: true,
      hasNoteConflict: false,
      entries: [],
      noteContext: LESSON_CONTEXT,
      annotationsCount: 0,
      onNavigateNote: vi.fn(),
      onTriggerChatPrompt: vi.fn(),
      onClose: vi.fn(),
      onApiError: vi.fn(),
    };
    const dirtyTree = renderPanel(dirtyNoFlushProps);
    const btn2 = findElement(dirtyTree, (el) => el.props?.['data-testid'] === 'study-mastery-btn-2');
    (btn2!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.updateNoteMastery).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(renderPanel(dirtyNoFlushProps))).toContain(
      'Save your unsaved edits before updating mastery.',
    );

    // 2. Active note conflict -> refused without PATCH
    resetHooks();
    vi.clearAllMocks();
    const conflictNoteProps: VaultStudyPanelProps = {
      ...dirtyNoFlushProps,
      hasUnsavedEdits: false,
      hasNoteConflict: true,
    };
    const conflictNoteTree = renderPanel(conflictNoteProps);
    const btn3 = findElement(
      conflictNoteTree,
      (el) => el.props?.['data-testid'] === 'study-mastery-btn-3',
    );
    (btn3!.props!.onClick as () => void)();
    await flushMicrotasks();
    expect(mockApi.updateNoteMastery).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(renderPanel(conflictNoteProps))).toContain(
      'Resolve the save conflict on this note before updating mastery.',
    );

    // 3. 409 conflict on PATCH followed by user typing (dirty buffer) -> "Reload latest" refuses to overwrite dirty buffer
    resetHooks();
    vi.clearAllMocks();
    mockApi.updateNoteMastery.mockRejectedValue(
      new ApiError('Version conflict', 409, 'version_conflict'),
    );
    const onReloadNote = vi.fn().mockResolvedValue(false);
    const reloadGuardProps: VaultStudyPanelProps = {
      ...dirtyNoFlushProps,
      hasUnsavedEdits: false,
      hasNoteConflict: false,
      onReloadNote,
      onRefreshLearning: vi.fn().mockResolvedValue(undefined),
    };
    const t1 = renderPanel(reloadGuardProps);
    const b4 = findElement(t1, (el) => el.props?.['data-testid'] === 'study-mastery-btn-4');
    (b4!.props!.onClick as () => void)();
    await flushMicrotasks();

    // User starts typing before clicking Reload latest -> `onReloadNote` returns `false`
    const tConflict = renderPanel(reloadGuardProps);
    const reloadBtn = findElement(
      tConflict,
      (el) => el.props?.['data-testid'] === 'study-conflict-reload-btn',
    );
    (reloadBtn!.props!.onClick as () => void)();
    await flushMicrotasks();

    expect(onReloadNote).toHaveBeenCalledTimes(1);
    const afterRefusedHtml = renderToStaticMarkup(renderPanel(reloadGuardProps));
    expect(afterRefusedHtml).toContain('unsaved edits');
    // Conflict alert stays visible because reload did not proceed
    expect(afterRefusedHtml).toContain('data-testid="study-mastery-conflict"');
  });
});
