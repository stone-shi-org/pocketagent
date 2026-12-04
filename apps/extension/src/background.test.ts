import type { PageDelta } from '@pocketagent/protocol';
import { describe, expect, it } from 'vitest';
import { registerBackgroundServiceWorker } from './background.js';
import type { ExtensionMessage, WatchStatus } from './messages.js';
import { WATCH_SESSION_STORAGE_KEY } from './watch-lifecycle.js';

interface MockChromeHarness {
  chromeApi: typeof chrome;
  localStore: Map<string, unknown>;
  sessionStore: Map<string, unknown>;
  executeScriptCalls: Array<{ tabId: number; allFrames?: boolean; files?: string[] }>;
  tabMessages: Array<{ tabId: number; message: unknown; frameId?: number }>;
  runtimeMessages: unknown[];
  badges: Array<{ tabId?: number; text: string; color?: string }>;
  fetches: Array<{ url: string; method: string }>;
  getOffscreenClosedCount(): number;
  dispatchMessage<T = unknown>(
    message: ExtensionMessage,
    sender?: chrome.runtime.MessageSender,
  ): Promise<T>;
  emitTabUpdated(
    tabId: number,
    changeInfo: chrome.tabs.TabChangeInfo,
    tab: chrome.tabs.Tab,
  ): Promise<void>;
  emitTabRemoved(tabId: number): Promise<void>;
  setRejectExecuteScript(fn: ((tabId: number) => Error | null) | null): void;
  flushMicrotasks(): Promise<void>;
}

function makeStorageArea(map: Map<string, unknown>): chrome.storage.StorageArea {
  return {
    get: async (keys) => {
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (map.has(k)) out[k] = map.get(k);
      }
      return out;
    },
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) map.set(k, v);
    },
    remove: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
  };
}

function createMockChrome(opts: {
  localStore?: Map<string, unknown>;
  sessionStore?: Map<string, unknown>;
  tabs?: chrome.tabs.Tab[];
  hasOffscreenDocument?: boolean;
  runtimeMessageHandler?: (message: unknown) => unknown;
  tabMessageHandler?: (
    tabId: number,
    message: unknown,
    options?: { frameId?: number },
  ) => unknown;
} = {}): MockChromeHarness {
  const localStore =
    opts.localStore ??
    new Map<string, unknown>([
      ['serverUrl', 'http://127.0.0.1:8787'],
      ['paxToken', 'pax_bgtesttoken1234567890abcd'],
      ['tokenPrefix', 'pax_bgtestto'],
      ['tokenLabel', 'Test Chrome'],
    ]);
  const sessionStore = opts.sessionStore ?? new Map<string, unknown>();
  const tabs: chrome.tabs.Tab[] = opts.tabs ?? [
    { id: 11, url: 'https://docs.example/interview', title: 'Interview Doc', active: true },
  ];

  const executeScriptCalls: MockChromeHarness['executeScriptCalls'] = [];
  const tabMessages: MockChromeHarness['tabMessages'] = [];
  const runtimeMessages: unknown[] = [];
  const badges: MockChromeHarness['badges'] = [];
  const fetches: MockChromeHarness['fetches'] = [];
  let rejectExecuteScript: ((tabId: number) => Error | null) | null = null;
  let offscreenAlive = opts.hasOffscreenDocument === true;
  let offscreenClosedCount = 0;

  const messageListeners: Array<
    (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => boolean | void
  > = [];
  const tabUpdatedListeners: Array<
    (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void
  > = [];
  const tabRemovedListeners: Array<(tabId: number) => void> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    fetches.push({ url, method });
    if (url.endsWith('/api/page-watch/watches') && method === 'POST') {
      return new Response(
        JSON.stringify({
          watch: {
            id: 'watch-bg-1',
            chatId: 'chat-bg-1',
            workspaceId: 'ws-1',
            preset: 'page-watch-interview-practice',
            status: 'active',
            tabId: 11,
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
    if (url.endsWith('/deltas') && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          watchId: 'watch-bg-1',
          chatId: 'chat-bg-1',
          baseline: false,
          extractedCount: 0,
          dispatchedCount: 0,
          deduplicatedCount: 0,
          questions: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('/audio') && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          watchId: 'watch-bg-1',
          source: 'tab-audio',
          speaker: 'other',
          verdict: 'send',
          reason: 'passed',
          ingested: true,
          transcribeMs: 12,
          delta: {
            ok: true,
            watchId: 'watch-bg-1',
            chatId: 'chat-bg-1',
            baseline: false,
            extractedCount: 0,
            dispatchedCount: 0,
            deduplicatedCount: 0,
            questions: [],
            mode: 'single-call',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  let lastBadgeColor: string | undefined;
  const chromeApi = {
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      lastError: undefined,
      getURL: (p: string) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${p}`,
      sendMessage: async (message: unknown) => {
        runtimeMessages.push(message);
        if (opts.runtimeMessageHandler) {
          return opts.runtimeMessageHandler(message);
        }
        return { ok: true };
      },
      getContexts: async () =>
        offscreenAlive
          ? [
              {
                contextType: 'OFFSCREEN_DOCUMENT',
                documentUrl: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/offscreen.html',
              },
            ]
          : [],
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: (
          cb: (
            message: unknown,
            sender: chrome.runtime.MessageSender,
            sendResponse: (response?: unknown) => void,
          ) => boolean | void,
        ) => {
          messageListeners.push(cb);
        },
        removeListener: () => {},
      },
    },
    action: {
      setBadgeBackgroundColor: async ({ color }: { color: string; tabId?: number }) => {
        lastBadgeColor = color;
      },
      setBadgeText: async ({ tabId, text }: { tabId?: number; text: string }) => {
        badges.push({ tabId, text, color: text ? lastBadgeColor : undefined });
        lastBadgeColor = undefined;
      },
    },
    sidePanel: {
      setPanelBehavior: async () => {},
      open: async () => {},
    },
    permissions: {
      contains: async () => true,
      request: async () => true,
    },
    tabs: {
      query: async (q: { active?: boolean; currentWindow?: boolean }) =>
        q.active ? tabs.filter((t) => t.active) : tabs,
      create: async ({ url }: { url: string }) => ({ id: 99, url }),
      sendMessage: async (tabId: number, message: unknown, options?: { frameId?: number }) => {
        tabMessages.push({
          tabId,
          message,
          ...(options?.frameId !== undefined ? { frameId: options.frameId } : {}),
        });
        if (opts.tabMessageHandler) {
          return opts.tabMessageHandler(tabId, message, options) as never;
        }
        return undefined as never;
      },
      onRemoved: {
        addListener: (cb: (tabId: number) => void) => {
          tabRemovedListeners.push(cb);
        },
      },
      onUpdated: {
        addListener: (
          cb: (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void,
        ) => {
          tabUpdatedListeners.push(cb);
        },
      },
    },
    scripting: {
      executeScript: async (injection: {
        target: { tabId: number; allFrames?: boolean; frameIds?: number[] };
        files?: string[];
      }) => {
        executeScriptCalls.push({
          tabId: injection.target.tabId,
          allFrames: injection.target.allFrames,
          files: injection.files,
        });
        const err = rejectExecuteScript?.(injection.target.tabId);
        if (err) throw err;
        return [];
      },
    },
    contextMenus: {
      create: () => {},
      removeAll: (cb?: () => void) => cb?.(),
      onClicked: { addListener: () => {} },
    },
    tabCapture: {
      getMediaStreamId: async () => 'stream-1',
    },
    offscreen: {
      createDocument: async () => {
        offscreenAlive = true;
      },
      closeDocument: async () => {
        offscreenAlive = false;
        offscreenClosedCount++;
      },
    },
    storage: {
      local: makeStorageArea(localStore),
      session: makeStorageArea(sessionStore),
    },
  } as unknown as typeof chrome;

  registerBackgroundServiceWorker(chromeApi, mockFetch);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };

  return {
    chromeApi,
    localStore,
    sessionStore,
    executeScriptCalls,
    tabMessages,
    runtimeMessages,
    badges,
    fetches,
    getOffscreenClosedCount: () => offscreenClosedCount,
    setRejectExecuteScript: (fn) => {
      rejectExecuteScript = fn;
    },
    flushMicrotasks,
    dispatchMessage: <T = unknown>(message: ExtensionMessage, sender: chrome.runtime.MessageSender = {}) =>
      new Promise<T>((resolve) => {
        for (const listener of messageListeners) {
          listener(message, sender, (res) => resolve(res as T));
        }
      }),
    emitTabUpdated: async (tabId, changeInfo, tab) => {
      for (const listener of tabUpdatedListeners) {
        listener(tabId, changeInfo, tab);
      }
      await flushMicrotasks();
    },
    emitTabRemoved: async (tabId) => {
      for (const listener of tabRemovedListeners) {
        listener(tabId);
      }
      await flushMicrotasks();
    },
  };
}

function deltaMsg(tabId: number): ExtensionMessage {
  const delta: PageDelta = {
    tabId,
    url: 'https://docs.example/interview',
    title: 'Interview Doc',
    source: 'dom',
    seq: 1,
    capturedAt: 5000,
    added: [{ key: 'b1', tag: 'p', text: 'What is a Raft quorum?' }],
    updated: [],
    removedKeys: [],
  };
  return { type: 'PAGE_DELTA', delta };
}

describe('background.ts MV3 service-worker wiring (PA-215)', () => {
  it('persists active watch in chrome.storage.session, rehydrates after restart, and re-injects on tabs.onUpdated', async () => {
    const sw1 = createMockChrome();
    const startRes = await sw1.dispatchMessage<{ ok: boolean; watchId?: string }>({
      type: 'START_WATCH',
      tabId: 11,
    });
    expect(startRes.ok).toBe(true);
    expect(sw1.sessionStore.has(WATCH_SESSION_STORAGE_KEY)).toBe(true);
    expect(sw1.localStore.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);

    // Simulate MV3 service worker restart sharing the same local + session storage.
    const sw2 = createMockChrome({
      localStore: sw1.localStore,
      sessionStore: sw1.sessionStore,
    });

    // PAGE_DELTA arriving right after wake forwards to the rehydrated watch.
    const deltaRes = await sw2.dispatchMessage<{ ok: boolean }>(deltaMsg(11), {
      tab: { id: 11 },
      frameId: 0,
    });
    expect(deltaRes.ok).toBe(true);
    expect(sw2.fetches.some((f) => f.url.endsWith('/api/page-watch/watches/watch-bg-1/deltas'))).toBe(true);

    // Cross-document navigation on watched tab triggers executeScript + CONTENT_REBASELINE + ON badge.
    await sw2.emitTabUpdated(
      11,
      { status: 'complete' },
      { id: 11, url: 'https://docs.example/interview/part-2', title: 'Part 2' },
    );
    expect(sw2.executeScriptCalls.some((c) => c.tabId === 11 && c.files?.[0] === 'content.js')).toBe(true);
    expect(sw2.tabMessages.some((m) => m.tabId === 11 && (m.message as ExtensionMessage).type === 'CONTENT_REBASELINE')).toBe(
      true,
    );
    expect(sw2.badges.at(-1)).toEqual({ tabId: 11, text: 'ON', color: '#16a34a' });

    // Navigation to an origin where executeScript is rejected removes the tab and clears its badge.
    sw2.setRejectExecuteScript(() => new Error('Missing host permission'));
    await sw2.emitTabUpdated(
      11,
      { status: 'complete' },
      { id: 11, url: 'https://denied.example/', title: 'Denied' },
    );
    const afterDenied = await sw2.dispatchMessage<WatchStatus>({ type: 'GET_STATUS' });
    expect(afterDenied.watchId).toBeNull();
    expect(afterDenied.watchedTabs).toEqual([]);
    expect(sw2.badges.at(-1)).toEqual({ tabId: 11, text: '', color: undefined });
    expect(sw2.sessionStore.has(WATCH_SESSION_STORAGE_KEY)).toBe(false);
  });

  it('sends CONTENT_STOP_WATCH and clears badge when PAGE_DELTA arrives with no active watch', async () => {
    const sw = createMockChrome();
    const res = await sw.dispatchMessage<{ ok: boolean }>(deltaMsg(11), {
      tab: { id: 11 },
      frameId: 0,
    });
    expect(res.ok).toBe(false);
    expect(sw.tabMessages).toEqual([{ tabId: 11, message: { type: 'CONTENT_STOP_WATCH' } }]);
    expect(sw.badges).toEqual([{ tabId: 11, text: '', color: undefined }]);
  });

  it('reconciles orphaned offscreen document on service-worker startup when no watch is persisted', async () => {
    const sw = createMockChrome({ hasOffscreenDocument: true });
    await sw.flushMicrotasks();

    expect(sw.runtimeMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(sw.getOffscreenClosedCount()).toBe(1);
  });

  it('reconciles active audio+mic state on service-worker startup, restores REC badge, and uploads utterances', async () => {
    const sw1 = createMockChrome({
      runtimeMessageHandler: (msg) => {
        const m = msg as ExtensionMessage;
        if (m.type === 'OFFSCREEN_START_AUDIO') {
          return { ok: true, micEnabled: m.includeMic === true };
        }
        return { ok: true };
      },
    });
    const started = await sw1.dispatchMessage<{ ok: boolean }>({
      type: 'START_TAB_AUDIO',
      tabId: 11,
      includeMic: true,
    });
    expect(started.ok).toBe(true);

    // Simulate MV3 service worker restart while the offscreen document stays alive.
    const sw2 = createMockChrome({
      localStore: sw1.localStore,
      sessionStore: sw1.sessionStore,
      hasOffscreenDocument: true,
      runtimeMessageHandler: (msg) => {
        const m = msg as ExtensionMessage;
        if (m.type === 'OFFSCREEN_GET_STATE') {
          return { ok: true, activeTabIds: [11], micEnabled: true };
        }
        return { ok: true };
      },
    });
    await sw2.flushMicrotasks();

    expect(sw2.getOffscreenClosedCount()).toBe(0);
    expect(sw2.badges).toContainEqual({ tabId: 11, text: 'REC', color: '#dc2626' });
    const statusBroadcast = sw2.runtimeMessages.find(
      (m) => typeof m === 'object' && m !== null && (m as ExtensionMessage).type === 'STATUS_UPDATED',
    ) as Extract<ExtensionMessage, { type: 'STATUS_UPDATED' }> | undefined;
    expect(statusBroadcast?.status.audioTabId).toBe(11);
    expect(statusBroadcast?.status.micEnabled).toBe(true);

    const utteranceRes = await sw2.dispatchMessage<{ ok: boolean }>({
      type: 'OFFSCREEN_AUDIO_UTTERANCE',
      source: 'tab-audio',
      speaker: 'other',
      tabId: 11,
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1000,
      voicedMs: 800,
      speechEndedAtMs: Date.now() - 50,
    });
    expect(utteranceRes.ok).toBe(true);
    expect(sw2.fetches.some((f) => f.url.endsWith('/api/page-watch/watch-bg-1/audio'))).toBe(true);
  });

  it('tears down stale offscreen capture and clears badge when OFFSCREEN_AUDIO_UTTERANCE arrives with no watch', async () => {
    const sw = createMockChrome();
    await sw.flushMicrotasks();

    const res = await sw.dispatchMessage<{ ok: boolean; stopCapture?: boolean }>({
      type: 'OFFSCREEN_AUDIO_UTTERANCE',
      source: 'tab-audio',
      speaker: 'other',
      tabId: 11,
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1000,
      voicedMs: 800,
      speechEndedAtMs: Date.now() - 50,
    });
    expect(res).toEqual({ ok: false, stopCapture: true });
    expect(sw.runtimeMessages).toContainEqual({ type: 'OFFSCREEN_STOP_AUDIO' });
    expect(sw.getOffscreenClosedCount()).toBe(1);
    expect(sw.badges).toContainEqual({ tabId: 11, text: '', color: undefined });
  });

  it('drops subframe PAGE_DELTA while a region is active, survives SW restart, handles navigation clear, and restores on CLEAR_REGION (PA-217)', async () => {
    const sw1 = createMockChrome();
    const started = await sw1.dispatchMessage<{ ok: boolean }>({
      type: 'START_WATCH',
      tabId: 11,
    });
    expect(started.ok).toBe(true);

    // Subframe cannot forge CONTENT_REGION_SELECTED.
    const forged = await sw1.dispatchMessage<{ ok: boolean }>(
      { type: 'CONTENT_REGION_SELECTED', regionLabel: 'div#forged', regionSelector: 'div#forged' },
      { tab: { id: 11 }, frameId: 1 },
    );
    expect(forged.ok).toBe(false);

    // Top frame picks region `section#feed`.
    const picked = await sw1.dispatchMessage<{ ok: boolean }>(
      { type: 'CONTENT_REGION_SELECTED', regionLabel: 'section#feed', regionSelector: 'section#feed' },
      { tab: { id: 11 }, frameId: 0 },
    );
    expect(picked.ok).toBe(true);
    expect(sw1.tabMessages).toContainEqual({
      tabId: 11,
      message: { type: 'CONTENT_SET_REGION_STATE', active: true },
    });

    // Subframe delta (frameId = 1) is dropped in the service worker; top-frame delta (frameId = 0) forwards.
    const subDropped = await sw1.dispatchMessage<{ ok: boolean; dropped?: boolean }>(deltaMsg(11), {
      tab: { id: 11 },
      frameId: 1,
    });
    expect(subDropped).toEqual({ ok: false, dropped: true });
    expect(sw1.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(0);

    const topForwarded = await sw1.dispatchMessage<{ ok: boolean }>(deltaMsg(11), {
      tab: { id: 11 },
      frameId: 0,
    });
    expect(topForwarded.ok).toBe(true);
    expect(sw1.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(1);

    // Simulate MV3 service worker restart sharing the same local + session storage.
    let allowReapply = false;
    const sw2 = createMockChrome({
      localStore: sw1.localStore,
      sessionStore: sw1.sessionStore,
      tabMessageHandler: (_tabId, message) => {
        if ((message as ExtensionMessage).type === 'CONTENT_APPLY_REGION') {
          return { ok: true, applied: allowReapply, regionLabel: 'section#feed' };
        }
        return undefined;
      },
    });

    // Immediately after restart, subframe delta is STILL dropped.
    const subDroppedAfterRestart = await sw2.dispatchMessage<{ ok: boolean; dropped?: boolean }>(
      deltaMsg(11),
      { tab: { id: 11 }, frameId: 1 },
    );
    expect(subDroppedAfterRestart).toEqual({ ok: false, dropped: true });
    expect(sw2.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(0);

    // Navigate watched tab to a page where `section#feed` does not resolve -> clears region with visible notice.
    allowReapply = false;
    await sw2.emitTabUpdated(
      11,
      { status: 'complete' },
      { id: 11, url: 'https://docs.example/other-page', title: 'Other Page' },
    );
    expect(sw2.tabMessages).toContainEqual({
      tabId: 11,
      frameId: 0,
      message: {
        type: 'CONTENT_APPLY_REGION',
        selector: 'section#feed',
        regionLabel: 'section#feed',
      },
    });
    expect(sw2.tabMessages).toContainEqual({
      tabId: 11,
      message: { type: 'CONTENT_CLEAR_REGION' },
    });
    const statusAfterNav = await sw2.dispatchMessage<WatchStatus>({ type: 'GET_STATUS' });
    expect(statusAfterNav.watchedTabs[0]?.regionActive).toBe(false);
    expect(statusAfterNav.statusNotice).toContain('section#feed');

    // Subframe delta now forwards again after region was cleared by navigation.
    const subRestoredAfterNav = await sw2.dispatchMessage<{ ok: boolean }>(deltaMsg(11), {
      tab: { id: 11 },
      frameId: 1,
    });
    expect(subRestoredAfterNav.ok).toBe(true);
    expect(sw2.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(1);

    // Re-pick region then explicitly CLEAR_REGION -> restores subframe forwarding.
    await sw2.dispatchMessage<{ ok: boolean }>(
      { type: 'CONTENT_REGION_SELECTED', regionLabel: 'section#feed', regionSelector: 'section#feed' },
      { tab: { id: 11 }, frameId: 0 },
    );
    expect(
      await sw2.dispatchMessage<{ ok: boolean; dropped?: boolean }>(deltaMsg(11), {
        tab: { id: 11 },
        frameId: 1,
      }),
    ).toEqual({ ok: false, dropped: true });

    const cleared = await sw2.dispatchMessage<{ ok: boolean }>({ type: 'CLEAR_REGION', tabId: 11 });
    expect(cleared.ok).toBe(true);
    expect(
      await sw2.dispatchMessage<{ ok: boolean }>(deltaMsg(11), {
        tab: { id: 11 },
        frameId: 1,
      }),
    ).toEqual({ ok: true });
    expect(sw2.fetches.filter((f) => f.url.endsWith('/deltas'))).toHaveLength(2);
  });
});
