import { describe, expect, it } from 'vitest';
import { registerBackgroundServiceWorker } from './background.js';
import type { ExtensionMessage } from './messages.js';

interface MockChromeEnv {
  chromeApi: typeof chrome;
  dispatchRuntimeMessage: (
    msg: ExtensionMessage,
    sender?: chrome.runtime.MessageSender,
  ) => Promise<unknown>;
  contextMenuCreated: Array<Record<string, unknown>>;
}

function createMockChrome(): MockChromeEnv {
  const localStore = new Map<string, unknown>();
  const sessionStore = new Map<string, unknown>();
  const messageListeners: Array<
    (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => boolean | void
  > = [];
  const contextMenuCreated: Array<Record<string, unknown>> = [];

  const mockTabs: chrome.tabs.Tab[] = [
    {
      id: 1,
      url: 'https://app.coderpad.io/DEMO',
      title: 'CoderPad Demo',
      active: true,
      windowId: 100,
    },
    {
      id: 2,
      url: 'http://127.0.0.1:8787/#/notes/vault-a',
      title: 'PocketAgent',
      active: false,
      windowId: 100,
    },
  ];

  const chromeApi = {
    runtime: {
      id: 'abcdefghijklmnopabcdefghijklmnop',
      lastError: undefined,
      getURL: (p: string) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${p}`,
      getContexts: async () => [],
      sendMessage: async () => ({ ok: true }),
      onInstalled: { addListener: () => {} },
      onMessage: {
        addListener: (fn: (typeof messageListeners)[number]) => {
          messageListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        get: async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (localStore.has(k)) out[k] = localStore.get(k);
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) localStore.set(k, v);
        },
        remove: async (keys: string[]) => {
          for (const k of keys) localStore.delete(k);
        },
      },
      session: {
        get: async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) if (sessionStore.has(k)) out[k] = sessionStore.get(k);
          return out;
        },
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) sessionStore.set(k, v);
        },
        remove: async (keys: string[]) => {
          for (const k of keys) sessionStore.delete(k);
        },
      },
    },
    tabs: {
      query: async (info: { active?: boolean; url?: string | string[] }) => {
        if (info.active) return mockTabs.filter((t) => t.active);
        if (info.url) {
          const pats = Array.isArray(info.url) ? info.url : [info.url];
          return mockTabs.filter((t) =>
            pats.some((p) => typeof t.url === 'string' && t.url.startsWith(p.replace(/\*$/, ''))),
          );
        }
        return [...mockTabs];
      },
      sendMessage: async () => ({ ok: true }),
      update: async () => mockTabs[0],
      create: async () => mockTabs[0],
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    contextMenus: {
      removeAll: (cb?: () => void) => cb?.(),
      create: (opts: Record<string, unknown>, cb?: () => void) => {
        contextMenuCreated.push(opts);
        cb?.();
      },
      onClicked: { addListener: () => {} },
    },
    tabCapture: {
      getMediaStreamId: async () => 'stream-mock',
    },
    offscreen: {
      createDocument: async () => {},
      closeDocument: async () => {},
    },
  } as unknown as typeof chrome;

  return {
    chromeApi,
    contextMenuCreated,
    dispatchRuntimeMessage: (msg, sender = {}) =>
      new Promise((resolve) => {
        for (const fn of messageListeners) {
          fn(msg, sender, (resp) => resolve(resp));
        }
      }),
  };
}

describe('MV3 background service worker wiring', () => {
  it('registers context menu without any Chrome Side Panel APIs and routes GET_STATUS + CODERPAD_SYNC_SNAPSHOT', async () => {
    const env = createMockChrome();
    let sawCoderPadSync = false;

    const controller = registerBackgroundServiceWorker(env.chromeApi, async (input) => {
      const url = String(input);
      if (url.endsWith('/api/page-watch/pair/exchange')) {
        return new Response(
          JSON.stringify({
            token: 'pax_bgtesttoken1234567890abcdef',
            client: {
              id: 'c1',
              label: 'BG Chrome',
              tokenPrefix: 'pax_bgtestto',
              createdAt: 1000,
              lastSeenAt: null,
              lastSeenIp: null,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/page-watch/config')) {
        return new Response(
          JSON.stringify({ voiceEnabled: true, coderpad: null, questions: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/page-watch/coderpad/sync')) {
        sawCoderPadSync = true;
        return new Response(
          JSON.stringify({
            ok: true,
            padKey: 'demo',
            lastSyncAt: 2000,
            activeFile: 'solution.py',
            syncedFilesCount: 1,
            projectFilesCount: 1,
            changedFiles: ['solution.py'],
            totalSyncs: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    expect(controller).toBeDefined();
    // Never touches chrome.sidePanel (removed from manifest and runtime)
    expect('sidePanel' in env.chromeApi).toBe(false);
    expect(env.contextMenuCreated.some((m) => m.id === 'pocketagent-capture-tab-audio')).toBe(true);

    const paired = (await env.dispatchRuntimeMessage({
      type: 'PAIR_EXTENSION',
      serverUrl: 'http://127.0.0.1:8787',
      code: 'WXYZ-6789',
      label: 'BG Chrome',
    })) as { ok: boolean };
    expect(paired.ok).toBe(true);

    const syncResp = (await env.dispatchRuntimeMessage(
      {
        type: 'CODERPAD_SYNC_SNAPSHOT',
        payload: {
          pad_url: 'https://app.coderpad.io/DEMO',
          active_file: 'solution.py',
          files: [{ path: 'solution.py', content: 'print("hi")' }],
        },
      },
      { tab: { id: 1, url: 'https://app.coderpad.io/DEMO' } },
    )) as { ok: boolean };
    expect(syncResp.ok).toBe(true);
    expect(sawCoderPadSync).toBe(true);

    const status = (await env.dispatchRuntimeMessage({ type: 'GET_STATUS' })) as {
      paired: boolean;
      coderpad: { activeFile: string | null; syncedFilesCount: number };
      paTab: { tabId: number; pageKind: string } | null;
    };
    expect(status.paired).toBe(true);
    expect(status.coderpad.activeFile).toBe('solution.py');
    expect(status.coderpad.syncedFilesCount).toBe(1);
    expect(status.paTab).toMatchObject({ tabId: 2, pageKind: 'notes' });
  });
});
