import { describe, expect, it } from 'vitest';
import { registerBackgroundServiceWorker } from './background.js';
import type { ExtensionMessage } from './messages.js';

interface MockChromeEnv {
  chromeApi: typeof chrome;
  dispatchRuntimeMessage: (
    msg: ExtensionMessage,
    sender?: chrome.runtime.MessageSender,
  ) => Promise<unknown>;
  triggerContextMenuClick: (
    info: chrome.contextMenus.OnClickData,
    tab?: chrome.tabs.Tab,
  ) => void;
  contextMenuCreated: Array<Record<string, unknown>>;
  updatedTabs: Array<{ tabId: number; update: { active?: boolean; url?: string } }>;
  badgeCalls: Array<{ tabId?: number; text?: string; color?: string }>;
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
  const contextMenuClickListeners: Array<
    (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void
  > = [];
  const contextMenuCreated: Array<Record<string, unknown>> = [];
  const updatedTabs: Array<{ tabId: number; update: { active?: boolean; url?: string } }> = [];
  const badgeCalls: Array<{ tabId?: number; text?: string; color?: string }> = [];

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
      update: async (tabId: number, update: { active?: boolean; url?: string }) => {
        updatedTabs.push({ tabId, update });
        return mockTabs[0];
      },
      create: async () => mockTabs[0],
      onUpdated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    windows: {
      update: async () => ({}),
    },
    action: {
      setBadgeText: async (details: { text: string; tabId?: number }) => {
        badgeCalls.push({ tabId: details.tabId, text: details.text });
      },
      setBadgeBackgroundColor: async (details: { color: string; tabId?: number }) => {
        badgeCalls.push({ tabId: details.tabId, color: details.color });
      },
    },
    scripting: {
      executeScript: async () => [
        {
          frameId: 0,
          result: {
            ok: true,
            title: 'Extracted Blog Post',
            url: 'https://blog.example.com/attention',
            siteName: 'Example AI',
            byline: 'Ada Lovelace',
            content: 'Detailed explanation of scaled dot-product attention from the live DOM.',
            selection: 'Scaled dot-product attention divides by sqrt(d_k).',
          },
        },
      ],
    },
    contextMenus: {
      removeAll: (cb?: () => void) => {
        contextMenuCreated.length = 0;
        cb?.();
      },
      create: (opts: Record<string, unknown>, cb?: () => void) => {
        contextMenuCreated.push(opts);
        cb?.();
      },
      onClicked: {
        addListener: (fn: (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) => {
          contextMenuClickListeners.push(fn);
        },
      },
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
    updatedTabs,
    badgeCalls,
    triggerContextMenuClick: (info, tab) => {
      for (const fn of contextMenuClickListeners) fn(info, tab);
    },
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

  it('registers dynamic clip context menus and handles page, selection, link, and ingest clicks', async () => {
    const env = createMockChrome();
    const clipRequests: Array<Record<string, unknown>> = [];

    registerBackgroundServiceWorker(env.chromeApi, async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/page-watch/pair/exchange')) {
        return new Response(
          JSON.stringify({
            token: 'pax_cliptesttoken1234567890abcdef',
            client: {
              id: 'c2',
              label: 'Clip Chrome',
              tokenPrefix: 'pax_cliptest',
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
          JSON.stringify({
            voiceEnabled: false,
            coderpad: null,
            questions: [],
            vaults: [
              { id: 'v_know', name: 'Knowledge and Learn', knowledgeEnabled: true },
              { id: 'v_other', name: 'Work Notes', knowledgeEnabled: false },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/page-watch/clip')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        clipRequests.push(body);
        return new Response(
          JSON.stringify({
            ok: true,
            vaultId: String(body.vaultId ?? 'v_know'),
            vaultName: body.vaultId === 'v_other' ? 'Work Notes' : 'Knowledge and Learn',
            path: 'raw/2026-12-23-extracted-blog-post.md',
            title: String(body.title ?? 'Extracted Blog Post'),
            deduplicated: false,
            wordCount: 42,
            extractor: body.mode === 'selection' ? 'browser_selection' : 'browser_dom',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    // Default unpaired menu uses generic "Knowledge Vault" label.
    expect(env.contextMenuCreated.map((m) => m.id)).toEqual([
      'pocketagent-clip-selection',
      'pocketagent-clip-link',
      'pocketagent-clip-page',
      'pocketagent-clip-page-ingest',
      'pocketagent-menu-separator',
      'pocketagent-capture-tab-audio',
    ]);

    await env.dispatchRuntimeMessage({
      type: 'PAIR_EXTENSION',
      serverUrl: 'http://127.0.0.1:8787',
      code: 'CLIP-1234',
      label: 'Clip Chrome',
    });
    await env.dispatchRuntimeMessage({ type: 'FETCH_CONFIG' });

    // Menu titles update dynamically to name the Knowledge-enabled vault.
    expect(
      env.contextMenuCreated.find((m) => m.id === 'pocketagent-clip-page')?.title,
    ).toBe('Clip page to Knowledge and Learn');
    expect(
      env.contextMenuCreated.find((m) => m.id === 'pocketagent-clip-selection')?.title,
    ).toBe('Clip selection to Knowledge and Learn');
    expect(
      env.contextMenuCreated.find((m) => m.id === 'pocketagent-clip-link')?.title,
    ).toBe('Clip link to Knowledge and Learn');

    // Right-click "Clip page & ingest with AI" clips live DOM and navigates PA tab to ?ingest=1.
    env.triggerContextMenuClick(
      {
        menuItemId: 'pocketagent-clip-page-ingest',
        pageUrl: 'https://blog.example.com/attention',
      },
      { id: 10, url: 'https://blog.example.com/attention', title: 'Attention Post' },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(clipRequests).toHaveLength(1);
    expect(clipRequests[0]).toMatchObject({
      vaultId: 'v_know',
      mode: 'page',
      url: 'https://blog.example.com/attention',
      title: 'Extracted Blog Post',
      siteName: 'Example AI',
      content: 'Detailed explanation of scaled dot-product attention from the live DOM.',
    });
    expect(env.updatedTabs.at(-1)).toEqual({
      tabId: 2,
      update: {
        active: true,
        url: 'http://127.0.0.1:8787/#/notes/v_know/raw%2F2026-12-23-extracted-blog-post.md?ingest=1',
      },
    });
    expect(env.badgeCalls.some((b) => b.tabId === 10 && b.text === 'OK')).toBe(true);

    // Changing default clip vault updates menu labels and subsequent selection/link clips.
    await env.dispatchRuntimeMessage({ type: 'SET_DEFAULT_CLIP_VAULT', vaultId: 'v_other' });
    expect(
      env.contextMenuCreated.find((m) => m.id === 'pocketagent-clip-page')?.title,
    ).toBe('Clip page to Work Notes');

    env.triggerContextMenuClick(
      {
        menuItemId: 'pocketagent-clip-selection',
        pageUrl: 'https://blog.example.com/attention',
        selectionText: 'Selected insight',
      },
      { id: 10, url: 'https://blog.example.com/attention', title: 'Attention Post' },
    );
    await new Promise((r) => setTimeout(r, 20));
    env.triggerContextMenuClick(
      {
        menuItemId: 'pocketagent-clip-link',
        linkUrl: 'https://arxiv.org/abs/2501.00001',
      },
      { id: 10, url: 'https://blog.example.com/attention' },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(clipRequests).toHaveLength(3);
    expect(clipRequests[1]).toMatchObject({
      vaultId: 'v_other',
      mode: 'selection',
      selection: 'Selected insight',
    });
    expect(clipRequests[2]).toMatchObject({
      vaultId: 'v_other',
      mode: 'link',
      url: 'https://arxiv.org/abs/2501.00001',
    });
  });
});
