import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_INK_RESULT_EVENT,
  NATIVE_KEY_EVENT,
  NATIVE_NAVIGATE_EVENT,
  consumePendingNotesQuickCapture,
  getNativeBridge,
  installNativeBridgeHandlers,
  isNativeApp,
  nativeBridge,
  resetNativeBridgePendingState,
  resolveNativeTerminalSequence,
  subscribeNotesQuickCapture,
  type NativeCapabilities,
  type NativeInkSheetResult,
  type PocketAgentNativeBridge,
} from './native-bridge.js';
import {
  acquireNativeAudioSession,
  resetNativeAudioSessionLeases,
} from './audio/audio-context.js';
import { shouldOpenInkBreakoutInPlace } from './notes/breakout.js';

function createFakeWindow(bridge?: PocketAgentNativeBridge) {
  const target = new EventTarget();
  const addSpy = vi.spyOn(target, 'addEventListener');
  const removeSpy = vi.spyOn(target, 'removeEventListener');
  const win = {
    __pocketAgentNative: bridge,
    location: { hash: '#/', origin: 'https://hub.example.com', pathname: '/' },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  return { win, target, addSpy, removeSpy };
}

function makeMockBridge(caps: Partial<NativeCapabilities> = {}): {
  bridge: PocketAgentNativeBridge;
  setAudioActive: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  openWindow: ReturnType<typeof vi.fn>;
  setTerminalFocused: ReturnType<typeof vi.fn>;
  openServerSwitcher: ReturnType<typeof vi.fn>;
} {
  const setAudioActive = vi.fn();
  const notify = vi.fn();
  const openWindow = vi.fn();
  const setTerminalFocused = vi.fn();
  const openServerSwitcher = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ipados',
    appVersion: '0.1.0',
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: true,
      audioSession: true,
      pencilKit: false,
      liveActivities: false,
      ...caps,
    },
    setAudioActive,
    notify,
    openWindow,
    setTerminalFocused,
    openServerSwitcher,
  };
  return { bridge, setAudioActive, notify, openWindow, setTerminalFocused, openServerSwitcher };
}

describe('native-bridge (PA-335)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalKeyboardEvent = globalThis.KeyboardEvent;

  beforeEach(() => {
    resetNativeBridgePendingState();
    resetNativeAudioSessionLeases();
  });

  afterEach(() => {
    resetNativeAudioSessionLeases();
    resetNativeBridgePendingState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    (globalThis as unknown as { document: unknown }).document = originalDocument;
    (globalThis as unknown as { KeyboardEvent: unknown }).KeyboardEvent = originalKeyboardEvent;
  });

  it('is a strict no-op when window is undefined (Node/SSR)', () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    expect(isNativeApp()).toBe(false);
    expect(getNativeBridge()).toBeNull();
    expect(nativeBridge.isAvailable).toBe(false);
    expect(nativeBridge.platform).toBeNull();
    expect(nativeBridge.appVersion).toBeNull();
    expect(nativeBridge.capabilities).toEqual({
      localNotify: false,
      apns: false,
      multiWindow: false,
      audioSession: false,
      pencilKit: false,
      liveActivities: false,
    });
    expect(() => nativeBridge.setAudioActive(true)).not.toThrow();
    expect(() => nativeBridge.notify({ title: 'T', body: 'B', url: '/#/s/1' })).not.toThrow();
    expect(nativeBridge.openWindow('#/breakout/ink/v1')).toBe(false);
    expect(() => nativeBridge.setTerminalFocused(true)).not.toThrow();
    expect(() => nativeBridge.openServerSwitcher()).not.toThrow();
    expect(() => installNativeBridgeHandlers()()).not.toThrow();
  });

  it('is a strict no-op and attaches zero listeners in regular browsers without __pocketAgentNative', () => {
    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;

    expect(isNativeApp()).toBe(false);
    nativeBridge.setAudioActive(true);
    nativeBridge.notify({ title: 'Hi', body: 'Body', url: '/#/s/1' });
    expect(nativeBridge.openWindow('#/breakout/notes/v1')).toBe(false);
    nativeBridge.setTerminalFocused(true);
    nativeBridge.openServerSwitcher();

    const unsubKey = nativeBridge.onNativeKey(() => {});
    const unsubNav = nativeBridge.onNavigate(() => {});
    const unsubAll = installNativeBridgeHandlers();
    expect(addSpy).not.toHaveBeenCalled();

    unsubKey();
    unsubNav();
    unsubAll();
  });

  it('forwards calls when window.__pocketAgentNative is present and respects capabilities', () => {
    const mock = makeMockBridge();
    const { win } = createFakeWindow(mock.bridge);
    (globalThis as unknown as { window: unknown }).window = win;

    expect(isNativeApp()).toBe(true);
    expect(nativeBridge.platform).toBe('ipados');
    expect(nativeBridge.appVersion).toBe('0.1.0');

    nativeBridge.setAudioActive(true);
    nativeBridge.setAudioActive(false);
    expect(mock.setAudioActive).toHaveBeenNthCalledWith(1, true);
    expect(mock.setAudioActive).toHaveBeenNthCalledWith(2, false);

    nativeBridge.notify({ title: 'Need ok', body: 'ls', url: '/#/s/1', tag: 'a-1', kind: 'approval' });
    expect(mock.notify).toHaveBeenCalledWith({
      title: 'Need ok',
      body: 'ls',
      url: '/#/s/1',
      tag: 'a-1',
      kind: 'approval',
    });

    expect(nativeBridge.openWindow('#/breakout/ink/v1')).toBe(true);
    expect(mock.openWindow).toHaveBeenCalledWith('#/breakout/ink/v1');

    nativeBridge.setTerminalFocused(true);
    expect(mock.setTerminalFocused).toHaveBeenCalledWith(true);

    nativeBridge.openServerSwitcher();
    expect(mock.openServerSwitcher).toHaveBeenCalledTimes(1);

    // Disabled capabilities suppress forwarding without throwing.
    const limited = makeMockBridge({ audioSession: false, localNotify: false, multiWindow: false });
    win.__pocketAgentNative = limited.bridge;
    nativeBridge.setAudioActive(true);
    nativeBridge.notify({ title: 'No', body: 'No', url: '/#/s/1' });
    expect(nativeBridge.openWindow('#/breakout/ink/v1')).toBe(false);
    expect(limited.setAudioActive).not.toHaveBeenCalled();
    expect(limited.notify).not.toHaveBeenCalled();
    expect(limited.openWindow).not.toHaveBeenCalled();
  });

  it('resolves terminal control sequences for hardware key payloads', () => {
    expect(resolveNativeTerminalSequence({ key: 'Escape' })).toBe('\x1b');
    expect(resolveNativeTerminalSequence({ key: 'c', ctrlKey: true })).toBe('\x03');
    expect(resolveNativeTerminalSequence({ key: 'd', ctrlKey: true })).toBe('\x04');
    expect(resolveNativeTerminalSequence({ key: 'z', ctrlKey: true })).toBe('\x1a');
    expect(resolveNativeTerminalSequence({ key: 'l', ctrlKey: true })).toBe('\x0c');
    expect(resolveNativeTerminalSequence({ key: 'r', ctrlKey: true })).toBe('\x12');
    expect(resolveNativeTerminalSequence({ key: 'k', metaKey: true })).toBeNull();
    expect(resolveNativeTerminalSequence({ key: 'Escape', sequence: '\x1b' })).toBe('\x1b');
  });

  it('handles pocketagent:navigate routes, rejects unsafe routes, and queues quick-capture', () => {
    const mock = makeMockBridge();
    const { win } = createFakeWindow(mock.bridge);
    (globalThis as unknown as { window: unknown }).window = win;

    const cleanup = installNativeBridgeHandlers();
    try {
      win.dispatchEvent(new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '#/hub/agents' } }));
      expect(win.location.hash).toBe('#/hub/agents');

      win.dispatchEvent(new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '/#/s/42' } }));
      expect(win.location.hash).toBe('#/s/42');

      // Unsafe routes are ignored.
      win.dispatchEvent(new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: 'javascript:alert(1)' } }));
      win.dispatchEvent(new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '//evil.com' } }));
      expect(win.location.hash).toBe('#/s/42');

      // Quick capture queues until a listener/consumer consumes it.
      const onCapture = vi.fn();
      const unsubCapture = subscribeNotesQuickCapture(onCapture);
      win.dispatchEvent(
        new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '#/', action: 'quick-capture' } }),
      );
      expect(win.location.hash).toBe('#/');
      expect(onCapture).toHaveBeenCalledTimes(1);
      expect(consumePendingNotesQuickCapture()).toBe(true);
      expect(consumePendingNotesQuickCapture()).toBe(false);
      unsubCapture();
    } finally {
      cleanup();
    }
  });

  it('dispatches fallback synthetic keydown only when no listener prevents pocketagent:native-key', async () => {
    const mock = makeMockBridge();
    const { win } = createFakeWindow(mock.bridge);
    const activeEl = new EventTarget();
    const keydownSpy = vi.fn();
    activeEl.addEventListener('keydown', keydownSpy);

    class FakeKeyboardEvent extends Event {
      readonly key: string;
      readonly code: string;
      readonly ctrlKey: boolean;
      constructor(type: string, init: KeyboardEventInit = {}) {
        super(type, init);
        this.key = init.key ?? '';
        this.code = init.code ?? '';
        this.ctrlKey = Boolean(init.ctrlKey);
      }
    }

    (globalThis as unknown as { window: unknown }).window = win;
    (globalThis as unknown as { document: unknown }).document = { activeElement: activeEl };
    (globalThis as unknown as { KeyboardEvent: unknown }).KeyboardEvent = FakeKeyboardEvent;

    const cleanup = installNativeBridgeHandlers();
    try {
      // Unhandled event -> forwarded to document.activeElement.
      win.dispatchEvent(
        new CustomEvent(NATIVE_KEY_EVENT, {
          detail: { key: 'Escape', code: 'Escape' },
          cancelable: true,
        }),
      );
      await Promise.resolve();
      expect(keydownSpy).toHaveBeenCalledTimes(1);
      expect((keydownSpy.mock.calls[0]![0] as FakeKeyboardEvent).key).toBe('Escape');

      // Consumed by TerminalPage -> suppressed from fallback dispatch.
      keydownSpy.mockClear();
      const unsubTerm = nativeBridge.onNativeKey((_detail, ev) => ev.preventDefault());
      win.dispatchEvent(
        new CustomEvent(NATIVE_KEY_EVENT, {
          detail: { key: 'c', code: 'KeyC', ctrlKey: true },
          cancelable: true,
        }),
      );
      await Promise.resolve();
      expect(keydownSpy).not.toHaveBeenCalled();
      unsubTerm();
    } finally {
      cleanup();
    }
  });

  it('ref-counts native AVAudioSession leases and stays idle when no bridge is present', () => {
    // No bridge -> no-op.
    const { win } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    const noop = acquireNativeAudioSession();
    noop();

    // With bridge -> activates on first lease, deactivates only on final release.
    const mock = makeMockBridge();
    win.__pocketAgentNative = mock.bridge;
    const releaseA = acquireNativeAudioSession();
    const releaseB = acquireNativeAudioSession();
    expect(mock.setAudioActive).toHaveBeenCalledTimes(1);
    expect(mock.setAudioActive).toHaveBeenLastCalledWith(true);

    releaseA();
    releaseA(); // idempotent
    expect(mock.setAudioActive).toHaveBeenCalledTimes(1);

    releaseB();
    expect(mock.setAudioActive).toHaveBeenCalledTimes(2);
    expect(mock.setAudioActive).toHaveBeenLastCalledWith(false);
  });

  it('allows multi-window Ink breakout on native iPadOS despite coarse pointer', () => {
    const ipadNative = {
      matchMedia: (q: string) => ({ matches: q.includes('pointer: coarse') }),
      __pocketAgentNative: { capabilities: { multiWindow: true } },
    };
    expect(shouldOpenInkBreakoutInPlace(ipadNative)).toBe(false);

    const ipadSafari = {
      matchMedia: (q: string) => ({ matches: q.includes('pointer: coarse') }),
    };
    expect(shouldOpenInkBreakoutInPlace(ipadSafari)).toBe(true);
  });

  it('keeps openNativeInkSheet a strict no-op without __pocketAgentNative or pencilKit capability (PA-336)', async () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    await expect(nativeBridge.openNativeInkSheet()).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });

    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    await expect(nativeBridge.openNativeInkSheet({ title: 'Test' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    expect(addSpy).not.toHaveBeenCalled();

    const openNativeInkSheet = vi.fn();
    const withoutCap = makeMockBridge({ pencilKit: false });
    withoutCap.bridge.openNativeInkSheet = openNativeInkSheet;
    win.__pocketAgentNative = withoutCap.bridge;
    await expect(nativeBridge.openNativeInkSheet()).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    expect(openNativeInkSheet).not.toHaveBeenCalled();

    const doneResult: NativeInkSheetResult = {
      requestId: 'ink_1',
      status: 'done',
      pngBase64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      widthPx: 64,
      heightPx: 64,
      scale: 2,
      canvasWidthPt: 820,
      canvasHeightPt: 1080,
      boundsPt: { x: 0, y: 0, width: 32, height: 32 },
      strokeCount: 1,
      pointCount: 2,
      exportDurationMs: 3.2,
      background: 'white',
      createdAt: '2026-12-24T08:00:00.000Z',
    };
    const withCap = makeMockBridge({ pencilKit: true });
    withCap.bridge.openNativeInkSheet = vi.fn().mockResolvedValue(doneResult);
    win.__pocketAgentNative = withCap.bridge;
    await expect(nativeBridge.openNativeInkSheet({ title: 'Sketch' })).resolves.toEqual(doneResult);
    expect(withCap.bridge.openNativeInkSheet).toHaveBeenCalledWith({ title: 'Sketch' });

    withCap.bridge.openNativeInkSheet = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(nativeBridge.openNativeInkSheet()).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'failed',
    });
  });

  it('installs BridgeScript.js openNativeInkSheet with lazy listener cleanup and title sanitization (PA-336)', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: unknown[] = [];
    const { win, addSpy, removeSpy } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw)),
          },
        },
      },
    });
    const config = {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: true,
        audioSession: true,
        pencilKit: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    expect(addSpy).not.toHaveBeenCalled();
    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.pencilKit).toBe(true);

    const pending = installed.openNativeInkSheet!({
      requestId: 'ink_req_1',
      title: 'Hello\n\tWorld',
      background: 'transparent',
      drawingPolicy: 'pencilOnly',
    });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([
      {
        type: 'openNativeInkSheet',
        requestId: 'ink_req_1',
        includeVectorStrokes: true,
        title: 'Hello World',
        background: 'transparent',
        drawingPolicy: 'pencilOnly',
      },
    ]);

    sandboxWin.dispatchEvent(
      new CustomEvent(NATIVE_INK_RESULT_EVENT, {
        detail: { requestId: 'ink_req_1', status: 'cancelled', reason: 'user' },
      }),
    );
    await expect(pending).resolves.toEqual({
      requestId: 'ink_req_1',
      status: 'cancelled',
      reason: 'user',
    });
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps Live Activity bridge methods strict no-ops when liveActivities capability is false (PA-338)', () => {
    const syncSpy = vi.fn();
    const endSpy = vi.fn();
    const { bridge: disabled } = makeMockBridge({ liveActivities: false });
    disabled.syncLiveActivity = syncSpy;
    disabled.endLiveActivity = endSpy;
    const { win: disabledWin } = createFakeWindow(disabled);
    (globalThis as unknown as { window: unknown }).window = disabledWin;

    nativeBridge.syncLiveActivity({
      activityKind: 'agent',
      targetId: 'sess-1',
      displayTitle: 'Refactor',
      deepLinkHash: '#/s/sess-1',
      phase: 'running',
    });
    nativeBridge.endLiveActivity({ activityKind: 'agent', targetId: 'sess-1' });
    expect(syncSpy).not.toHaveBeenCalled();
    expect(endSpy).not.toHaveBeenCalled();

    const { bridge: enabled } = makeMockBridge({ liveActivities: true });
    enabled.syncLiveActivity = syncSpy;
    enabled.endLiveActivity = endSpy;
    const { win: enabledWin } = createFakeWindow(enabled);
    (globalThis as unknown as { window: unknown }).window = enabledWin;

    nativeBridge.syncLiveActivity({
      activityKind: 'ci',
      targetId: 'watch-1',
      displayTitle: 'PA-PD-42',
      deepLinkHash: '#/s/sess-1',
      phase: 'running',
      progressPct: 55,
    });
    nativeBridge.endLiveActivity({ activityKind: 'ci', targetId: 'watch-1', phase: 'passed' });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(endSpy).toHaveBeenCalledTimes(1);
  });
});
