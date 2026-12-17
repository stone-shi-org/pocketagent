import { describe, expect, it } from 'vitest';
import {
  classifyPaPageKind,
  PageWatchController,
  type ExtensionRuntimeHost,
  type TabSummary,
} from './watch-lifecycle.js';
import type { ExtensionMessage, WatchStatus } from './messages.js';

interface Harness {
  controller: PageWatchController;
  storage: Map<string, unknown>;
  sessionStorage: Map<string, unknown>;
  statusBroadcasts: WatchStatus[];
  tabMessages: Array<{ tabId: number; message: ExtensionMessage }>;
  offscreenMessages: ExtensionMessage[];
  badges: Array<{ tabId: number | undefined; text: string; color?: string }>;
  focusedTabs: Array<{ tabId: number; windowId?: number }>;
  offscreenOpen: () => boolean;
}

function createHarness(
  fetchImpl: typeof fetch,
  initialTabs: TabSummary[] = [
    { id: 10, url: 'https://app.coderpad.io/PAD123', title: 'CoderPad', active: true, windowId: 1 },
    { id: 20, url: 'http://127.0.0.1:8787/#/notes/vault-1', title: 'PocketAgent', active: false, windowId: 1 },
  ],
): Harness {
  const storage = new Map<string, unknown>();
  const sessionStorage = new Map<string, unknown>();
  const statusBroadcasts: WatchStatus[] = [];
  const tabMessages: Array<{ tabId: number; message: ExtensionMessage }> = [];
  const offscreenMessages: ExtensionMessage[] = [];
  const badges: Array<{ tabId: number | undefined; text: string; color?: string }> = [];
  const focusedTabs: Array<{ tabId: number; windowId?: number }> = [];
  let offscreen = false;
  const tabs = [...initialTabs];
  const activeTab: TabSummary | null = initialTabs[0] ?? null;

  const host: ExtensionRuntimeHost = {
    fetch: fetchImpl,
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
    broadcastStatus: (status) => statusBroadcasts.push(status),
    queryActiveTab: async (explicitTabId) => {
      if (explicitTabId !== undefined) {
        return tabs.find((t) => t.id === explicitTabId) ?? { id: explicitTabId };
      }
      return activeTab;
    },
    queryTabs: async (filter) => {
      if (!filter.url) return [...tabs];
      const patterns = Array.isArray(filter.url) ? filter.url : [filter.url];
      return tabs.filter((t) =>
        patterns.some((pat) => {
          const prefix = pat.replace(/\*$/, '');
          return typeof t.url === 'string' && t.url.startsWith(prefix);
        }),
      );
    },
    focusTab: async (tabId, windowId) => {
      focusedTabs.push({ tabId, windowId });
    },
    openTab: async () => {},
    sendTabMessage: async (tabId, message) => {
      tabMessages.push({ tabId, message });
      return { ok: true } as never;
    },
    setBadge: async (tabId, text, color) => {
      badges.push({ tabId, text, color });
    },
    getTabCaptureStreamId: async (tabId) => `stream-${tabId}`,
    hasOffscreenDocument: async () => offscreen,
    ensureOffscreenDocument: async () => {
      offscreen = true;
    },
    closeOffscreenDocument: async () => {
      offscreen = false;
    },
    sendOffscreenMessage: async (message) => {
      offscreenMessages.push(message);
      return { ok: true } as never;
    },
  };

  const controller = new PageWatchController(host);
  return {
    controller,
    storage,
    sessionStorage,
    statusBroadcasts,
    tabMessages,
    offscreenMessages,
    badges,
    focusedTabs,
    offscreenOpen: () => offscreen,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PageWatchController (CoderPad bridge, audio capture, PA tab detection & teardown)', () => {
  it('classifies PocketAgent page URLs across standalone and Hub routes', () => {
    expect(classifyPaPageKind('http://127.0.0.1:8787/#/notes/v1')).toBe('notes');
    expect(classifyPaPageKind('https://hub.example/#/h/host1/notes/v1/Foo.md')).toBe('notes');
    expect(classifyPaPageKind('http://127.0.0.1:8787/#/planner/chat-1')).toBe('planner');
    expect(classifyPaPageKind('http://127.0.0.1:8787/#/s/sess-1')).toBe('session');
    expect(classifyPaPageKind('http://127.0.0.1:8787/#/settings')).toBe('other');
  });

  it('pairs via one-time code, syncs CoderPad snapshots, handles needsFullSync, and detects PA tab', async () => {
    let syncCall = 0;
    const h = createHarness(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/page-watch/pair/exchange')) {
        return jsonResponse(
          {
            token: 'pax_abcdef1234567890abcdef1234567890',
            client: {
              id: 'tok-1',
              label: 'Test Chrome',
              tokenPrefix: 'pax_abcdef12',
              createdAt: 1000,
              lastSeenAt: null,
              lastSeenIp: null,
            },
          },
          201,
        );
      }
      if (url.endsWith('/api/page-watch/config')) {
        return jsonResponse({
          voiceEnabled: true,
          coderpad: null,
          questions: [],
        });
      }
      if (url.endsWith('/api/page-watch/coderpad/sync')) {
        syncCall += 1;
        return jsonResponse({
          ok: true,
          padKey: 'pad123',
          lastSyncAt: 2000,
          activeFile: 'main.py',
          syncedFilesCount: syncCall === 1 ? 0 : 2,
          projectFilesCount: 3,
          changedFiles: ['main.py'],
          totalSyncs: syncCall,
          ...(syncCall === 1 ? { needsFullSync: true } : {}),
        });
      }
      return jsonResponse({ ok: true });
    });

    const paired = await h.controller.pairExtension(
      'http://127.0.0.1:8787',
      'ABCD-2345',
      'Test Chrome',
    );
    expect(paired.ok).toBe(true);
    expect(h.storage.get('paxToken')).toBe('pax_abcdef1234567890abcdef1234567890');

    const detected = await h.controller.detectPaTab();
    expect(detected).toMatchObject({
      tabId: 20,
      pageKind: 'notes',
    });

    // First sync returns needsFullSync: true
    const sync1 = await h.controller.syncCoderPadSnapshot({
      pad_url: 'https://app.coderpad.io/PAD123',
      active_file: 'main.py',
    });
    expect(sync1.ok).toBe(true);
    expect(sync1.needsFullSync).toBe(true);

    // Second sync updates telemetry cleanly
    const sync2 = await h.controller.syncCoderPadSnapshot({
      pad_url: 'https://app.coderpad.io/PAD123',
      active_file: 'main.py',
      files: [{ path: 'main.py', content: 'print(1)' }],
    });
    expect(sync2.ok).toBe(true);
    const status = await h.controller.getStatus();
    expect(status.coderpad.activeFile).toBe('main.py');
    expect(status.coderpad.syncedFilesCount).toBe(2);
    expect(status.coderpad.projectFilesCount).toBe(3);
  });

  it('captures tab audio, uploads utterances, updates detected questions, focuses PA on Answer, and tears down on 401', async () => {
    let return401 = false;
    const postedBodies: unknown[] = [];

    const h = createHarness(async (input, init) => {
      const url = String(input);
      if (return401) {
        return jsonResponse({ error: { code: 'unauthorized', message: 'Revoked' } }, 401);
      }
      if (url.endsWith('/api/page-watch/config')) {
        return jsonResponse({ voiceEnabled: true, coderpad: null, questions: [] });
      }
      if (url.endsWith('/api/page-watch/audio')) {
        postedBodies.push(init?.body ? JSON.parse(String(init.body)) : null);
        return jsonResponse({
          ok: true,
          source: 'tab-audio',
          speaker: 'other',
          verdict: 'send',
          reason: 'ok',
          ingested: true,
          transcribeMs: 120,
          detectedQuestions: [
            {
              id: 'q-1',
              text: 'What is the space complexity?',
              source: 'tab-audio',
              speaker: 'other',
              tabId: 10,
              tabLabel: 'CoderPad',
              createdAt: 3000,
            },
          ],
        });
      }
      if (url.includes('/api/page-watch/questions/q-1/focus-answer')) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    });

    h.storage.set('serverUrl', 'http://127.0.0.1:8787');
    h.storage.set('paxToken', 'pax_testtoken1234567890abcdef');
    h.storage.set('tokenPrefix', 'pax_testtoke');
    await h.controller.ensureHydrated();

    // Start tab audio -> ensures offscreen document, starts capture, sets REC badge
    const started = await h.controller.startTabAudio({ tabId: 10, includeMic: false });
    expect(started.ok).toBe(true);
    expect(h.offscreenOpen()).toBe(true);
    expect(
      h.offscreenMessages.some((m) => m.type === 'OFFSCREEN_START_AUDIO' && m.tabId === 10),
    ).toBe(true);
    expect(h.badges.some((b) => b.text === 'REC')).toBe(true);

    // Handle utterance -> uploads to /api/page-watch/audio -> stores detected question & updates CoderPad pill badge
    await h.controller.handleAudioUtterance({
      source: 'tab-audio',
      speaker: 'other',
      tabId: 10,
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1200,
      voicedMs: 900,
      speechEndedAtMs: 2900,
    });
    expect(postedBodies).toHaveLength(1);
    const stAfter = await h.controller.getStatus();
    expect(stAfter.detectedQuestions).toHaveLength(1);
    expect(stAfter.detectedQuestions[0]?.id).toBe('q-1');
    expect(
      h.tabMessages.some(
        (m) =>
          m.tabId === 10 &&
          m.message.type === 'CODERPAD_QUESTIONS_UPDATED' &&
          m.message.questionCount === 1,
      ),
    ).toBe(true);

    // Answer in PA -> calls focus-answer endpoint and focuses the open PA tab (#20)
    const ansRes = await h.controller.answerQuestionInPa('q-1');
    expect(ansRes.ok).toBe(true);
    expect(h.focusedTabs.some((f) => f.tabId === 20)).toBe(true);

    // 401 revocation -> immediately stops audio, closes offscreen document, clears token
    return401 = true;
    await h.controller.handleAudioUtterance({
      source: 'tab-audio',
      speaker: 'other',
      tabId: 10,
      audioBase64: 'AAAA',
      pcmBytes: 3200,
      durationMs: 1200,
      voicedMs: 900,
      speechEndedAtMs: 4000,
    });
    expect(h.offscreenOpen()).toBe(false);
    expect(h.storage.get('paxToken')).toBeUndefined();
    const stRevoked = await h.controller.getStatus();
    expect(stRevoked.paired).toBe(false);
    expect(stRevoked.audioTabs).toHaveLength(0);
    expect(stRevoked.audioTabId).toBeNull();
  });

  it('closes offscreen document when the last audio-captured tab closes', async () => {
    const h = createHarness(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/page-watch/config')) {
        return jsonResponse({ voiceEnabled: true, coderpad: null, questions: [] });
      }
      return jsonResponse({ ok: true });
    });
    h.storage.set('serverUrl', 'http://127.0.0.1:8787');
    h.storage.set('paxToken', 'pax_testtoken1234567890abcdef');
    await h.controller.ensureHydrated();

    await h.controller.startTabAudio({ tabId: 10, includeMic: false });
    expect(h.offscreenOpen()).toBe(true);

    await h.controller.handleTabRemoved(10);
    expect(h.offscreenOpen()).toBe(false);
    const st = await h.controller.getStatus();
    expect(st.audioTabId).toBeNull();
    expect(st.audioTabs).toHaveLength(0);
  });

  it('surfaces an actionable update message when CoderPad sync returns 404 from an older server', async () => {
    const h = createHarness(async () =>
      jsonResponse({ error: { code: 'not_found', message: 'Not found.' } }, 404),
    );
    h.storage.set('serverUrl', 'http://127.0.0.1:8787');
    h.storage.set('paxToken', 'pax_testtoken1234567890abcdef');
    await h.controller.ensureHydrated();

    const res = await h.controller.syncCoderPadSnapshot({
      pad_url: 'https://app.coderpad.io/PAD123',
      active_file: 'main.py',
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('404');
    expect(res.error).toContain('update and restart');
  });
});
