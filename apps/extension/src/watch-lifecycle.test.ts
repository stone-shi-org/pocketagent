import type { PageDelta } from '@pocketagent/protocol';
import { describe, expect, it } from 'vitest';
import type { ExtensionMessage, WatchStatus } from './messages.js';
import {
  PageWatchController,
  WATCH_SESSION_STORAGE_KEY,
  type ExtensionRuntimeHost,
  type TabSummary,
} from './watch-lifecycle.js';

interface RecordedCalls {
  fetches: Array<{ url: string; method: string; auth?: string; body?: unknown }>;
  injectedTabs: number[];
  tabMessages: Array<{ tabId: number; message: ExtensionMessage; frameId?: number }>;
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
  storage?: Map<string, unknown>;
  sessionStorage?: Map<string, unknown>;
  injectContentScript?: (tabId: number) => Promise<void>;
  sendTabMessageHandler?: (
    tabId: number,
    message: ExtensionMessage,
    options?: { frameId?: number },
  ) => Promise<unknown> | unknown;
  hasOffscreenDocument?: () => Promise<boolean>;
  offscreenMessageHandler?: (message: ExtensionMessage) => Promise<unknown> | unknown;
} = {}): {
  host: ExtensionRuntimeHost;
  calls: RecordedCalls;
  storage: Map<string, unknown>;
  sessionStorage: Map<string, unknown>;
} {
  const storage =
    opts.storage ??
    new Map<string, unknown>(
      Object.entries({
        serverUrl: 'http://127.0.0.1:8787',
        paxToken: 'pax_testtoken1234567890abcdef',
        tokenPrefix: 'pax_testtoke',
        tokenLabel: 'Test Chrome',
        ...opts.initialStorage,
      }),
    );
  const sessionStorage = opts.sessionStorage ?? new Map<string, unknown>();

  const calls: RecordedCalls = {
    fetches: [],
    injectedTabs: [],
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
    sessionStorageGet: async (keys) => {
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (sessionStorage.has(k)) out[k] = sessionStorage.get(k);
      }
      return out;
    },
    sessionStorageSet: async (items) => {
      for (const [k, v] of Object.entries(items)) sessionStorage.set(k, v);
    },
    sessionStorageRemove: async (keys) => {
      for (const k of keys) sessionStorage.delete(k);
    },
    broadcastStatus: (s) => calls.statusUpdates.push(s),
    queryActiveTab: async (explicitTabId) => {
      if (explicitTabId !== undefined) return tabs.find((t) => t.id === explicitTabId) ?? { id: explicitTabId };
      return tabs[0] ?? null;
    },
    injectContentScript: async (tabId) => {
      calls.injectedTabs.push(tabId);
      if (opts.injectContentScript) {
        await opts.injectContentScript(tabId);
      }
    },
    sendTabMessage: async <T = unknown>(
      tabId: number,
      message: ExtensionMessage,
      options?: { frameId?: number },
    ): Promise<T> => {
      calls.tabMessages.push({
        tabId,
        message,
        ...(options?.frameId !== undefined ? { frameId: options.frameId } : {}),
      });
      if (opts.sendTabMessageHandler) {
        return (await opts.sendTabMessageHandler(tabId, message, options)) as T;
      }
      return undefined as T;
    },
    setBadge: async (tabId, text, color) => {
      calls.badges.push({ tabId, text, color });
    },
    getTabCaptureStreamId: async () => 'stream-id-123',
    ...(opts.hasOffscreenDocument ? { hasOffscreenDocument: opts.hasOffscreenDocument } : {}),
    ensureOffscreenDocument: async () => {
      calls.offscreenCreated++;
    },
    closeOffscreenDocument: async () => {
      calls.offscreenClosed++;
    },
    sendOffscreenMessage: async <T = unknown>(message: ExtensionMessage): Promise<T> => {
      calls.offscreenMessages.push(message);
      if (opts.offscreenMessageHandler) {
        return (await opts.offscreenMessageHandler(message)) as T;
      }
      if (message.type === 'OFFSCREEN_START_AUDIO') {
        return { ok: true, micEnabled: message.includeMic === true } as T;
      }
      if (message.type === 'OFFSCREEN_SET_MIC') {
        return { ok: true, micEnabled: message.enabled } as T;
      }
      return { ok: true } as T;
    },
  };

  return { host, calls, storage, sessionStorage };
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
    await ctrl.handleRegionSelected(7, 'section#feed', 'section#feed');
    expect((await ctrl.getStatus()).watchedTabs.find((t) => t.tabId === 7)?.regionLabel).toBe('section#feed');
    expect(
      calls.tabMessages.some(
        (m) =>
          m.tabId === 7 &&
          m.message.type === 'CONTENT_SET_REGION_STATE' &&
          m.message.active === true,
      ),
    ).toBe(true);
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

function samplePageDelta(overrides: Partial<PageDelta> = {}): PageDelta {
  return {
    tabId: 7,
    url: 'https://meet.example/call',
    title: 'Mock Interview',
    source: 'dom',
    seq: 1,
    capturedAt: 5000,
    added: [{ key: 'p-1', tag: 'p', text: 'Explain consistent hashing and virtual nodes.' }],
    updated: [],
    removedKeys: [],
    diagnostics: {
      totalBlocks: 1,
      deltaBytes: 96,
      canvasDetected: false,
      virtualizedDetected: false,
      redactedCount: 0,
    },
    ...overrides,
  };
}

describe('PageWatchController MV3 service-worker persistence & navigation (PA-215)', () => {
  it('rehydrates watch state after a simulated service-worker restart and forwards deltas without dropping them', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();

    const deltaResponse = () =>
      new Response(
        JSON.stringify({
          ok: true,
          watchId: 'watch-1',
          chatId: 'chat-1',
          baseline: false,
          extractedCount: 1,
          dispatchedCount: 1,
          deduplicatedCount: 0,
          questions: [
            {
              id: 'q1',
              text: 'Explain consistent hashing',
              sourceRefs: ['p-1'],
              confidence: 0.95,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const first = createFakeHost({
      storage: sharedLocal,
      sessionStorage: sharedSession,
      tabs: [
        { id: 7, url: 'https://meet.example/call', title: 'Mock Interview' },
        { id: 8, url: 'https://pad.example/code', title: 'CoderPad' },
      ],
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
        if (url.endsWith('/deltas') && init?.method === 'POST') {
          return deltaResponse();
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const ctrl1 = new PageWatchController(first.host);
    await ctrl1.startTabAudio({ tabId: 7, includeMic: true });
    await ctrl1.addTabToWatch({ tabId: 8 });
    const firstDelta = await ctrl1.forwardPageDelta(
      samplePageDelta({
        tabId: 7,
        added: [{ key: 'p-1', tag: 'p', text: 'SUPER_SECRET_PAGE_CONTENT_NEVER_PERSIST' }],
      }),
      7,
    );
    expect(firstDelta.ok).toBe(true);

    // Privacy check: persisted state must never contain page text, question text, or audio bytes.
    expect(sharedSession.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);
    const serialized = JSON.stringify(sharedSession.get(WATCH_SESSION_STORAGE_KEY));
    expect(serialized).not.toContain('SUPER_SECRET_PAGE_CONTENT_NEVER_PERSIST');
    expect(serialized).not.toContain('Explain consistent hashing');
    // Legacy stray chatId must not be written into local storage.
    expect(sharedLocal.has('chatId')).toBe(false);

    // Simulate MV3 service worker suspension and restart: brand-new controller instance
    // backed by the same storage maps.
    const second = createFakeHost({
      storage: sharedLocal,
      sessionStorage: sharedSession,
      tabs: [
        { id: 7, url: 'https://meet.example/call', title: 'Mock Interview' },
        { id: 8, url: 'https://pad.example/code', title: 'CoderPad' },
      ],
      fetchHandler: async (url, init) => {
        if (url.endsWith('/deltas') && init?.method === 'POST') {
          return deltaResponse();
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const ctrl2 = new PageWatchController(second.host);

    // Immediately forward a PAGE_DELTA on wake (before GET_STATUS is ever called).
    const postRestartDelta = await ctrl2.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 2 }), 7);
    expect(postRestartDelta.ok).toBe(true);
    expect(second.calls.fetches.some((f) => f.url.endsWith('/api/page-watch/watches/watch-1/deltas'))).toBe(true);
    expect(second.calls.tabMessages.some((m) => m.message.type === 'CONTENT_STOP_WATCH')).toBe(false);

    // GET_STATUS after restart accurately reflects the active watch and all sources.
    const status = await ctrl2.getStatus();
    expect(status.watchId).toBe('watch-1');
    expect(status.chatId).toBe('chat-1');
    expect(status.watchedTabs.map((t) => t.tabId)).toEqual([7, 8]);
    expect(status.audioTabs.map((t) => t.tabId)).toEqual([7]);
    expect(status.micEnabled).toBe(true);
    expect(status.deltaCount).toBe(2);
    expect(status.questionCount).toBe(2);
  });

  it('sends CONTENT_STOP_WATCH and clears badge instead of returning ok:true when a PAGE_DELTA arrives with no active watch', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    const res = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 42 }), 42);
    expect(res.ok).toBe(false);
    expect(calls.fetches.some((f) => f.url.includes('/deltas'))).toBe(false);
    expect(calls.tabMessages).toEqual([{ tabId: 42, message: { type: 'CONTENT_STOP_WATCH' } }]);
    expect(calls.badges).toEqual([{ tabId: 42, text: '', color: undefined }]);
    expect((await ctrl.getStatus()).deltaCount).toBe(0);
  });

  it('clears persisted watch state on stopWatch, last-tab close, and 401 revocation', async () => {
    // 1. stopWatch (even when called on a freshly restarted controller)
    {
      const sharedLocal = new Map<string, unknown>([
        ['serverUrl', 'http://127.0.0.1:8787'],
        ['paxToken', 'pax_testtoken1234567890abcdef'],
        ['tokenPrefix', 'pax_testtoke'],
        ['tokenLabel', 'Test Chrome'],
      ]);
      const sharedSession = new Map<string, unknown>();
      const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
      const ctrl1 = new PageWatchController(first.host);
      await ctrl1.startWatch({ tabId: 7 });
      expect(sharedSession.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);

      const second = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
      const ctrl2 = new PageWatchController(second.host);
      await ctrl2.stopWatch();
      expect(sharedSession.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
      expect(second.calls.fetches.some((f) => f.url.endsWith('/api/page-watch/watches/watch-1/stop'))).toBe(true);
      expect(second.calls.tabMessages.some((m) => m.tabId === 7 && m.message.type === 'CONTENT_STOP_WATCH')).toBe(
        true,
      );
      expect(second.calls.badges.at(-1)).toEqual({ tabId: 7, text: '', color: undefined });
    }

    // 2. Last-tab close
    {
      const { host, sessionStorage } = createFakeHost();
      const ctrl = new PageWatchController(host);
      await ctrl.startWatch({ tabId: 7 });
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);

      await ctrl.handleTabRemoved(7);
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
    }

    // 3. 401 revocation
    {
      let revoked = false;
      const { host, sessionStorage, storage } = createFakeHost({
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
      await ctrl.startWatch({ tabId: 7 });
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);

      revoked = true;
      const deltaRes = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 7 }), 7);
      expect(deltaRes.ok).toBe(false);
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
      expect(storage.has('paxToken')).toBe(false);
    }
  });

  it('re-injects content script, re-baselines, and restores badge when a watched tab navigates (and ignores unwatched tabs)', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();
    const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl1 = new PageWatchController(first.host);

    await ctrl1.startWatch({ tabId: 7 });
    expect(first.calls.injectedTabs).toEqual([7]);

    // Simulate SW restart before navigation arrives
    const second = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl2 = new PageWatchController(second.host);

    // Unwatched tab navigation must be completely ignored (user-gesture invariant).
    const unwatchedRes = await ctrl2.handleTabUpdated(
      99,
      { status: 'complete', url: 'https://other.example/' },
      { id: 99, url: 'https://other.example/', title: 'Unwatched' },
    );
    expect(unwatchedRes.action).toBe('ignored');
    expect(second.calls.injectedTabs).toEqual([]);

    // Mid-load (`status: 'loading'`) updates metadata without prematurely injecting.
    const loadingRes = await ctrl2.handleTabUpdated(
      7,
      { status: 'loading', url: 'https://meet.example/problem-2' },
      { id: 7, url: 'https://meet.example/problem-2', title: 'Loading...' },
    );
    expect(loadingRes.action).toBe('metadata');
    expect(second.calls.injectedTabs).toEqual([]);

    // Cross-document load completion re-injects, re-baselines, and restores ON badge.
    const completeRes = await ctrl2.handleTabUpdated(
      7,
      { status: 'complete' },
      { id: 7, url: 'https://meet.example/problem-2', title: 'Problem 2' },
    );
    expect(completeRes.action).toBe('reinjected');
    expect(second.calls.injectedTabs).toEqual([7]);
    expect(second.calls.tabMessages).toEqual([{ tabId: 7, message: { type: 'CONTENT_REBASELINE' } }]);
    expect(second.calls.badges.at(-1)).toEqual({ tabId: 7, text: 'ON', color: '#16a34a' });

    const st = await ctrl2.getStatus();
    expect(st.watchedTabs[0]?.url).toBe('https://meet.example/problem-2');
    expect(st.watchedTabs[0]?.title).toBe('Problem 2');

    // SPA URL change (no `status: 'loading'`) also triggers re-inject + re-baseline.
    const spaRes = await ctrl2.handleTabUpdated(
      7,
      { url: 'https://meet.example/problem-3' },
      { id: 7, url: 'https://meet.example/problem-3', title: 'Problem 3' },
    );
    expect(spaRes.action).toBe('reinjected');
    expect(second.calls.injectedTabs).toEqual([7, 7]);
    expect(second.calls.tabMessages.filter((m) => m.message.type === 'CONTENT_REBASELINE')).toHaveLength(2);
  });

  it('removes tab and clears badge (stopping watch if last tab) when re-injection fails after navigation', async () => {
    // Single-tab watch: failed re-inject removes tab, clears badge, stops watch, clears persisted state.
    {
      let denyInjection = false;
      const { host, calls, sessionStorage } = createFakeHost({
        injectContentScript: async () => {
          if (denyInjection) {
            throw new Error('Cannot access contents of url "https://restricted.example/"');
          }
        },
      });
      const ctrl = new PageWatchController(host);
      await ctrl.startWatch({ tabId: 7 });
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);

      denyInjection = true;
      const res = await ctrl.handleTabUpdated(
        7,
        { status: 'complete' },
        { id: 7, url: 'https://restricted.example/', title: 'Restricted' },
      );
      expect(res.action).toBe('removed');

      const st = await ctrl.getStatus();
      expect(st.watchId).toBeNull();
      expect(st.watchedTabs).toEqual([]);
      expect(st.watchingTabId).toBeNull();
      expect(st.lastError).toContain('could not be re-watched after navigation');
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
      expect(calls.badges.at(-1)).toEqual({ tabId: 7, text: '', color: undefined });
      expect(calls.fetches.some((f) => f.url.endsWith('/api/page-watch/watches/watch-1/stop'))).toBe(true);
    }

    // Multi-tab watch: failed re-inject on tab 8 removes only tab 8 and clears its badge while keeping tab 7.
    {
      let denyTab8 = false;
      const { host, calls, sessionStorage } = createFakeHost({
        tabs: [
          { id: 7, url: 'https://meet.example/call', title: 'Call' },
          { id: 8, url: 'https://pad.example/code', title: 'Pad' },
        ],
        injectContentScript: async (tabId) => {
          if (tabId === 8 && denyTab8) {
            throw new Error('Missing host permission');
          }
        },
      });
      const ctrl = new PageWatchController(host);
      await ctrl.startWatch({ tabId: 7 });
      await ctrl.addTabToWatch({ tabId: 8 });

      denyTab8 = true;
      const res = await ctrl.handleTabUpdated(
        8,
        { status: 'complete' },
        { id: 8, url: 'chrome://settings', title: 'Settings' },
      );
      expect(res.action).toBe('removed');

      const st = await ctrl.getStatus();
      expect(st.watchId).toBe('watch-1');
      expect(st.watchedTabs.map((t) => t.tabId)).toEqual([7]);
      expect(sessionStorage.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);
      expect(calls.badges.at(-1)).toEqual({ tabId: 8, text: '', color: undefined });
      expect(calls.fetches.some((f) => f.url.endsWith('/stop'))).toBe(false);
    }
  });
});

describe('PageWatchController orphaned audio teardown & startup reconciliation (PA-216)', () => {
  it('stops offscreen capture, closes offscreen doc, and clears source tab badge when an utterance arrives with no active watch', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    const res = await ctrl.handleAudioUtterance({
      source: 'tab-audio',
      speaker: 'other',
      tabId: 19,
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1000,
      voicedMs: 800,
      speechEndedAtMs: 4950,
    });

    expect(res).toEqual({ ok: false, stopCapture: true });
    expect(calls.fetches.some((f) => f.url.includes('/audio'))).toBe(false);
    expect(calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(calls.offscreenClosed).toBe(1);
    expect(calls.badges).toContainEqual({ tabId: 19, text: '', color: undefined });
  });

  it('stops offscreen capture, closes offscreen doc, and clears badges when an utterance arrives with no paired token', async () => {
    const sharedSession = new Map<string, unknown>([
      [
        WATCH_SESSION_STORAGE_KEY,
        {
          watchId: 'watch-stale',
          chatId: 'chat-stale',
          watchedTabs: [{ tabId: 7, url: 'https://meet.example', title: 'Call', regionLabel: null }],
          audioTabs: [{ tabId: 7, url: 'https://meet.example', title: 'Call' }],
          micEnabled: true,
          deltaCount: 0,
          lastDeltaBytes: 0,
          questionCount: 0,
          dismissedQuestionCount: 0,
          audioUtteranceCount: 0,
          audioSeq: 2,
        },
      ],
    ]);
    const { host, calls } = createFakeHost({
      storage: new Map<string, unknown>([['serverUrl', 'http://127.0.0.1:8787']]),
      sessionStorage: sharedSession,
    });
    const ctrl = new PageWatchController(host);

    const res = await ctrl.handleAudioUtterance({
      source: 'mic',
      speaker: 'user',
      tabId: 7,
      audioBase64: 'BBBB',
      pcmBytes: 2400,
      durationMs: 900,
      voicedMs: 700,
      speechEndedAtMs: 4960,
    });

    expect(res).toEqual({ ok: false, stopCapture: true });
    expect(calls.fetches.some((f) => f.url.includes('/audio'))).toBe(false);
    expect(calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(calls.offscreenClosed).toBeGreaterThanOrEqual(1);
    expect(calls.badges.some((b) => b.tabId === 7 && b.text === '')).toBe(true);
    expect(sharedSession.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
  });

  it('reconciles on startup: stops and closes an orphaned offscreen document when persisted state says no audio capture', async () => {
    // Case 1: completely idle (no watch persisted) but offscreen doc survived restart
    {
      let offscreenAlive = true;
      const { host, calls } = createFakeHost({
        hasOffscreenDocument: async () => offscreenAlive,
      });
      const origClose = host.closeOffscreenDocument;
      host.closeOffscreenDocument = async () => {
        offscreenAlive = false;
        await origClose();
      };

      const ctrl = new PageWatchController(host);
      await ctrl.reconcileCaptureState();

      expect(calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
      expect(calls.offscreenClosed).toBe(1);
      expect(offscreenAlive).toBe(false);
    }

    // Case 2: DOM-only watch persisted, no audio/mic expected, yet offscreen doc exists
    {
      const sharedLocal = new Map<string, unknown>([
        ['serverUrl', 'http://127.0.0.1:8787'],
        ['paxToken', 'pax_testtoken1234567890abcdef'],
        ['tokenPrefix', 'pax_testtoke'],
        ['tokenLabel', 'Test Chrome'],
      ]);
      const sharedSession = new Map<string, unknown>();
      const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
      const ctrl1 = new PageWatchController(first.host);
      await ctrl1.startWatch({ tabId: 7 });

      let offscreenAlive = true;
      const second = createFakeHost({
        storage: sharedLocal,
        sessionStorage: sharedSession,
        hasOffscreenDocument: async () => offscreenAlive,
      });
      const origClose = second.host.closeOffscreenDocument;
      second.host.closeOffscreenDocument = async () => {
        offscreenAlive = false;
        await origClose();
      };

      const ctrl2 = new PageWatchController(second.host);
      await ctrl2.reconcileCaptureState();

      expect(second.calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
      expect(second.calls.offscreenClosed).toBe(1);
      expect(second.calls.badges.at(-1)).toEqual({ tabId: 7, text: 'ON', color: '#16a34a' });
      const st = await ctrl2.getStatus();
      expect(st.watchId).toBe('watch-1');
      expect(st.audioTabs).toEqual([]);
      expect(st.micEnabled).toBe(false);
    }
  });

  it('reconciles on startup: preserves active audio/mic status, restores REC badge, broadcasts indicator, and continues uploading utterances', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();

    const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl1 = new PageWatchController(first.host);
    await ctrl1.startTabAudio({ tabId: 7, includeMic: true });

    // Simulate SW restart while offscreen document is still actively capturing tab 7 + mic.
    const second = createFakeHost({
      storage: sharedLocal,
      sessionStorage: sharedSession,
      hasOffscreenDocument: async () => true,
      offscreenMessageHandler: (msg) => {
        if (msg.type === 'OFFSCREEN_GET_STATE') {
          return { ok: true, activeTabIds: [7], micEnabled: true };
        }
        return { ok: true };
      },
    });
    const ctrl2 = new PageWatchController(second.host);
    await ctrl2.reconcileCaptureState();

    // Must NOT have stopped offscreen capture.
    expect(second.calls.offscreenMessages.some((m) => m.type === 'OFFSCREEN_STOP_AUDIO')).toBe(false);
    expect(second.calls.offscreenClosed).toBe(0);
    // Visible REC badge and broadcast status must reflect active tab audio + mic.
    expect(second.calls.badges).toContainEqual({ tabId: 7, text: 'REC', color: '#dc2626' });
    const lastBroadcast = second.calls.statusUpdates.at(-1);
    expect(lastBroadcast?.audioTabId).toBe(7);
    expect(lastBroadcast?.micEnabled).toBe(true);
    expect(lastBroadcast?.watchId).toBe('watch-1');

    // Subsequent utterance uploads normally after restart.
    const upload = await ctrl2.handleAudioUtterance({
      source: 'mic',
      speaker: 'user',
      tabId: 7,
      audioBase64: 'CCCC',
      pcmBytes: 1600,
      durationMs: 700,
      voicedMs: 600,
      speechEndedAtMs: 4980,
    });
    expect(upload.ok).toBe(true);
    expect(second.calls.fetches.some((f) => f.url.endsWith('/api/page-watch/watch-1/audio'))).toBe(true);

    // Teardown after SW restart still cleanly stops everything.
    await ctrl2.stopWatch();
    expect(second.calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(second.calls.offscreenClosed).toBeGreaterThanOrEqual(1);
    expect(sharedSession.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
  });

  it('reconciles on startup: clears stale audio/mic flags and downgrades badge when persisted audio is active but offscreen doc is gone', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();

    const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl1 = new PageWatchController(first.host);
    await ctrl1.startTabAudio({ tabId: 7, includeMic: true });

    // Offscreen document died while SW was suspended; DOM watch on tab 7 remains.
    const second = createFakeHost({
      storage: sharedLocal,
      sessionStorage: sharedSession,
      hasOffscreenDocument: async () => false,
    });
    const ctrl2 = new PageWatchController(second.host);
    await ctrl2.reconcileCaptureState();

    const st = await ctrl2.getStatus();
    expect(st.watchId).toBe('watch-1');
    expect(st.watchedTabs.map((t) => t.tabId)).toEqual([7]);
    expect(st.audioTabs).toEqual([]);
    expect(st.micEnabled).toBe(false);
    // Badge downgraded from REC to ON for the remaining DOM watch.
    expect(second.calls.badges.at(-1)).toEqual({ tabId: 7, text: 'ON', color: '#16a34a' });
  });

  it('reconciles on startup: stops unindicated offscreen sources when offscreen state diverges from persisted state', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();

    const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl1 = new PageWatchController(first.host);
    // Persisted state has tab 7 audio ONLY (micEnabled = false).
    await ctrl1.startTabAudio({ tabId: 7, includeMic: false });

    // Offscreen doc unexpectedly has extra tab 99 + mic open.
    const second = createFakeHost({
      storage: sharedLocal,
      sessionStorage: sharedSession,
      hasOffscreenDocument: async () => true,
      offscreenMessageHandler: (msg) => {
        if (msg.type === 'OFFSCREEN_GET_STATE') {
          return { ok: true, activeTabIds: [7, 99], micEnabled: true };
        }
        return { ok: true };
      },
    });
    const ctrl2 = new PageWatchController(second.host);
    await ctrl2.reconcileCaptureState();

    expect(second.calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_STOP_TAB_AUDIO', tabId: 99 });
    expect(second.calls.offscreenMessages).toContainEqual({ type: 'OFFSCREEN_SET_MIC', enabled: false });
    expect(second.calls.badges).toContainEqual({ tabId: 99, text: '', color: undefined });
    expect(second.calls.badges).toContainEqual({ tabId: 7, text: 'REC', color: '#dc2626' });
  });
});

describe('PageWatchController region subframe suppression, persistence & navigation (PA-217)', () => {
  it('drops subframe PAGE_DELTA while a region is active, broadcasts suppression, and restores subframes after clear', async () => {
    const { host, calls } = createFakeHost();
    const ctrl = new PageWatchController(host);

    await ctrl.startWatch({ tabId: 7 });

    // Before picking a region, subframe deltas (frameId > 0) are forwarded normally.
    const beforePick = await ctrl.forwardPageDelta(
      samplePageDelta({ tabId: 7, seq: 1, added: [{ key: 'frame:f1:p1', tag: 'p', text: 'Before region' }] }),
      7,
      1,
    );
    expect(beforePick.ok).toBe(true);
    expect(calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(1);

    // Pick a region on tab 7 -> Layer (a) broadcasts CONTENT_SET_REGION_STATE { active: true }.
    await ctrl.handleRegionSelected(7, 'section#feed', 'section#feed');
    expect(calls.tabMessages).toContainEqual({
      tabId: 7,
      message: { type: 'CONTENT_SET_REGION_STATE', active: true },
    });

    // Top-frame delta (frameId = 0) is accepted while region is active.
    const topRes = await ctrl.forwardPageDelta(
      samplePageDelta({
        tabId: 7,
        seq: 2,
        diagnostics: {
          totalBlocks: 1,
          deltaBytes: 64,
          canvasDetected: false,
          virtualizedDetected: false,
          redactedCount: 0,
          regionLabel: 'section#feed',
        },
      }),
      7,
      0,
    );
    expect(topRes.ok).toBe(true);
    expect(calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(2);

    // Subframe delta (frameId > 0) is dropped by Layer (b) and NEVER reaches the server.
    const deltaCountBeforeSubframe = (await ctrl.getStatus()).deltaCount;
    const subRes = await ctrl.forwardPageDelta(
      samplePageDelta({
        tabId: 7,
        seq: 3,
        added: [{ key: 'frame:sub:secret', tag: 'p', text: 'SECRET_IFRAME_TEXT_SHOULD_BE_DROPPED?' }],
      }),
      7,
      2,
    );
    expect(subRes).toEqual({ ok: false, dropped: true });
    expect(calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(2);
    expect((await ctrl.getStatus()).deltaCount).toBe(deltaCountBeforeSubframe);
    // Re-broadcasts suppression to the tab as defense-in-depth.
    expect(calls.tabMessages.at(-1)).toEqual({
      tabId: 7,
      message: { type: 'CONTENT_SET_REGION_STATE', active: true },
    });

    // Clearing the region broadcasts CONTENT_CLEAR_REGION and allows subframe deltas again.
    await ctrl.clearRegion(7);
    expect(calls.tabMessages.at(-1)).toEqual({
      tabId: 7,
      message: { type: 'CONTENT_CLEAR_REGION' },
    });
    const statusAfterClear = await ctrl.getStatus();
    expect(statusAfterClear.watchedTabs[0]?.regionActive).toBe(false);
    expect(statusAfterClear.watchedTabs[0]?.regionLabel).toBeNull();

    const afterClearSub = await ctrl.forwardPageDelta(
      samplePageDelta({ tabId: 7, seq: 4, added: [{ key: 'frame:sub:after', tag: 'p', text: 'Subframe restored' }] }),
      7,
      2,
    );
    expect(afterClearSub.ok).toBe(true);
    expect(calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(3);
  });

  it('tracks region state independently per tab in a multi-tab watch', async () => {
    const { host, calls } = createFakeHost({
      tabs: [
        { id: 7, url: 'https://chat.example/room', title: 'Chat Tab' },
        { id: 8, url: 'https://pad.example/code', title: 'Pad Tab' },
      ],
    });
    const ctrl = new PageWatchController(host);

    await ctrl.startWatch({ tabId: 7 });
    await ctrl.addTabToWatch({ tabId: 8 });

    // Activate region on tab 7 ONLY.
    await ctrl.handleRegionSelected(7, 'section#feed', 'section#feed');

    // Tab 7 subframe delta is dropped.
    const tab7Sub = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 1 }), 7, 1);
    expect(tab7Sub).toEqual({ ok: false, dropped: true });

    // Tab 8 has no region active -> its subframe delta IS forwarded normally.
    const tab8Sub = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 8, seq: 1 }), 8, 1);
    expect(tab8Sub.ok).toBe(true);
    expect(calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(1);

    // Activate a separate region on tab 8 -> now tab 8's subframe deltas are also dropped.
    await ctrl.handleRegionSelected(8, 'section#board', 'section#board');
    const tab8SubBlocked = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 8, seq: 2 }), 8, 1);
    expect(tab8SubBlocked).toEqual({ ok: false, dropped: true });

    // Clearing tab 7's region restores tab 7's subframes while keeping tab 8's region active.
    await ctrl.clearRegion(7);
    const st = await ctrl.getStatus();
    expect(st.watchedTabs.find((t) => t.tabId === 7)?.regionActive).toBe(false);
    expect(st.watchedTabs.find((t) => t.tabId === 8)?.regionActive).toBe(true);
    expect(st.watchedTabs.find((t) => t.tabId === 8)?.regionLabel).toBe('section#board');

    expect((await ctrl.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 2 }), 7, 1)).ok).toBe(true);
    expect(await ctrl.forwardPageDelta(samplePageDelta({ tabId: 8, seq: 3 }), 8, 1)).toEqual({
      ok: false,
      dropped: true,
    });
  });

  it('persists per-tab region state across a simulated MV3 service-worker restart without storing page text', async () => {
    const sharedLocal = new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_testtoken1234567890abcdef'],
      ['tokenPrefix', 'pax_testtoke'],
      ['tokenLabel', 'Test Chrome'],
    ]);
    const sharedSession = new Map<string, unknown>();

    const first = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl1 = new PageWatchController(first.host);
    await ctrl1.startWatch({ tabId: 7 });
    await ctrl1.handleRegionSelected(7, 'section#feed', 'section#feed');

    // Persisted session state carries IDs/flags/structural selector only — never page text.
    const persistedRaw = JSON.stringify(sharedSession.get(WATCH_SESSION_STORAGE_KEY));
    expect(persistedRaw).toContain('"regionActive":true');
    expect(persistedRaw).toContain('"regionLabel":"section#feed"');
    expect(persistedRaw).toContain('"regionSelector":"section#feed"');

    // Brand-new controller simulates service-worker restart.
    const second = createFakeHost({ storage: sharedLocal, sessionStorage: sharedSession });
    const ctrl2 = new PageWatchController(second.host);

    // Immediately deliver a subframe delta on wake (before getStatus() is called): must be dropped!
    const dropped = await ctrl2.forwardPageDelta(
      samplePageDelta({
        tabId: 7,
        seq: 10,
        added: [{ key: 'frame:f1:secret', tag: 'p', text: 'POST_RESTART_IFRAME_LEAK?' }],
      }),
      7,
      1,
    );
    expect(dropped).toEqual({ ok: false, dropped: true });
    expect(second.calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(0);

    // Top-frame delta still forwards after restart.
    const topOk = await ctrl2.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 11 }), 7, 0);
    expect(topOk.ok).toBe(true);
    expect(second.calls.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(1);

    const st = await ctrl2.getStatus();
    expect(st.watchedTabs[0]?.regionActive).toBe(true);
    expect(st.watchedTabs[0]?.regionLabel).toBe('section#feed');
  });

  it('re-applies region and keeps subframes suppressed on navigation when selector resolves, or clears region with visible status notice when invalid', async () => {
    let selectorResolves = true;
    const { host, calls, sessionStorage } = createFakeHost({
      sendTabMessageHandler: (_tabId, msg) => {
        if (msg.type === 'CONTENT_APPLY_REGION') {
          return selectorResolves
            ? { ok: true, applied: true, regionLabel: msg.regionLabel }
            : { ok: true, applied: false };
        }
        return undefined;
      },
    });
    const ctrl = new PageWatchController(host);
    await ctrl.startWatch({ tabId: 7 });
    await ctrl.handleRegionSelected(7, 'section#feed', 'section#feed');

    // Case 1: Watched tab navigates to another page where `section#feed` still resolves uniquely.
    calls.tabMessages.length = 0;
    const navOk = await ctrl.handleTabUpdated(
      7,
      { status: 'complete' },
      { id: 7, url: 'https://meet.example/call/part-2', title: 'Part 2' },
    );
    expect(navOk.action).toBe('reinjected');
    expect(calls.tabMessages).toContainEqual({
      tabId: 7,
      frameId: 0,
      message: {
        type: 'CONTENT_APPLY_REGION',
        selector: 'section#feed',
        regionLabel: 'section#feed',
      },
    });
    expect(calls.tabMessages).toContainEqual({
      tabId: 7,
      message: { type: 'CONTENT_SET_REGION_STATE', active: true },
    });
    const stReapplied = await ctrl.getStatus();
    expect(stReapplied.watchedTabs[0]?.regionActive).toBe(true);
    expect(stReapplied.watchedTabs[0]?.regionLabel).toBe('section#feed');
    expect(stReapplied.statusNotice).toBeNull();
    // Subframes remain suppressed while re-applied region is active.
    expect(await ctrl.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 20 }), 7, 1)).toEqual({
      ok: false,
      dropped: true,
    });

    // Case 2: Watched tab navigates to a page where `section#feed` no longer exists.
    // Must NOT silently widen the watch: clears region, restores subframes, and sets visible statusNotice.
    selectorResolves = false;
    calls.tabMessages.length = 0;
    const navCleared = await ctrl.handleTabUpdated(
      7,
      { status: 'complete' },
      { id: 7, url: 'https://meet.example/different-layout', title: 'Different Page' },
    );
    expect(navCleared.action).toBe('reinjected');
    expect(calls.tabMessages).toContainEqual({
      tabId: 7,
      message: { type: 'CONTENT_CLEAR_REGION' },
    });

    const stCleared = await ctrl.getStatus();
    expect(stCleared.watchedTabs[0]?.regionActive).toBe(false);
    expect(stCleared.watchedTabs[0]?.regionLabel).toBeNull();
    expect(stCleared.watchedTabs[0]?.regionSelector).toBeNull();
    expect(stCleared.statusNotice).toContain('section#feed');
    expect(stCleared.statusNotice).toContain('Tab #7');
    expect(stCleared.statusNotice).toContain('cleared region');
    expect(JSON.stringify(sessionStorage.get(WATCH_SESSION_STORAGE_KEY))).toContain('"regionActive":false');

    // Subframes are NO LONGER suppressed once the region is cleared.
    const subAfterNavClear = await ctrl.forwardPageDelta(samplePageDelta({ tabId: 7, seq: 21 }), 7, 1);
    expect(subAfterNavClear.ok).toBe(true);
    // Forwarding a normal delta must NOT erase the visible region-cleared notice.
    expect((await ctrl.getStatus()).statusNotice).toContain('section#feed');
  });
});
