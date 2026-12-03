import { describe, expect, it } from 'vitest';
import type { ExtensionMessage, WatchStatus } from './messages.js';
import { PageWatchController, type ExtensionRuntimeHost, type TabSummary } from './watch-lifecycle.js';

interface RecordedCalls {
  fetches: Array<{ url: string; method: string; auth?: string; body?: unknown }>;
  tabMessages: Array<{ tabId: number; message: ExtensionMessage }>;
  offscreenMessages: ExtensionMessage[];
  badges: Array<{ tabId: number; text: string; color?: string }>;
  offscreenCreated: number;
  offscreenClosed: number;
  statusUpdates: WatchStatus[];
}

function createFakeHost(opts: {
  fetchHandler?: (url: string, init?: RequestInit) => Promise<Response> | Response;
  tabs?: TabSummary[];
  initialStorage?: Record<string, unknown>;
} = {}): { host: ExtensionRuntimeHost; calls: RecordedCalls; storage: Map<string, unknown> } {
  const storage = new Map<string, unknown>(
    Object.entries({
      serverUrl: 'http://127.0.0.1:8787',
      paxToken: 'pax_testtoken1234567890abcdef',
      tokenPrefix: 'pax_testtoke',
      tokenLabel: 'Test Chrome',
      ...opts.initialStorage,
    }),
  );

  const calls: RecordedCalls = {
    fetches: [],
    tabMessages: [],
    offscreenMessages: [],
    badges: [],
    offscreenCreated: 0,
    offscreenClosed: 0,
    statusUpdates: [],
  };

  const tabs = opts.tabs ?? [{ id: 7, url: 'https://meet.example/call', title: 'Mock Interview' }];

  const defaultFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.fetches.push({ url, method, auth: headers['authorization'], body });

    if (opts.fetchHandler) {
      return opts.fetchHandler(url, init);
    }
    if (url.endsWith('/api/page-watch/watches') && method === 'POST') {
      return new Response(
        JSON.stringify({
          watch: {
            id: 'watch-1',
            chatId: 'chat-1',
            workspaceId: 'ws-1',
            preset: 'page-watch-interview-practice',
            status: 'active',
            tabId: 7,
            createdAt: 1000,
            lastDeltaAt: null,
            stoppedAt: null,
            deltaCount: 0,
            questionCount: 0,
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/audio') && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          watchId: 'watch-1',
          source: (body as { source?: string })?.source ?? 'tab-audio',
          speaker: (body as { speaker?: string })?.speaker ?? 'other',
          verdict: 'send',
          reason: 'passed',
          ingested: true,
          transcribeMs: 14,
          delta: {
            ok: true,
            watchId: 'watch-1',
            chatId: 'chat-1',
            baseline: false,
            extractedCount: 0,
            dispatchedCount: 1,
            deduplicatedCount: 0,
            questions: [],
            mode: 'single-call',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/stop') && method === 'POST') {
      return new Response(JSON.stringify({ watch: { id: 'watch-1', status: 'stopped' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const host: ExtensionRuntimeHost = {
    fetch: defaultFetch,
    now: () => 5000,
    storageGet: async (keys) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (storage.has(k)) out[k] = storage.get(k);
      }
      return out;
    },
    storageSet: async (items) => {
      for (const [k, v] of Object.entries(items)) storage.set(k, v);
    },
    storageRemove: async (keys) => {
      for (const k of keys) storage.delete(k);
    },
    broadcastStatus: (s) => calls.statusUpdates.push(s),
    queryActiveTab: async (explicitTabId) => {
      if (explicitTabId !== undefined) return tabs.find((t) => t.id === explicitTabId) ?? { id: explicitTabId };
      return tabs[0] ?? null;
    },
    injectContentScript: async () => {},
    sendTabMessage: async (tabId, message) => {
      calls.tabMessages.push({ tabId, message });
    },
    setBadge: async (tabId, text, color) => {
      calls.badges.push({ tabId, text, color });
    },
    getTabCaptureStreamId: async () => 'stream-id-123',
    ensureOffscreenDocument: async () => {
      calls.offscreenCreated++;
    },
    closeOffscreenDocument: async () => {
      calls.offscreenClosed++;
    },
    sendOffscreenMessage: async <T = unknown>(message: ExtensionMessage): Promise<T> => {
      calls.offscreenMessages.push(message);
      if (message.type === 'OFFSCREEN_START_AUDIO') {
        return { ok: true, micEnabled: message.includeMic === true } as T;
      }
      if (message.type === 'OFFSCREEN_SET_MIC') {
        return { ok: true, micEnabled: message.enabled } as T;
      }
      return { ok: true } as T;
    },
  };

  return { host, calls, storage };
}

describe('PageWatchController capture lifecycle & teardown invariants (PA-216)', () => {
  it('starts tab audio + mic with REC badge and uploads utterances to POST /api/page-watch/:id/audio with speaker tags', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    const started = await ctrl.startTabAudio({ includeMic: true });
    expect(started.ok).toBe(true);
    expect(started.watchId).toBe('watch-1');

    const st = await ctrl.getStatus();
    expect(st.watchingTabId).toBe(7);
    expect(st.audioTabId).toBe(7);
    expect(st.micEnabled).toBe(true);
    expect(calls.badges.at(-1)).toEqual({ tabId: 7, text: 'REC', color: '#dc2626' });

    // Tab audio utterance -> source='tab-audio', speaker='other'
    const tabRes = await ctrl.handleAudioUtterance({
      source: 'tab-audio',
      speaker: 'other',
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1000,
      voicedMs: 800,
      speechEndedAtMs: 4950,
    });
    expect(tabRes.ok).toBe(true);

    // Mic utterance -> source='mic', speaker='user'
    const micRes = await ctrl.handleAudioUtterance({
      source: 'mic',
      speaker: 'user',
      audioBase64: 'BBBB',
      pcmBytes: 2400,
      durationMs: 900,
      voicedMs: 700,
      speechEndedAtMs: 4960,
    });
    expect(micRes.ok).toBe(true);

    const audioFetches = calls.fetches.filter((f) => f.url.endsWith('/api/page-watch/watch-1/audio'));
    expect(audioFetches).toHaveLength(2);
    expect(audioFetches[0]?.auth).toBe('Bearer pax_testtoken1234567890abcdef');
    expect((audioFetches[0]?.body as { source: string; speaker: string }).source).toBe('tab-audio');
    expect((audioFetches[0]?.body as { source: string; speaker: string }).speaker).toBe('other');
    expect((audioFetches[1]?.body as { source: string; speaker: string }).source).toBe('mic');
    expect((audioFetches[1]?.body as { source: string; speaker: string }).speaker).toBe('user');
  });

  it('ends tab audio + mic capture and closes offscreen document when Stop Watch is called', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    await ctrl.startTabAudio({ includeMic: true });
    expect((await ctrl.getStatus()).audioTabId).toBe(7);
    expect((await ctrl.getStatus()).micEnabled).toBe(true);

    await ctrl.stopWatch();

    const after = await ctrl.getStatus();
    expect(after.watchingTabId).toBeNull();
    expect(after.audioTabId).toBeNull();
    expect(after.micEnabled).toBe(false);
    expect(after.watchId).toBeNull();
    expect(calls.offscreenMessages.some((m) => m.type === 'OFFSCREEN_STOP_AUDIO')).toBe(true);
    expect(calls.offscreenClosed).toBeGreaterThanOrEqual(1);
    expect(calls.tabMessages.some((m) => m.tabId === 7 && m.message.type === 'CONTENT_STOP_WATCH')).toBe(true);
    expect(calls.badges.at(-1)).toEqual({ tabId: 7, text: '', color: undefined });
  });

  it('ends capture and closes offscreen document when the watched/captured tab is closed', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    await ctrl.startTabAudio({ includeMic: true });
    await ctrl.handleTabRemoved(7);

    const after = await ctrl.getStatus();
    expect(after.watchingTabId).toBeNull();
    expect(after.audioTabId).toBeNull();
    expect(after.micEnabled).toBe(false);
    expect(calls.offscreenMessages.some((m) => m.type === 'OFFSCREEN_STOP_AUDIO')).toBe(true);
    expect(calls.offscreenClosed).toBeGreaterThanOrEqual(1);
  });

  it('immediately ends capture, closes offscreen document, and clears token when the pax_ token is revoked (401)', async () => {
    let revoked = false;
    const { host, calls, storage } = createFakeHost({
      fetchHandler: async (url, init) => {
        if (url.endsWith('/api/page-watch/watches') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              watch: {
                id: 'watch-1',
                chatId: 'chat-1',
                workspaceId: 'ws-1',
                preset: 'page-watch-interview-practice',
                status: 'active',
                tabId: 7,
                createdAt: 1000,
                lastDeltaAt: null,
                stoppedAt: null,
                deltaCount: 0,
                questionCount: 0,
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (revoked) {
          return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Revoked' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const ctrl = new PageWatchController(host);

    await ctrl.startTabAudio({ includeMic: true });
    expect((await ctrl.getStatus()).audioTabId).toBe(7);

    // Server revokes the pax_ token; the very next audio upload gets 401
    revoked = true;
    const uploadRes = await ctrl.handleAudioUtterance({
      source: 'tab-audio',
      speaker: 'other',
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1000,
      voicedMs: 800,
      speechEndedAtMs: 4950,
    });
    expect(uploadRes.ok).toBe(false);

    const after = await ctrl.getStatus();
    expect(after.paired).toBe(false);
    expect(after.watchingTabId).toBeNull();
    expect(after.audioTabId).toBeNull();
    expect(after.micEnabled).toBe(false);
    expect(after.watchId).toBeNull();
    expect(storage.has('paxToken')).toBe(false);
    expect(calls.offscreenMessages.some((m) => m.type === 'OFFSCREEN_STOP_AUDIO')).toBe(true);
    expect(calls.offscreenClosed).toBeGreaterThanOrEqual(1);
    expect(calls.tabMessages.some((m) => m.tabId === 7 && m.message.type === 'CONTENT_STOP_WATCH')).toBe(true);
    expect(calls.badges.at(-1)).toEqual({ tabId: 7, text: '', color: undefined });
  });
});

describe('PageWatchController Phase 3: multi-tab, region picker, manual selection & pin/dismiss (PA-217)', () => {
  it('supports adding a second tab into the same watch, re-baselining both, keeping remaining tab on single tab close, and full teardown on Stop Watch', async () => {
    const injectedTabs: number[] = [];
    const { host, calls } = createFakeHost({
      tabs: [
        { id: 7, url: 'https://chat.example/room', title: 'Chat Tab' },
        { id: 8, url: 'https://pad.example/code', title: 'CoderPad Tab' },
      ],
    });
    host.injectContentScript = async (tabId) => {
      injectedTabs.push(tabId);
    };
    const ctrl = new PageWatchController(host);

    const started = await ctrl.startWatch({ tabId: 7 });
    expect(started.ok).toBe(true);
    const added = await ctrl.addTabToWatch({ tabId: 8 });
    expect(added.ok).toBe(true);
    expect(injectedTabs).toEqual([7, 8]);

    const st = await ctrl.getStatus();
    expect(st.watchedTabs.map((t) => t.tabId)).toEqual([7, 8]);
    expect(calls.badges.some((b) => b.tabId === 7 && b.text === 'ON')).toBe(true);
    expect(calls.badges.some((b) => b.tabId === 8 && b.text === 'ON')).toBe(true);

    // Re-baseline reaches both watched tabs
    await ctrl.rebaselineWatch();
    expect(calls.tabMessages.some((m) => m.tabId === 7 && m.message.type === 'CONTENT_REBASELINE')).toBe(true);
    expect(calls.tabMessages.some((m) => m.tabId === 8 && m.message.type === 'CONTENT_REBASELINE')).toBe(true);

    // Region picker selects and clears per-tab region
    const pickStart = await ctrl.startRegionPicker(7);
    expect(pickStart.ok).toBe(true);
    expect(calls.tabMessages.some((m) => m.tabId === 7 && m.message.type === 'CONTENT_START_REGION_PICKER')).toBe(true);
    ctrl.handleRegionSelected(7, 'section#feed');
    expect((await ctrl.getStatus()).watchedTabs.find((t) => t.tabId === 7)?.regionLabel).toBe('section#feed');
    await ctrl.clearRegion(7);
    expect((await ctrl.getStatus()).watchedTabs.find((t) => t.tabId === 7)?.regionLabel).toBeNull();

    // Closing tab 8 removes only tab 8 while keeping tab 7 watching the same watch
    await ctrl.handleTabRemoved(8);
    const afterClose8 = await ctrl.getStatus();
    expect(afterClose8.watchId).toBe('watch-1');
    expect(afterClose8.watchedTabs.map((t) => t.tabId)).toEqual([7]);

    // Closing the last remaining tab (tab 7) stops the whole watch
    await ctrl.handleTabRemoved(7);
    const afterClose7 = await ctrl.getStatus();
    expect(afterClose7.watchId).toBeNull();
    expect(afterClose7.watchedTabs).toEqual([]);
  });

  it('submits manual "Answer this" selections and supports pinning/dismissing questions', async () => {
    const { host, calls } = createFakeHost({
      fetchHandler: async (url, init) => {
        if (url.endsWith('/api/page-watch/watches') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              watch: {
                id: 'watch-1',
                chatId: 'chat-1',
                workspaceId: 'ws-1',
                preset: 'page-watch-interview-practice',
                status: 'active',
                tabId: 7,
                tabIds: [7],
                createdAt: 1000,
                lastDeltaAt: null,
                stoppedAt: null,
                deltaCount: 0,
                questionCount: 0,
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/questions/manual') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              watchId: 'watch-1',
              chatId: 'chat-1',
              question: {
                id: 'pwq_manual1',
                text: 'What is Raft log compaction?',
                source: 'manual',
                tabId: 7,
                tabLabel: 'Tab #7 · Mock Interview',
                state: 'active',
                pinned: false,
                dismissed: false,
                createdAt: 5000,
                updatedAt: 5000,
              },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/questions/pwq_manual1/pin') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              watchId: 'watch-1',
              questionId: 'pwq_manual1',
              state: 'pinned',
              pinned: true,
              dismissed: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/questions/pwq_manual1/dismiss') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              ok: true,
              watchId: 'watch-1',
              questionId: 'pwq_manual1',
              state: 'dismissed',
              pinned: false,
              dismissed: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    host.readTabSelection = async () => 'What is Raft log compaction?';
    const ctrl = new PageWatchController(host);

    const ans = await ctrl.answerSelection({});
    expect(ans.ok).toBe(true);
    expect(ans.watchId).toBe('watch-1');
    expect((await ctrl.getStatus()).trackedQuestions).toHaveLength(1);
    expect(calls.fetches.some((f) => f.url.endsWith('/api/page-watch/watches/watch-1/questions/manual'))).toBe(true);

    // Pin updates tracked question state
    expect((await ctrl.pinQuestion('pwq_manual1', true)).ok).toBe(true);
    expect((await ctrl.getStatus()).trackedQuestions[0]?.pinned).toBe(true);

    // Dismiss removes from trackedQuestions and increments dismissedQuestionCount
    expect((await ctrl.dismissQuestion('pwq_manual1')).ok).toBe(true);
    const afterDismiss = await ctrl.getStatus();
    expect(afterDismiss.trackedQuestions).toHaveLength(0);
    expect(afterDismiss.dismissedQuestionCount).toBe(1);
  });
});
