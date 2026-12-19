import { history, undo } from '@codemirror/commands';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, type DecorationSet } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  NoteDictationCleanupMode,
  NoteDictationCleanupRequest,
  NoteDictationCleanupResponse,
  VaultNoteDictationCleanupOverride,
} from '@pocketagent/protocol';
import { DEFAULT_HOST } from '../api/host.js';
import type { NoteDictationOptions } from '../audio/note-dictation.js';
import { VoiceOwnershipRegistry } from '../audio/voice-owner.js';
import {
  applyNoteDictationCleanupReplacements,
  clearAllNoteDictationPendingMarks,
  getDictatedSpans,
  getPendingDictatedSpans,
  getUncleanedDictatedSpans,
  insertNoteDictationCommit,
  insertNoteDictationDelta,
  noteDictationExtension,
  registerNoteDictationCleanupRanges,
  setNoteDictationMarkPending,
  setNoteDictationPartial,
  startNoteDictation,
  stopNoteDictation,
  undoNoteDictationCleanup,
  unregisterNoteDictationCleanupRanges,
} from './cm-dictation.js';
import {
  extractDictationCleanupContext,
  selectLiveCleanupSlice,
  splitSpanIntoCleanupChunks,
  type DictationCleanupApiFn,
  type DictationCleanupEditorBridge,
} from './dictation-cleanup.js';
import { extractOutlineHeadings } from './outline.js';
import {
  NoteDictationSessionManager,
  type NoteDictationControllerLike,
  type NoteDictationEditorLike,
  type NoteDictationHostContext,
  type NoteDictationUiSnapshot,
} from './useNoteDictation.js';

interface CmHarness {
  view: EditorView;
  getState: () => EditorState;
  dispatch: (spec: TransactionSpec) => void;
  editorHandle: NoteDictationEditorLike;
  bridge: DictationCleanupEditorBridge;
}

function createCmHarness(initialDoc: string, cursorPos?: number): CmHarness {
  let state = EditorState.create({
    doc: initialDoc,
    selection: EditorSelection.cursor(cursorPos ?? initialDoc.length),
    extensions: [history(), noteDictationExtension()],
  });

  const view = {
    get state() {
      return state;
    },
    get composing() {
      return false;
    },
    get hasFocus() {
      return true;
    },
    dispatch(spec: TransactionSpec) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;

  const bridge: DictationCleanupEditorBridge = {
    getDocText: () => state.doc.toString(),
    getUncleanedSpans: () => getUncleanedDictatedSpans(state),
    getPendingSpans: () => getPendingDictatedSpans(state),
    registerCleanupRanges: (ranges) => registerNoteDictationCleanupRanges(view, ranges),
    unregisterCleanupRanges: (tokens) => unregisterNoteDictationCleanupRanges(view, tokens),
    applyCleanupReplacements: (replacements) =>
      applyNoteDictationCleanupReplacements(view, replacements),
    clearAllPendingMarks: () => clearAllNoteDictationPendingMarks(view),
  };

  const editorHandle: NoteDictationEditorLike = {
    startDictation: (anchor, opts) =>
      startNoteDictation(view, {
        ...(anchor !== undefined ? { anchor } : {}),
        ...(opts?.markPendingCleanup !== undefined
          ? { markPendingCleanup: opts.markPendingCleanup }
          : {}),
      }),
    stopDictation: () => stopNoteDictation(view),
    appendDictationDelta: (text) => insertNoteDictationDelta(view, text),
    appendDictationCommit: (text) => insertNoteDictationCommit(view, text),
    setDictationPartial: (text) => setNoteDictationPartial(view, text),
    setDictationMarkPending: (mark) => setNoteDictationMarkPending(view, mark),
    getDictationContextTail: (maxChars = 200) => {
      const len = state.doc.length;
      return state.doc.sliceString(Math.max(0, len - maxChars), len);
    },
    getDictationCleanupBridge: () => bridge,
    undoDictationCleanup: () => undoNoteDictationCleanup(view),
  };

  return {
    view,
    getState: () => state,
    dispatch: (spec) => {
      state = state.update(spec).state;
    },
    editorHandle,
    bridge,
  };
}

function collectPendingMarkRanges(
  state: EditorState,
  view: EditorView,
): Array<{ from: number; to: number; text: string }> {
  const providers = state.facet(EditorView.decorations);
  const ranges: Array<{ from: number; to: number; text: string }> = [];
  for (const provider of providers) {
    const decoSet: DecorationSet = typeof provider === 'function' ? provider(view) : provider;
    const cursor = decoSet.iter();
    while (cursor.value) {
      const cls = (cursor.value.spec as { class?: string }).class;
      if (cls === 'cm-note-dictation-pending') {
        ranges.push({
          from: cursor.from,
          to: cursor.to,
          text: state.doc.sliceString(cursor.from, cursor.to),
        });
      }
      cursor.next();
    }
  }
  return ranges;
}

function createSessionHarness(params: {
  initialDoc: string;
  cursorPos?: number;
  globalCleanupMode?: NoteDictationCleanupMode;
  vaultCleanupOverride?: VaultNoteDictationCleanupOverride;
  sessionCleanupOverride?: NoteDictationCleanupMode | null;
  cleanupApi: DictationCleanupApiFn;
  onStopFlush?: (opts: NoteDictationOptions) => void;
  cleanupTiming?: { pauseMs?: number; bufferTriggerChars?: number; hardMaxChars?: number };
}) {
  const cm = createCmHarness(params.initialDoc, params.cursorPos);
  const registry = new VoiceOwnershipRegistry();
  const uiHistory: NoteDictationUiSnapshot[] = [];
  let createdOpts: NoteDictationOptions | null = null;
  let notePath: string | null = 'notes/design.md';
  let vaultId = 'v-1';
  let globalCleanupMode = params.globalCleanupMode ?? 'off';
  let vaultCleanupOverride = params.vaultCleanupOverride ?? 'inherit';
  let sessionCleanupOverride = params.sessionCleanupOverride ?? null;

  const fakeController: NoteDictationControllerLike = {
    mode: 'live_stt_grpc',
    start: vi.fn(async () => {
      createdOpts?.onStatus?.('idle');
    }),
    stop: vi.fn(async () => {
      if (createdOpts && params.onStopFlush) {
        params.onStopFlush(createdOpts);
      }
      createdOpts?.onEnded?.('stopped');
    }),
  };

  const manager = new NoteDictationSessionManager({
    voiceRegistry: registry,
    unlockAudio: async () => true,
    createController: (opts) => {
      createdOpts = opts;
      return fakeController;
    },
    ...(params.cleanupTiming ? { cleanupTiming: params.cleanupTiming } : {}),
    onUiChange: (snap) => uiHistory.push(snap),
    getContext: (): NoteDictationHostContext => {
      const docText = cm.getState().doc.toString();
      return {
        endpoint: DEFAULT_HOST,
        vaultId,
        notePath,
        noteName: 'design.md',
        isEditable: true,
        isDesktop: true,
        mode: 'live',
        isSplitActive: false,
        config: {
          available: true,
          modelRowId: 'm-eou',
          modelLabel: 'Parakeet EOU',
          upstreamModelId: 'realtime_eou_120m-v1',
          mode: 'live_stt_grpc',
          transportLabel: 'Live Stream',
          multilingual: false,
          hasPunctuation: false,
          defaultLanguage: '',
        },
        language: '',
        selectedMicId: '',
        getDraft: () => docText,
        outlineHeadings: extractOutlineHeadings(docText),
        activeHeadingId: null,
        getEditor: () => cm.editorHandle,
        getTextarea: () => null,
        transcribeBatch: vi.fn(async () => ({ text: '' })),
        onDraftChange: vi.fn(),
        onSwitchToLiveMode: vi.fn(),
        globalCleanupMode,
        vaultCleanupOverride,
        sessionCleanupOverride,
        cleanupDictation: params.cleanupApi,
        vaultNoteNames: ['Kubernetes Runbook', 'Postgres Cluster'],
        vaultTags: ['infra/k8s'],
      };
    },
  });

  return {
    cm,
    manager,
    uiHistory,
    getControllerOpts: () => createdOpts!,
    setScope: (next: { vaultId?: string; notePath?: string | null }) => {
      if (next.vaultId !== undefined) vaultId = next.vaultId;
      if (next.notePath !== undefined) notePath = next.notePath;
    },
    setModes: (next: {
      global?: NoteDictationCleanupMode;
      vault?: VaultNoteDictationCleanupOverride;
      session?: NoteDictationCleanupMode | null;
    }) => {
      if (next.global !== undefined) globalCleanupMode = next.global;
      if (next.vault !== undefined) vaultCleanupOverride = next.vault;
      if (next.session !== undefined) sessionCleanupOverride = next.session;
    },
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('PA-319: pure chunking, live segment boundary, and context helpers', () => {
  it('chunks long sessions (> 4,000 chars) safely at paragraph/sentence/whitespace boundaries', () => {
    const para1 = `${'First paragraph sentence. '.repeat(90)}\n\n`; // ~2342 chars
    const para2 = `${'Second paragraph detail. '.repeat(110)}\n\n`; // ~2752 chars
    const para3 = 'Final short conclusion.';
    const doc = `# Header\n\n${para1}${para2}${para3}`;
    const spanStart = '# Header\n\n'.length;

    const chunks = splitSpanIntoCleanupChunks({ from: spanStart, to: doc.length }, doc, 4_000);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(4_000);
      expect(doc.slice(c.from, c.to)).toBe(c.text);
    }
    // Reassembling all chunks reproduces the exact span without gaps or overlaps.
    expect(chunks.map((c) => c.text).join('')).toBe(doc.slice(spanStart));
  });

  it('selects live cleanup slices at sentence/clause boundaries and handles unpunctuated speech at hardMax', () => {
    const shortDoc = 'hello world not long enough yet';
    expect(
      selectLiveCleanupSlice({ from: 0, to: shortDoc.length }, shortDoc, {
        forceAll: false,
        triggerChars: 200,
      }),
    ).toBeNull();

    const punctuated = `${'We reviewed the deployment plan for the service. '.repeat(4)}and now we are still speaking the next`;
    const cut = selectLiveCleanupSlice({ from: 0, to: punctuated.length }, punctuated, {
      forceAll: false,
      triggerChars: 200,
      hardMaxChars: 340,
    });
    expect(cut).not.toBeNull();
    expect(cut!.text.endsWith('. ')).toBe(true);
    expect(punctuated.slice(cut!.to)).toBe('and now we are still speaking the next');

    // Unpunctuated streaming output exceeding hardMax breaks cleanly on whitespace
    const unpunctuated = `${'alpha beta gamma delta epsilon '.repeat(14)}trailingword`;
    const hardCut = selectLiveCleanupSlice({ from: 0, to: unpunctuated.length }, unpunctuated, {
      forceAll: false,
      triggerChars: 200,
      hardMaxChars: 300,
    });
    expect(hardCut).not.toBeNull();
    expect(hardCut!.text.length).toBeLessThanOrEqual(300);
    expect(hardCut!.text.endsWith(' ')).toBe(true);
  });

  it('extracts bounded note context (title, nearest heading, <= 400 char preceding text, local wikilinks/terms)', () => {
    const longLead = 'x'.repeat(500);
    const doc = `# Architecture\n\nSee [[Kubernetes Runbook]] and [[ServiceMesh|Mesh]] #platform.\n\n## Rollout\n\n${longLead} `;
    const headings = extractOutlineHeadings(doc);
    const ctx = extractDictationCleanupContext({
      docText: doc,
      spanFrom: doc.length,
      noteTitle: 'Cluster Notes.md',
      headings,
      vaultNoteNames: ['Postgres Cluster.md'],
      vaultTags: ['infra/k8s'],
    });

    expect(ctx.noteTitle).toBe('Cluster Notes');
    expect(ctx.activeHeading).toBe('Rollout');
    expect(ctx.precedingText!.length).toBe(400);
    expect(ctx.localTerms).toContain('Kubernetes Runbook');
    expect(ctx.localTerms).toContain('ServiceMesh');
    expect(ctx.localTerms).toContain('Mesh');
    expect(ctx.localTerms).toContain('platform');
    expect(ctx.localTerms).toContain('Postgres Cluster');
  });
});

describe('PA-319: client dictation cleanup modes (off, on-stop, live) in CM6', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("'off' mode makes zero cleanup requests, allows manual one-off when vault allows, and blocks everything when vault locks 'off'", async () => {
    const cleanupApi = vi.fn<DictationCleanupApiFn>(async (_vaultId, body) => ({
      cleanedText: 'Hello world.',
      changed: body.text !== 'Hello world.',
      skippedReason: null,
      model: 'gpt-4o-mini',
      latencyMs: 42,
    }));

    const h = createSessionHarness({
      initialDoc: '# Notes\n\n',
      globalCleanupMode: 'off',
      vaultCleanupOverride: 'inherit',
      cleanupApi,
      onStopFlush: (opts) => opts.onDelta?.(' world'),
    });

    await h.manager.startNow();
    h.getControllerOpts().onDelta?.('hello');
    await h.manager.stop();

    expect(h.cm.getState().doc.toString()).toBe('# Notes\n\nhello world');
    expect(cleanupApi).not.toHaveBeenCalled();
    expect(h.manager.getSnapshot().canManualCleanup).toBe(true);

    // Explicit one-off "Clean up" button sends manual: true and supports single-step undo!
    await h.manager.triggerManualCleanup();
    expect(cleanupApi).toHaveBeenCalledTimes(1);
    expect(cleanupApi.mock.calls[0]![1]).toMatchObject({
      text: 'hello world',
      mode: 'manual',
      manual: true,
    });
    expect(h.cm.getState().doc.toString()).toBe('# Notes\n\nHello world.');
    expect(h.manager.getSnapshot().cleanupUndoNotice).toBe('Cleaned up dictation');

    h.manager.undoCleanup();
    expect(h.cm.getState().doc.toString()).toBe('# Notes\n\nhello world');
    expect(h.manager.getSnapshot().cleanupUndoNotice).toBeNull();

    // Now test vault lockdown 'off' overriding global 'live': zero requests & manual blocked!
    cleanupApi.mockClear();
    h.setModes({ global: 'live', vault: 'off', session: 'live' });
    await h.manager.startNow();
    h.getControllerOpts().onDelta?.('private raw speech');
    h.getControllerOpts().onEou?.();
    await h.manager.stop();
    expect(cleanupApi).not.toHaveBeenCalled();
    expect(h.manager.getSnapshot().canManualCleanup).toBe(false);
    await h.manager.triggerManualCleanup();
    expect(cleanupApi).not.toHaveBeenCalled();
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);
  });

  it("'on-stop' sends one cleanup call after Final, replaces in a single undoable CM6 transaction, and restores exact raw STT on undo()", async () => {
    const calls: NoteDictationCleanupRequest[] = [];
    const cleanupApi = vi.fn<DictationCleanupApiFn>(async (_vaultId, body) => {
      calls.push(body);
      return {
        cleanedText: 'Deploy kubectl to staging and verify pods.',
        changed: true,
        skippedReason: null,
        model: 'gpt-4o-mini',
        latencyMs: 55,
      };
    });

    const h = createSessionHarness({
      initialDoc: '# Runbook\n\n',
      globalCleanupMode: 'on-stop',
      vaultCleanupOverride: 'inherit',
      cleanupApi,
      onStopFlush: (opts) => {
        // Simulates `{ type: 'final' }` trailing delta arriving during stop()
        opts.onDelta?.(' and verify pods');
      },
    });

    await h.manager.startNow();
    h.getControllerOpts().onDelta?.('um deploy cube ctl');
    h.getControllerOpts().onDelta?.(' to staging');

    // Zero cleanup calls while still speaking in 'on-stop' mode
    expect(cleanupApi).not.toHaveBeenCalled();
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);

    await h.manager.stop();

    // Exactly ONE cleanup call sent AFTER Final flush included " and verify pods"
    expect(cleanupApi).toHaveBeenCalledTimes(1);
    expect(calls[0]!.text).toBe('um deploy cube ctl to staging and verify pods');
    expect(calls[0]!.mode).toBe('on-stop');
    expect(calls[0]!.sttHasPunctuation).toBe(false);
    expect(calls[0]!.context?.noteTitle).toBe('design');
    expect(calls[0]!.context?.activeHeading).toBe('Runbook');

    // Document replaced cleanly and subtle Undo toast displayed
    expect(h.cm.getState().doc.toString()).toBe(
      '# Runbook\n\nDeploy kubectl to staging and verify pods.',
    );
    expect(h.manager.getSnapshot().cleanupUndoNotice).toBe('Cleaned up dictation');

    // Single Cmd/Ctrl+Z (`undo(view)`) restores the EXACT raw STT text!
    expect(undo(h.cm.view)).toBe(true);
    expect(h.cm.getState().doc.toString()).toBe(
      '# Runbook\n\num deploy cube ctl to staging and verify pods',
    );
  });

  it("'on-stop' skips replacement if the user edited the span mid-flight, but still applies if the user edited elsewhere", async () => {
    let resolveCleanup!: (res: NoteDictationCleanupResponse) => void;
    const cleanupApi = vi.fn<DictationCleanupApiFn>(
      () =>
        new Promise((resolve) => {
          resolveCleanup = resolve;
        }),
    );

    // Case 1: User edits INSIDE the dictated span while cleanup is in flight -> DISCARDED!
    const hEditedInside = createSessionHarness({
      initialDoc: 'Intro\n\n',
      globalCleanupMode: 'on-stop',
      cleanupApi,
    });
    await hEditedInside.manager.startNow();
    hEditedInside.getControllerOpts().onDelta?.('um deploy cube ctl now');

    const stopPromise1 = hEditedInside.manager.stop();
    await flushMicrotasks();
    expect(cleanupApi).toHaveBeenCalledTimes(1);

    // User manually fixes "cube ctl" -> "helm" while request is in flight!
    const idx = hEditedInside.cm.getState().doc.toString().indexOf('cube ctl');
    hEditedInside.cm.dispatch({
      changes: { from: idx, to: idx + 'cube ctl'.length, insert: 'helm' },
    });

    resolveCleanup({
      cleanedText: 'Deploy kubectl now.',
      changed: true,
      skippedReason: null,
    });
    await stopPromise1;

    // User's manual edit is preserved; stale LLM cleanup was discarded!
    expect(hEditedInside.cm.getState().doc.toString()).toBe('Intro\n\num deploy helm now');
    expect(hEditedInside.manager.getSnapshot().cleanupUndoNotice).toBeNull();

    // Case 2: User edits OUTSIDE the span (in Intro header) mid-flight -> STILL APPLIES at shifted offsets!
    cleanupApi.mockClear();
    const hEditedOutside = createSessionHarness({
      initialDoc: 'Intro\n\n',
      globalCleanupMode: 'on-stop',
      cleanupApi,
    });
    await hEditedOutside.manager.startNow();
    hEditedOutside.getControllerOpts().onDelta?.('um deploy cube ctl now');

    const stopPromise2 = hEditedOutside.manager.stop();
    await flushMicrotasks();

    // User edits the heading above the span
    hEditedOutside.cm.dispatch({
      changes: { from: 0, to: 5, insert: 'Updated Intro' },
    });

    resolveCleanup({
      cleanedText: 'Deploy kubectl now.',
      changed: true,
      skippedReason: null,
    });
    await stopPromise2;

    expect(hEditedOutside.cm.getState().doc.toString()).toBe(
      'Updated Intro\n\nDeploy kubectl now.',
    );
    expect(hEditedOutside.manager.getSnapshot().cleanupUndoNotice).toBe('Cleaned up dictation');
  });

  it("'live' marks raw spans pending, triggers rolling cleanup on EOU / pause / buffer size, skips userEdited spans, clears pending marks, and flushes remaining tail on Stop", async () => {
    vi.useFakeTimers();

    const receivedTexts: string[] = [];
    const cleanupApi = vi.fn<DictationCleanupApiFn>(async (_vaultId, body) => {
      receivedTexts.push(body.text);
      const cleaned = body.text
        .replace(/^(\s*)um /i, '$1')
        .replace(/cube ctl/gi, 'kubectl')
        .replace(/(\S)(\s*)$/, '$1.$2');
      const leading = /^\s*/.exec(cleaned)?.[0] ?? '';
      const rest = cleaned.slice(leading.length);
      const capitalized = rest ? `${rest[0]!.toUpperCase()}${rest.slice(1)}` : rest;
      const finalText = `${leading}${capitalized}`;
      return {
        cleanedText: finalText,
        changed: finalText !== body.text,
        skippedReason: null,
        model: 'gpt-4o-mini',
        latencyMs: 30,
      };
    });

    const h = createSessionHarness({
      initialDoc: '# Live Notes\n\n',
      globalCleanupMode: 'off',
      vaultCleanupOverride: 'live', // per-vault 'live' override works even when global is 'off'!
      cleanupApi,
      cleanupTiming: {
        pauseMs: 2_500,
        bufferTriggerChars: 120,
        hardMaxChars: 200,
      },
      onStopFlush: (opts) => {
        opts.onDelta?.(' final tail');
      },
    });

    await h.manager.startNow();

    // 1. Raw delta lands immediately with pending-cleanup mark!
    h.getControllerOpts().onDelta?.('um deploy cube ctl');
    expect(h.cm.getState().doc.toString()).toBe('# Live Notes\n\num deploy cube ctl');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toEqual([
      { from: 14, to: 32, text: 'um deploy cube ctl' },
    ]);
    expect(cleanupApi).not.toHaveBeenCalled();

    // 2. EOU triggers immediate rolling cleanup -> applies in undoable tx & clears pending mark!
    h.getControllerOpts().onEou?.();
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(1);
    expect(receivedTexts[0]).toBe('um deploy cube ctl');
    expect(h.cm.getState().doc.toString()).toBe('# Live Notes\n\nDeploy kubectl.');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);

    // 3. Second utterance pauses for 2.5 s -> pause timer flushes it!
    h.getControllerOpts().onDelta?.(' check the pods');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toEqual([
      {
        from: '# Live Notes\n\nDeploy kubectl.'.length,
        to: '# Live Notes\n\nDeploy kubectl. check the pods'.length,
        text: ' check the pods',
      },
    ]);
    expect(cleanupApi).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_500);
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(2);
    expect(receivedTexts[1]).toBe(' check the pods');
    expect(h.cm.getState().doc.toString()).toBe('# Live Notes\n\nDeploy kubectl. Check the pods.');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);

    // 4. Buffer size threshold (> 120 chars with clause/sentence boundary) triggers rolling cleanup
    //    on ONLY the prefix up to the boundary, leaving trailing fragment pending!
    h.getControllerOpts().onDelta?.(
      ' we verified every replica in the cluster and confirmed zero lag across all primary shards, and then started',
    );
    h.getControllerOpts().onDelta?.(' monitoring latency');
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(3);
    expect(receivedTexts[2]).toContain('primary shards, ');
    expect(receivedTexts[2]).not.toContain('monitoring latency');
    // The trailing fragment after the comma remains marked pending!
    const remainingPending = collectPendingMarkRanges(h.cm.getState(), h.cm.view);
    expect(remainingPending).toHaveLength(1);
    expect(remainingPending[0]!.text).toContain('monitoring latency');

    // 5. User manually edits a word inside the pending trailing fragment -> marked userEdited
    //    and excluded from cleanup!
    const monIdx = h.cm.getState().doc.toString().indexOf('monitoring');
    h.cm.dispatch({
      changes: { from: monIdx, to: monIdx + 'monitoring'.length, insert: 'watching' },
    });
    const editedSpans = getDictatedSpans(h.cm.getState()).filter((s) => s.userEdited);
    expect(editedSpans).toHaveLength(1);
    expect(h.cm.getState().doc.sliceString(editedSpans[0]!.from, editedSpans[0]!.to)).toBe(
      'watching',
    );

    // 6. Stop flushes Final tail once, cleans only untouched pending spans, skips 'watching', and clears all pending marks!
    await h.manager.stop();
    await flushMicrotasks();

    expect(cleanupApi.mock.calls.every(([, req]) => !req.text.includes('watching'))).toBe(true);
    expect(h.cm.getState().doc.toString()).toContain('watching');
    expect(h.cm.getState().doc.toString()).toContain('Latency final tail.');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);
  });

  it("'live' strictly serializes requests and cancels/aborts cleanly on note switch", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: NoteDictationCleanupResponse) => void> = [];

    const cleanupApi = vi.fn<DictationCleanupApiFn>(async (_vaultId, _body, signal) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      if (signal) signals.push(signal);
      try {
        return await new Promise<NoteDictationCleanupResponse>((resolve, reject) => {
          resolvers.push(resolve);
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      } finally {
        inFlight -= 1;
      }
    });

    const h = createSessionHarness({
      initialDoc: '',
      globalCleanupMode: 'live',
      cleanupApi,
      cleanupTiming: { pauseMs: 0, bufferTriggerChars: 500 },
    });

    await h.manager.startNow();
    h.getControllerOpts().onDelta?.('first sentence');
    h.getControllerOpts().onEou?.();
    await flushMicrotasks();

    // Second EOU arrives while first request is still in flight -> queued, NOT concurrent!
    h.getControllerOpts().onDelta?.(' second sentence');
    h.getControllerOpts().onEou?.();
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);

    // Resolve first -> second starts immediately in sequence
    resolvers[0]!({ cleanedText: 'First sentence.', changed: true, skippedReason: null });
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(2);
    expect(maxConcurrent).toBe(1);
    expect(h.cm.getState().doc.toString()).toBe('First sentence. second sentence');

    // Switch notes while second cleanup is in flight -> immediately aborts signal & clears marks!
    h.setScope({ notePath: 'notes/other.md' });
    h.manager.onNoteOrVaultChanged();
    await flushMicrotasks();

    expect(signals[1]!.aborted).toBe(true);
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);
    // Document never mutated after note switch
    expect(h.cm.getState().doc.toString()).toBe('First sentence. second sentence');
  });

  it("'on-stop' chunks long sessions (> 4,000 chars) and applies all chunks in a single undoable CM6 transaction", async () => {
    const chunkCalls: string[] = [];
    const cleanupApi = vi.fn<DictationCleanupApiFn>(async (_vaultId, body) => {
      chunkCalls.push(body.text);
      return {
        cleanedText: body.text.replace(/cube ctl/g, 'kubectl'),
        changed: body.text.includes('cube ctl'),
        skippedReason: null,
        model: 'gpt-4o-mini',
        latencyMs: 40,
      };
    });

    const longRaw = `${'we ran cube ctl on the staging cluster and checked all logs. '.repeat(85)}`; // ~5,015 chars
    const h = createSessionHarness({
      initialDoc: '# Long Note\n\n',
      globalCleanupMode: 'on-stop',
      cleanupApi,
    });

    await h.manager.startNow();
    h.getControllerOpts().onDelta?.(longRaw);
    await h.manager.stop();

    // Split into >= 2 chunks, each <= 4,000 chars
    expect(chunkCalls.length).toBeGreaterThanOrEqual(2);
    for (const c of chunkCalls) {
      expect(c.length).toBeLessThanOrEqual(4_000);
    }

    // All occurrences cleaned across every chunk
    const cleanedDoc = h.cm.getState().doc.toString();
    expect(cleanedDoc).not.toContain('cube ctl');
    expect(cleanedDoc).toContain('kubectl');

    // ONE single undo(view) restores the ENTIRE original raw >4,000-char text!
    expect(undo(h.cm.view)).toBe(true);
    expect(h.cm.getState().doc.toString()).toBe(`# Long Note\n\n${longRaw}`);
  });

  it("'live' discards an in-flight segment response if the user manually edits any character in [from, to] while in flight", async () => {
    let resolveInFlight!: (res: NoteDictationCleanupResponse) => void;
    const cleanupApi = vi.fn<DictationCleanupApiFn>(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const h = createSessionHarness({
      initialDoc: '',
      globalCleanupMode: 'live',
      cleanupApi,
      cleanupTiming: { pauseMs: 0, bufferTriggerChars: 500 },
    });

    await h.manager.startNow();
    h.getControllerOpts().onDelta?.('deploy cube ctl to staging');
    h.getControllerOpts().onEou?.();
    await flushMicrotasks();

    expect(cleanupApi).toHaveBeenCalledTimes(1);

    // User manually edits "staging" -> "production" while live cleanup is in flight!
    const stIdx = h.cm.getState().doc.toString().indexOf('staging');
    h.cm.dispatch({
      changes: { from: stIdx, to: stIdx + 'staging'.length, insert: 'production' },
    });

    resolveInFlight({
      cleanedText: 'Deploy kubectl to staging.',
      changed: true,
      skippedReason: null,
    });
    await flushMicrotasks();

    // User's manual edit wins; stale in-flight cleanup was discarded and pending marks cleared!
    expect(h.cm.getState().doc.toString()).toBe('deploy cube ctl to production');
    expect(collectPendingMarkRanges(h.cm.getState(), h.cm.view)).toHaveLength(0);
  });
});
