import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptCompletionRequest, PromptCompletionResponse } from '@pocketagent/protocol';
import {
  extractConversationTailForAutocomplete,
  extractLastAssistantReply,
  getCachedAutocompleteContextLevel,
  getCachedAutocompleteModelId,
  loadAutocompleteModelId,
  MODEL_COMPLETION_DEBOUNCE_MS,
  ModelCompletionController,
  resetAutocompleteModelCache,
  resolveStillContinuingModelSuffix,
  setCachedAutocompleteContextLevel,
  setCachedAutocompleteModelId,
  subscribeAutocompleteContextLevelChanged,
  subscribeAutocompleteModelChanged,
  WARMUP_COOLDOWN_MS,
  type PendingModelCompletion,
} from './prompt-autocomplete.js';

describe('prompt-autocomplete client helpers & controller (PA-244)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetAutocompleteModelCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAutocompleteModelCache();
  });

  it('extracts and truncates the last assistant reply from transcript items', () => {
    expect(extractLastAssistantReply([])).toBeNull();
    expect(
      extractLastAssistantReply([
        { type: 'text', key: '1', role: 'user', text: 'hello', streaming: false },
        { type: 'text', key: '2', role: 'assistant', text: 'first reply', streaming: false },
        { type: 'text', key: '3', role: 'assistant', text: 'second reply', streaming: false },
      ]),
    ).toBe('second reply');

    const longReply = 'A'.repeat(200) + 'TAIL_MARKER_END';
    const truncated = extractLastAssistantReply(
      [{ type: 'text', key: '1', role: 'assistant', text: longReply, streaming: false }],
      50,
    );
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(50);
    expect(truncated!.endsWith('TAIL_MARKER_END')).toBe(true);
  });

  it('validates whether a model completion still continues currentText and discards stale ones', () => {
    const candidate: PendingModelCompletion = {
      baseText: 'check the ',
      remainder: 'database pool status',
    };
    expect(resolveStillContinuingModelSuffix('check the ', candidate)).toBe('database pool status');
    expect(resolveStillContinuingModelSuffix('check the data', candidate)).toBe('base pool status');
    // Stale / diverged text -> null
    expect(resolveStillContinuingModelSuffix('check the server', candidate)).toBeNull();
    // Backspaced shorter than baseText -> null
    expect(resolveStillContinuingModelSuffix('check ', candidate)).toBeNull();
    // Already fully typed -> null
    expect(resolveStillContinuingModelSuffix('check the database pool status', candidate)).toBeNull();
  });

  it('caches autocompleteModelId per host and notifies subscribers on change', async () => {
    const getPlannerSettings = vi.fn(async () => ({
      autocompleteModelId: 'model-1',
    })) as unknown as Parameters<typeof loadAutocompleteModelId>[0]['getPlannerSettings'];

    const changes: Array<[string, string | null]> = [];
    const unsub = subscribeAutocompleteModelChanged((hostId, modelId) => {
      changes.push([hostId, modelId]);
    });

    const loaded = await loadAutocompleteModelId({ getPlannerSettings }, 'local');
    expect(loaded).toBe('model-1');
    expect(getCachedAutocompleteModelId('local')).toBe('model-1');
    // Second call hits cache with zero extra requests
    expect(await loadAutocompleteModelId({ getPlannerSettings }, 'local')).toBe('model-1');
    expect(getPlannerSettings).toHaveBeenCalledTimes(1);

    setCachedAutocompleteModelId('local', null);
    expect(getCachedAutocompleteModelId('local')).toBeNull();
    expect(changes).toEqual([
      ['local', 'model-1'],
      ['local', null],
    ]);
    unsub();
  });

  it('makes zero requests on focus warm-up when disabled/unset and enforces cooldown when enabled', async () => {
    let now = 100_000;
    const controller = new ModelCompletionController(() => now);
    const completePrompt = vi.fn(
      async (
        _body: PromptCompletionRequest,
        _signal?: AbortSignal,
      ): Promise<PromptCompletionResponse> => ({
        completion: '',
        latencyMs: 42,
        wireMode: 'completions',
      }),
    );

    // Unset -> never calls completePrompt
    expect(
      controller.triggerWarmup({
        enabled: false,
        disabled: false,
        scope: 'planner',
        lastAssistantReply: null,
        completePrompt,
      }),
    ).toBe(false);
    expect(completePrompt).not.toHaveBeenCalled();

    // Enabled -> fires once
    expect(
      controller.triggerWarmup({
        enabled: true,
        disabled: false,
        scope: 'planner',
        lastAssistantReply: 'Done.',
        completePrompt,
      }),
    ).toBe(true);
    expect(completePrompt).toHaveBeenCalledTimes(1);
    expect(completePrompt.mock.calls[0]?.[0]).toMatchObject({
      text: '',
      scope: 'planner',
      lastAssistantReply: 'Done.',
      warmup: true,
    });

    // Immediate re-focus within cooldown is ignored
    expect(
      controller.triggerWarmup({
        enabled: true,
        disabled: false,
        scope: 'planner',
        lastAssistantReply: null,
        completePrompt,
      }),
    ).toBe(false);
    expect(completePrompt).toHaveBeenCalledTimes(1);

    // After cooldown expires (and previous request settled) -> fires again
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    now += WARMUP_COOLDOWN_MS + 1;
    expect(
      controller.triggerWarmup({
        enabled: true,
        disabled: false,
        scope: 'planner',
        lastAssistantReply: null,
        completePrompt,
      }),
    ).toBe(true);
    expect(completePrompt).toHaveBeenCalledTimes(2);
  });

  it('debounces ~300ms, aborts in-flight request on next keystroke, keeps at most 1 in flight, and discards stale answers', async () => {
    const controller = new ModelCompletionController();
    const signals: AbortSignal[] = [];
    const resolvers: Array<(res: PromptCompletionResponse) => void> = [];
    const received: PendingModelCompletion[] = [];

    const completePrompt = vi.fn(
      (_body: PromptCompletionRequest, signal?: AbortSignal) =>
        new Promise<PromptCompletionResponse>((resolve) => {
          if (signal) signals.push(signal);
          resolvers.push(resolve);
        }),
    );

    // 1. User types "check the " -> debounce timer waits 300ms
    controller.setLatestText('check the ');
    controller.scheduleCompletion({
      text: 'check the ',
      debounceMs: MODEL_COMPLETION_DEBOUNCE_MS,
      scope: 'planner',
      lastAssistantReply: 'All green.',
      completePrompt,
      onResult: (c) => received.push(c),
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(completePrompt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(completePrompt).toHaveBeenCalledTimes(1);
    expect(controller.inFlightCount).toBe(1);
    expect(signals[0]?.aborted).toBe(false);

    // 2. Next keystroke arrives before response -> immediately aborts request #1
    controller.cancel();
    expect(signals[0]?.aborted).toBe(true);
    expect(controller.inFlightCount).toBe(0);

    // 3. Even if request #1 resolves late anyway (stale answer), it is discarded
    controller.setLatestText('check the server ');
    resolvers[0]!({ completion: 'database logs', latencyMs: 120, wireMode: 'completions' });
    await Promise.resolve();
    expect(received).toHaveLength(0);

    // 4. Fresh pause fires request #2, and a matching answer lands cleanly
    controller.scheduleCompletion({
      text: 'check the server ',
      debounceMs: MODEL_COMPLETION_DEBOUNCE_MS,
      scope: 'planner',
      lastAssistantReply: 'All green.',
      completePrompt,
      onResult: (c) => received.push(c),
    });
    await vi.advanceTimersByTimeAsync(MODEL_COMPLETION_DEBOUNCE_MS);
    expect(completePrompt).toHaveBeenCalledTimes(2);
    expect(controller.inFlightCount).toBe(1);

    // User kept typing into the predicted prefix ("he") before resolution -> still continues!
    controller.setLatestText('check the server he');
    resolvers[1]!({
      completion: 'health metrics now',
      latencyMs: 85,
      wireMode: 'completions',
      requestId: 'req-42',
      modelId: 'model-row-1',
    });
    await Promise.resolve();
    expect(received).toEqual([
      {
        baseText: 'check the server ',
        remainder: 'health metrics now',
        requestId: 'req-42',
        modelId: 'model-row-1',
        wireMode: 'completions',
        latencyMs: 85,
      },
    ]);
    expect(controller.inFlightCount).toBe(0);
  });

  it('aborts a lingering warm-up when a completion fires so at most 1 request is in flight', async () => {
    const controller = new ModelCompletionController(() => 50_000);
    const signals: AbortSignal[] = [];

    const completePrompt = vi.fn(
      (_body: PromptCompletionRequest, signal?: AbortSignal) =>
        new Promise<PromptCompletionResponse>(() => {
          if (signal) signals.push(signal);
        }),
    );

    controller.triggerWarmup({
      enabled: true,
      disabled: false,
      scope: 'planner',
      lastAssistantReply: null,
      completePrompt,
    });
    expect(controller.inFlightCount).toBe(1);
    expect(signals[0]?.aborted).toBe(false);

    controller.setLatestText('deploy the ');
    controller.scheduleCompletion({
      text: 'deploy the ',
      debounceMs: 300,
      scope: 'planner',
      lastAssistantReply: null,
      completePrompt,
      onResult: () => {},
    });
    await vi.advanceTimersByTimeAsync(300);

    // Warm-up was aborted before starting the completion request
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(controller.inFlightCount).toBe(1);
  });

  it('PA-247: caches autocompleteContextLevel, extracts last-turn tail without tool results, and sends rich fields only in rich mode', async () => {
    const levelChanges: Array<[string, string]> = [];
    const unsub = subscribeAutocompleteContextLevelChanged((hostId, lvl) => {
      levelChanges.push([hostId, lvl]);
    });
    expect(getCachedAutocompleteContextLevel('local')).toBe('basic');
    setCachedAutocompleteContextLevel('local', 'rich');
    expect(getCachedAutocompleteContextLevel('local')).toBe('rich');
    expect(levelChanges).toEqual([['local', 'rich']]);
    unsub();

    // Extract last 2 user prompts + last-turn touched files (ignoring earlier turns & tool results).
    const tail = extractConversationTailForAutocomplete(
      [
        { type: 'text', key: 'u1', role: 'user', text: 'Old first prompt', streaming: false },
        {
          type: 'tool',
          key: 't0',
          toolUseId: 't0',
          name: 'Edit',
          summary: 'Edit old.ts',
          filePath: '/repo/src/old.ts',
          input: { file_path: '/repo/src/old.ts' },
          result: 'OLD_SECRET_TOOL_RESULT',
          resultTruncated: false,
          isError: false,
          awaitingApproval: false,
          denied: false,
        },
        { type: 'text', key: 'u2', role: 'user', text: 'Second user prompt', streaming: false },
        { type: 'text', key: 'a2', role: 'assistant', text: 'Reply 2', streaming: false },
        { type: 'text', key: 'u3', role: 'user', text: 'Latest user prompt', streaming: false },
        {
          type: 'tool',
          key: 't1',
          toolUseId: 't1',
          name: 'Edit',
          summary: 'Edit PromptBox.tsx',
          filePath: '/repo/apps/web/src/components/PromptBox.tsx',
          input: {
            file_path: '/repo/apps/web/src/components/PromptBox.tsx',
            old_string: 'SECRET_STRING_NEVER_EXTRACT',
          },
          result: 'RAW_TOOL_OUTPUT_SECRET=1234',
          resultTruncated: false,
          isError: false,
          awaitingApproval: false,
          denied: false,
        },
      ],
      '/repo',
    );
    expect(tail).toEqual({
      recentUserPrompts: ['Second user prompt', 'Latest user prompt'],
      touchedFiles: ['apps/web/src/components/PromptBox.tsx'],
    });

    // Controller never sends client-chosen contextLevel, omits rich-only fields in basic mode,
    // and syncs stale cache + attributes candidate.contextLevel strictly from the server response.
    const seenBodies: PromptCompletionRequest[] = [];
    let serverLevel: 'basic' | 'rich' = 'basic';
    const completePrompt = vi.fn(async (body: PromptCompletionRequest) => {
      seenBodies.push(body);
      return {
        completion: body.warmup ? '' : 'ptBox.tsx tests',
        latencyMs: 42,
        wireMode: 'completions' as const,
        requestId: body.warmup ? null : 'req-1',
        modelId: 'm1',
        contextLevel: serverLevel,
      };
    });

    const controller = new ModelCompletionController(() => 50_000);
    controller.setLatestText('fix Prom');
    controller.scheduleCompletion({
      text: 'fix Prom',
      debounceMs: 100,
      scope: 'code:/repo',
      sessionId: 'sess-1',
      lastAssistantReply: 'Done',
      recentUserPrompts: tail.recentUserPrompts,
      touchedFiles: tail.touchedFiles,
      contextLevel: 'basic',
      completePrompt,
      onResult: () => {},
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(seenBodies[0]).not.toHaveProperty('contextLevel');
    expect(seenBodies[0]).not.toHaveProperty('touchedFiles');
    expect(seenBodies[0]).not.toHaveProperty('recentUserPrompts');
    expect(seenBodies[0]).not.toHaveProperty('sessionId');

    // Stale tab still has 'rich' cached, but operator switched server back to 'basic':
    // response's authoritative contextLevel ('basic') wins for metrics AND syncs the tab cache.
    const syncedLevels: string[] = [];
    const results: PendingModelCompletion[] = [];
    serverLevel = 'basic';
    controller.scheduleCompletion({
      text: 'fix Prom',
      debounceMs: 100,
      scope: 'code:/repo',
      sessionId: 'sess-1',
      lastAssistantReply: 'Done',
      recentUserPrompts: tail.recentUserPrompts,
      touchedFiles: tail.touchedFiles,
      contextLevel: 'rich',
      onContextLevel: (lvl) => syncedLevels.push(lvl),
      completePrompt,
      onResult: (r) => results.push(r),
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(seenBodies[1]).not.toHaveProperty('contextLevel');
    expect(seenBodies[1]).toMatchObject({
      sessionId: 'sess-1',
      recentUserPrompts: ['Second user prompt', 'Latest user prompt'],
      touchedFiles: ['apps/web/src/components/PromptBox.tsx'],
    });
    expect(results[0]?.contextLevel).toBe('basic');
    expect(syncedLevels).toEqual(['basic']);

    // Warmup also refreshes stale per-tab cache from server's authoritative response.
    serverLevel = 'rich';
    const warmupSynced: string[] = [];
    controller.triggerWarmup({
      enabled: true,
      disabled: false,
      scope: 'code:/repo',
      lastAssistantReply: 'Done',
      contextLevel: 'basic',
      onContextLevel: (lvl) => warmupSynced.push(lvl),
      completePrompt,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(seenBodies[2]).not.toHaveProperty('contextLevel');
    expect(warmupSynced).toEqual(['rich']);
  });
});
