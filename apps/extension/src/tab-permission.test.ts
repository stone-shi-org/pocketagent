import { describe, expect, it, vi } from 'vitest';
import {
  classifyWatchableTabUrl,
  ensureActiveTabWatchPermission,
  ensureSidePanelMicPermission,
  formatContentScriptInjectError,
  formatTabAudioCaptureError,
  type MicPermissionNavigatorLike,
  type TabPermissionChromeLike,
} from './tab-permission.js';

describe('tab-permission helpers', () => {
  it('classifies http(s), file, empty, and restricted browser URLs', () => {
    expect(classifyWatchableTabUrl('https://leetcode.com/problems/two-sum/')).toEqual({
      kind: 'origin',
      origin: 'https://leetcode.com',
      originPattern: 'https://leetcode.com/*',
    });
    expect(classifyWatchableTabUrl('http://127.0.0.1:8787/#/notes')).toEqual({
      kind: 'origin',
      origin: 'http://127.0.0.1:8787',
      originPattern: 'http://127.0.0.1:8787/*',
    });
    expect(classifyWatchableTabUrl('file:///tmp/demo.html')).toEqual({ kind: 'file' });
    expect(classifyWatchableTabUrl(undefined)).toEqual({ kind: 'unknown' });

    const chromePage = classifyWatchableTabUrl('chrome://extensions');
    expect(chromePage.kind).toBe('restricted');
    if (chromePage.kind === 'restricted') {
      expect(chromePage.error).toContain('chrome://');
    }

    const webstore = classifyWatchableTabUrl('https://chromewebstore.google.com/detail/foo');
    expect(webstore.kind).toBe('restricted');
  });

  it('requests per-origin host permission when not already granted and succeeds when approved', async () => {
    const contains = vi.fn(async () => false);
    const request = vi.fn(async () => true);
    const chromeApi: TabPermissionChromeLike = {
      tabs: { query: vi.fn(async () => [{ id: 42, url: 'https://coderpad.io/sandbox' }]) },
      permissions: { contains, request },
    };

    const res = await ensureActiveTabWatchPermission(chromeApi);
    expect(res).toEqual({ ok: true, tabId: 42 });
    expect(contains).toHaveBeenCalledWith({ origins: ['https://coderpad.io/*'] });
    expect(request).toHaveBeenCalledWith({ origins: ['https://coderpad.io/*'] });
  });

  it('skips permissions.request when host permission is already granted', async () => {
    const contains = vi.fn(async () => true);
    const request = vi.fn(async () => false);
    const chromeApi: TabPermissionChromeLike = {
      tabs: { query: vi.fn(async () => [{ id: 7, url: 'https://meet.google.com/abc-defg-hij' }]) },
      permissions: { contains, request },
    };

    const res = await ensureActiveTabWatchPermission(chromeApi);
    expect(res).toEqual({ ok: true, tabId: 7 });
    expect(request).not.toHaveBeenCalled();
  });

  it('returns an actionable error when the user denies site access or is on a chrome:// page', async () => {
    const deniedApi: TabPermissionChromeLike = {
      tabs: { query: vi.fn(async () => [{ id: 9, url: 'https://example.com/page' }]) },
      permissions: {
        contains: vi.fn(async () => false),
        request: vi.fn(async () => false),
      },
    };
    const denied = await ensureActiveTabWatchPermission(deniedApi);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error).toContain('https://example.com');
    }

    const restrictedApi: TabPermissionChromeLike = {
      tabs: { query: vi.fn(async () => [{ id: 10, url: 'chrome://settings' }]) },
      permissions: {
        contains: vi.fn(async () => false),
        request: vi.fn(async () => true),
      },
    };
    const restricted = await ensureActiveTabWatchPermission(restrictedApi);
    expect(restricted.ok).toBe(false);
    expect(restrictedApi.permissions?.request).not.toHaveBeenCalled();
  });

  it('enhances raw Chrome host-permission injection errors with actionable guidance', () => {
    const webMsg = formatContentScriptInjectError(
      new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'),
      'https://example.com',
    );
    expect(webMsg).toContain('Reload the extension');

    const fileMsg = formatContentScriptInjectError(
      new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'),
      'file:///tmp/test.html',
    );
    expect(fileMsg).toContain('Allow access to file URLs');
  });

  it('enhances raw Chrome activeTab audio capture errors with context-menu instructions', () => {
    const activeTabErr = new Error(
      'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.',
    );

    const webMsg = formatTabAudioCaptureError(activeTabErr, 'https://meet.google.com/abc');
    expect(webMsg).toContain('PocketAgent: Capture Tab Audio');

    const chromeMsg = formatTabAudioCaptureError(activeTabErr, 'chrome://extensions');
    expect(chromeMsg).toContain('chrome://');
  });

  it('opens mic-permission.html when microphone state is prompt or getUserMedia throws Permission dismissed', async () => {
    const createTab = vi.fn(async () => ({}));
    const chromeApi: TabPermissionChromeLike = {
      runtime: { getURL: (p) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/${p}` },
      tabs: { query: vi.fn(async () => []), create: createTab },
    };

    const promptNav: MicPermissionNavigatorLike = {
      permissions: { query: vi.fn(async () => ({ state: 'prompt' as PermissionState })) },
      mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
    };
    const promptRes = await ensureSidePanelMicPermission(chromeApi, promptNav);
    expect(promptRes.ok).toBe(false);
    if (!promptRes.ok && promptRes.openedTab) {
      expect(promptRes.notice).toContain('Allow');
    } else {
      throw new Error('Expected openedTab result');
    }
    expect(createTab).toHaveBeenCalledWith({
      url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/mic-permission.html',
    });
    expect(promptNav.mediaDevices?.getUserMedia).not.toHaveBeenCalled();

    // When already granted, succeeds inline and stops tracks without opening a tab.
    createTab.mockClear();
    const stop = vi.fn();
    const grantedNav: MicPermissionNavigatorLike = {
      permissions: { query: vi.fn(async () => ({ state: 'granted' as PermissionState })) },
      mediaDevices: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop }] })) },
    };
    const grantedRes = await ensureSidePanelMicPermission(chromeApi, grantedNav);
    expect(grantedRes).toEqual({ ok: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(createTab).not.toHaveBeenCalled();

    // Fallback when Permissions API is absent and Side Panel throws Permission dismissed.
    const dismissedErr = Object.assign(new Error('Permission dismissed'), { name: 'NotAllowedError' });
    const fallbackNav: MicPermissionNavigatorLike = {
      mediaDevices: { getUserMedia: vi.fn(async () => { throw dismissedErr; }) },
    };
    const fallbackRes = await ensureSidePanelMicPermission(chromeApi, fallbackNav);
    expect(fallbackRes.ok).toBe(false);
    expect(createTab).toHaveBeenCalledOnce();
  });
});
