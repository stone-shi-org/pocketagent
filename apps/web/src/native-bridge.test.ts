import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_COMMAND_PALETTE_PAYLOAD_BYTES,
  MAX_OFFLINE_NOTE_MARKDOWN_BYTES,
  MAX_OFFLINE_NOTE_PAYLOAD_BYTES,
  MAX_SPOTLIGHT_PAYLOAD_BYTES,
  MAX_TOAST_MESSAGE_LENGTH,
  MAX_WINDOW_SUBTITLE_LENGTH,
  MAX_WINDOW_TITLE_LENGTH,
  NATIVE_ATTENTION_INBOX_ACTION_EVENT,
  NATIVE_CHROME_ACTION_EVENT,
  NATIVE_COMMAND_PALETTE_RESYNC_EVENT,
  NATIVE_DIFF_ASK_AGENT_EVENT,
  NATIVE_DROP_EVENT,
  NATIVE_INK_RESULT_EVENT,
  NATIVE_PDF_INK_RESULT_EVENT,
  NATIVE_KEY_EVENT,
  NATIVE_LIVE_TEXT_RESULT_EVENT,
  NATIVE_NAVIGATE_EVENT,
  NATIVE_NETWORK_CHANGE_EVENT,
  NATIVE_OFFLINE_NOTES_RESYNC_EVENT,
  NATIVE_PDF_ANNOTATOR_RESULT_EVENT,
  NATIVE_QUICKLOOK_RESULT_EVENT,
  NATIVE_SCAN_RESULT_EVENT,
  NATIVE_SPOTLIGHT_RESYNC_EVENT,
  NATIVE_TERMINAL_ZOOM_EVENT,
  acquireNativeKeepAwake,
  clearPendingDiffAskAgent,
  clearPendingOpenDailyNote,
  clearPendingVoiceAssist,
  consumePendingDiffAskAgent,
  consumePendingNotesQuickCapture,
  consumePendingOpenDailyNote,
  consumePendingPlannerChatVoiceStart,
  consumePendingScanDocument,
  consumePendingVoiceAssist,
  formatTerminalDiffPromptPaste,
  getNativeBridge,
  hasUnpairedSurrogate,
  installNativeBridgeHandlers,
  isNativeApp,
  nativeBridge,
  peekPendingDiffAskAgent,
  requestPlannerChatVoiceStart,
  resetNativeBridgePendingState,
  resetNativeKeepAwakeLeases,
  resolveNativeTerminalSequence,
  subscribeDiffAskAgent,
  subscribeNotesQuickCapture,
  subscribeOpenDailyNote,
  subscribePlannerChatVoiceStart,
  subscribeScanDocument,
  subscribeVoiceAssist,
  truncateSafeUnicode,
  utf8ByteLength,
  type NativeCapabilities,
  type NativeChromeActionDetail,
  type NativeCommandPaletteItem,
  type NativeDocumentScanResult,
  type NativeDropEventDetail,
  type NativeHapticStyle,
  type NativeInkSheetResult,
  type NativeLiveTextScanResult,
  type NativeNetworkChangeDetail,
  type NativeOfflineNoteSyncPayload,
  type NativeQuickLookResult,
  type NativeTerminalZoomDetail,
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
  const win: {
    __pocketAgentNative: PocketAgentNativeBridge | undefined;
    pocketAgentNative?: PocketAgentNativeBridge;
    location: { hash: string; origin: string; pathname: string };
    addEventListener: typeof target.addEventListener;
    removeEventListener: typeof target.removeEventListener;
    dispatchEvent: typeof target.dispatchEvent;
  } = {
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
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight: false,
      haptics: false,
      nativeChrome: false,
      quickLook: false,
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
      liveTextScanner: false,
      pipStatusMonitor: false,
      diffViewer: false,
      terminalControls: false,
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
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight: false,
      haptics: false,
      nativeChrome: false,
      quickLook: false,
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
      liveTextScanner: false,
      pipStatusMonitor: false,
      diffViewer: false,
      terminalControls: false,
      pdfAnnotator: false,
    });
    expect(() => nativeBridge.setAudioActive(true)).not.toThrow();
    expect(() => nativeBridge.notify({ title: 'T', body: 'B', url: '/#/s/1' })).not.toThrow();
    expect(nativeBridge.openWindow('#/breakout/ink/v1')).toBe(false);
    expect(() => nativeBridge.setTerminalFocused(true)).not.toThrow();
    expect(() => nativeBridge.openServerSwitcher()).not.toThrow();
    expect(() => nativeBridge.haptic('light')).not.toThrow();
    expect(() => nativeBridge.setSwipeBackEnabled(true)).not.toThrow();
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
    nativeBridge.haptic('medium');
    nativeBridge.setSwipeBackEnabled(true);

    const unsubKey = nativeBridge.onNativeKey(() => {});
    const unsubNav = nativeBridge.onNavigate(() => {});
    const unsubSpotlightResync = nativeBridge.onSpotlightResync(() => {});
    const unsubAll = installNativeBridgeHandlers();
    expect(addSpy).not.toHaveBeenCalled();

    unsubKey();
    unsubNav();
    unsubSpotlightResync();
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

      // PA-353: Voice assist (`pocketagent://voice`) queues and notifies listeners.
      const onVoice = vi.fn();
      const unsubVoice = subscribeVoiceAssist(onVoice);
      win.dispatchEvent(
        new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '#/h/dev02', action: 'voice' } }),
      );
      expect(win.location.hash).toBe('#/h/dev02');
      expect(onVoice).toHaveBeenCalledTimes(1);
      expect(consumePendingVoiceAssist()).toBe(true);
      expect(consumePendingVoiceAssist()).toBe(false);

      // Pending voice assist and planner-chat voice start clear cleanly on logout.
      win.dispatchEvent(
        new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '#/', action: 'voice' } }),
      );
      const onChatVoice = vi.fn();
      const unsubChatVoice = subscribePlannerChatVoiceStart(onChatVoice);
      requestPlannerChatVoiceStart('chat-42');
      expect(onChatVoice).toHaveBeenCalledWith('chat-42');
      expect(consumePendingPlannerChatVoiceStart('chat-99')).toBe(false);
      expect(consumePendingPlannerChatVoiceStart('chat-42')).toBe(true);
      expect(consumePendingPlannerChatVoiceStart('chat-42')).toBe(false);
      requestPlannerChatVoiceStart('chat-42');
      clearPendingVoiceAssist();
      expect(consumePendingVoiceAssist()).toBe(false);
      expect(consumePendingPlannerChatVoiceStart('chat-42')).toBe(false);
      unsubChatVoice();
      unsubVoice();

      // PA-353: Open Daily Note (`pocketagent://daily-note`) queues and notifies listeners.
      const onDaily = vi.fn();
      const unsubDaily = subscribeOpenDailyNote(onDaily);
      win.dispatchEvent(
        new CustomEvent(NATIVE_NAVIGATE_EVENT, {
          detail: { route: '#/notes/v-1?date=today', action: 'daily-note' },
        }),
      );
      expect(win.location.hash).toBe('#/notes/v-1?date=today');
      expect(onDaily).toHaveBeenCalledTimes(1);
      expect(consumePendingOpenDailyNote()).toBe(true);
      expect(consumePendingOpenDailyNote()).toBe(false);
      win.dispatchEvent(
        new CustomEvent(NATIVE_NAVIGATE_EVENT, { detail: { route: '#/', action: 'daily-note' } }),
      );
      clearPendingOpenDailyNote();
      expect(consumePendingOpenDailyNote()).toBe(false);
      unsubDaily();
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

  it('keeps openDocumentScanner a strict no-op in regular browsers and forwards when supported (PA-349)', async () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    await expect(nativeBridge.openDocumentScanner({ outputFormat: 'pdf' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });

    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    await expect(nativeBridge.openDocumentScanner({ outputFormat: 'jpeg', maxPages: 4 })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    expect(addSpy).not.toHaveBeenCalled();

    const scanSpy = vi.fn();
    const withoutCap = makeMockBridge({ documentScanner: false });
    withoutCap.bridge.openDocumentScanner = scanSpy;
    win.__pocketAgentNative = withoutCap.bridge;
    await expect(nativeBridge.openDocumentScanner({ outputFormat: 'pdf' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    expect(scanSpy).not.toHaveBeenCalled();

    const donePDF: NativeDocumentScanResult = {
      requestId: 'scan_1',
      status: 'done',
      outputFormat: 'pdf',
      mimeType: 'application/pdf',
      pdfBase64: 'JVBERi0xLjQK',
      byteLength: 9,
      pageCount: 2,
      scannedPageCount: 2,
      truncated: false,
      createdAt: '2026-12-25T00:00:00.000Z',
    };
    const withCap = makeMockBridge({ documentScanner: true });
    withCap.bridge.openDocumentScanner = vi.fn().mockResolvedValue(donePDF);
    win.__pocketAgentNative = withCap.bridge;
    await expect(
      nativeBridge.openDocumentScanner({ requestId: 'scan_1', outputFormat: 'pdf', maxPages: 8 }),
    ).resolves.toEqual(donePDF);
    expect(withCap.bridge.openDocumentScanner).toHaveBeenCalledWith({
      requestId: 'scan_1',
      outputFormat: 'pdf',
      maxPages: 8,
    });

    withCap.bridge.openDocumentScanner = vi.fn().mockRejectedValue(new Error('camera error'));
    await expect(nativeBridge.openDocumentScanner({ outputFormat: 'pdf' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'failed',
    });
  });

  it('keeps syncSpotlightItems a strict no-op in regular browsers and strips extra fields when enabled (PA-349)', () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    expect(() =>
      nativeBridge.syncSpotlightItems({
        serverId: 'srv-1',
        items: [{ id: 'n1', kind: 'note', title: 'Plan', route: '#/notes/v1/Plan.md' }],
      }),
    ).not.toThrow();

    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    nativeBridge.syncSpotlightItems({
      serverId: 'srv-1',
      items: [{ id: 'n1', kind: 'note', title: 'Plan', route: '#/notes/v1/Plan.md' }],
    });
    expect(addSpy).not.toHaveBeenCalled();

    const syncSpy = vi.fn();
    const disabled = makeMockBridge({ spotlight: false });
    disabled.bridge.syncSpotlightItems = syncSpy;
    win.__pocketAgentNative = disabled.bridge;
    nativeBridge.syncSpotlightItems({
      serverId: 'srv-1',
      items: [{ id: 'n1', kind: 'note', title: 'Plan', route: '#/notes/v1/Plan.md' }],
    });
    expect(syncSpy).not.toHaveBeenCalled();

    const enabled = makeMockBridge({ spotlight: true });
    enabled.bridge.syncSpotlightItems = syncSpy;
    win.__pocketAgentNative = enabled.bridge;
    const itemWithForbiddenBody = {
      id: 'n1',
      kind: 'note' as const,
      title: 'Architecture\nNotes',
      route: '#/notes/v1/Architecture.md',
      body: 'NEVER INDEX THIS',
      secret: 'pah_secret',
    };
    const badItems = [
      {
        id: 'n-bearer',
        kind: 'note' as const,
        title: 'Bearer auth design',
        route: '#/notes/v1/Bearer.md',
      },
      {
        id: 'n-long',
        kind: 'note' as const,
        title: 'Long Route',
        route: `#/notes/v1/${'%E4%B8%AD'.repeat(58)}.md`,
      },
      {
        id: 'n-query',
        kind: 'note' as const,
        title: 'Secret Query',
        route: '#/notes/v1/a.md?token=abc',
      },
    ];
    nativeBridge.syncSpotlightItems({
      serverId: 'srv-1',
      items: [itemWithForbiddenBody, ...badItems],
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith({
      serverId: 'srv-1',
      items: [
        {
          id: 'n1',
          kind: 'note',
          title: 'Architecture Notes',
          route: '#/notes/v1/Architecture.md',
        },
      ],
    });

    // onSpotlightResync forwards native resync events only when spotlight capability is true.
    const onResync = vi.fn();
    const unsubResync = nativeBridge.onSpotlightResync(onResync);
    win.dispatchEvent(
      new CustomEvent(NATIVE_SPOTLIGHT_RESYNC_EVENT, { detail: { reason: 'enabled' } }),
    );
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(onResync.mock.calls[0]![0]).toEqual({ reason: 'enabled' });
    unsubResync();
  });

  it('installs BridgeScript.js openDocumentScanner and syncSpotlightItems with lazy cleanup and field stripping (PA-349)', async () => {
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
      platform: 'ios',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-alpha',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: false,
        audioSession: true,
        pencilKit: false,
        liveActivities: false,
        documentScanner: true,
        spotlight: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    expect(addSpy).not.toHaveBeenCalled();
    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.documentScanner).toBe(true);
    expect(installed.capabilities.spotlight).toBe(true);
    expect(installed.serverId).toBe('srv-alpha');

    const pendingScan = installed.openDocumentScanner!({
      requestId: 'scan_req_1',
      outputFormat: 'pdf',
      maxPages: 6,
    });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(posted[0]).toEqual({
      type: 'openDocumentScanner',
      requestId: 'scan_req_1',
      outputFormat: 'pdf',
      maxPages: 6,
    });

    sandboxWin.dispatchEvent(
      new CustomEvent(NATIVE_SCAN_RESULT_EVENT, {
        detail: {
          requestId: 'scan_req_1',
          status: 'done',
          outputFormat: 'pdf',
          mimeType: 'application/pdf',
          pdfBase64: 'JVBERi0xLjQK',
          byteLength: 9,
          pageCount: 1,
          createdAt: '2026-12-25T00:00:00.000Z',
        },
      }),
    );
    await expect(pendingScan).resolves.toMatchObject({
      requestId: 'scan_req_1',
      status: 'done',
      outputFormat: 'pdf',
    });
    expect(removeSpy).toHaveBeenCalledTimes(1);

    installed.syncSpotlightItems!({
      serverId: '',
      items: [
        {
          id: 'note-1',
          kind: 'note',
          title: 'Daily\nLog',
          route: '#/notes/v1/Daily.md',
          body: 'should be stripped',
        } as unknown as { id: string; kind: 'note'; title: string; route: string },
        {
          id: 'note-bearer',
          kind: 'note',
          title: 'Bearer auth design',
          route: '#/notes/v1/Bearer.md',
        },
        {
          id: 'note-oversized',
          kind: 'note',
          title: 'Too Long',
          route: `#/notes/v1/${'%E4%B8%AD'.repeat(58)}.md`,
        },
      ],
    });
    expect(posted[1]).toEqual({
      type: 'syncSpotlightItems',
      serverId: 'srv-alpha',
      items: [
        {
          id: 'note-1',
          kind: 'note',
          title: 'Daily Log',
          route: '#/notes/v1/Daily.md',
        },
      ],
    });

    // BridgeScript.js also trims oversized batches under the 64 KB bridge byte cap.
    const largeItems = Array.from({ length: 100 }, (_, idx) => ({
      id: `note:${String(idx).padStart(32, '0')}`,
      kind: 'note' as const,
      title: `Long Entry ${idx} ${'x'.repeat(90)}`,
      route: `#/notes/v1/${'b'.repeat(480)}-${idx}.md`,
    }));
    installed.syncSpotlightItems!({
      serverId: 'srv-alpha',
      items: largeItems,
    });
    const postedLarge = posted[2] as { type: string; serverId: string; items: unknown[] };
    expect(postedLarge.items.length).toBeLessThan(100);
    expect(postedLarge.items.length).toBeGreaterThan(50);
    expect(utf8ByteLength(JSON.stringify(postedLarge))).toBeLessThanOrEqual(
      MAX_SPOTLIGHT_PAYLOAD_BYTES,
    );
  });

  it('truncates Spotlight titles by code point without splitting emoji or CJK Extension B surrogate pairs (PA-349 Round 2)', () => {
    const LONE_SURROGATE_JSON_RE =
      /\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<!\\u[dD][89abAB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}/;

    const emojiBoundaryTitle = `${'a'.repeat(119)}😀 notes`;
    const cjkExtBBoundaryTitle = `${'a'.repeat(119)}𠀀 notes`;
    const unpairedInputTitle = 'Safe\uD83DTitle\uDE00';

    expect(truncateSafeUnicode(emojiBoundaryTitle, 120)).toBe(`${'a'.repeat(119)}😀`);
    expect(truncateSafeUnicode(cjkExtBBoundaryTitle, 120)).toBe(`${'a'.repeat(119)}𠀀`);
    expect(truncateSafeUnicode(unpairedInputTitle, 120)).toBe('SafeTitle');

    // 1) Web wrapper (`nativeBridge.syncSpotlightItems`)
    const syncSpy = vi.fn();
    const { bridge } = makeMockBridge({ spotlight: true });
    bridge.syncSpotlightItems = syncSpy;
    const { win } = createFakeWindow(bridge);
    (globalThis as unknown as { window: unknown }).window = win;

    nativeBridge.syncSpotlightItems({
      serverId: 'srv-unicode',
      items: [
        { id: 'note-emoji', kind: 'note', title: emojiBoundaryTitle, route: '#/notes/v1/Emoji.md' },
        { id: 'note-cjk', kind: 'note', title: cjkExtBBoundaryTitle, route: '#/notes/v1/Cjk.md' },
        { id: 'note-lone', kind: 'note', title: unpairedInputTitle, route: '#/notes/v1/Lone.md' },
        { id: 'note-bad-route', kind: 'note', title: 'Bad Route', route: '#/notes/v1/bad\uD83D.md' },
      ],
    });

    expect(syncSpy).toHaveBeenCalledTimes(1);
    const forwarded = syncSpy.mock.calls[0]![0] as {
      serverId: string;
      items: Array<{ id: string; kind: string; title: string; route: string }>;
    };
    expect(forwarded.items).toEqual([
      { id: 'note-emoji', kind: 'note', title: `${'a'.repeat(119)}😀`, route: '#/notes/v1/Emoji.md' },
      { id: 'note-cjk', kind: 'note', title: `${'a'.repeat(119)}𠀀`, route: '#/notes/v1/Cjk.md' },
      { id: 'note-lone', kind: 'note', title: 'SafeTitle', route: '#/notes/v1/Lone.md' },
    ]);
    const webSerialized = JSON.stringify(forwarded);
    expect(hasUnpairedSurrogate(webSerialized)).toBe(false);
    expect(webSerialized).not.toMatch(LONE_SURROGATE_JSON_RE);

    // 2) Injected `BridgeScript.js` (`window.__pocketAgentNative.syncSpotlightItems` & `openNativeInkSheet`)
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const rawPosted: string[] = [];
    const { win: rawWin } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(rawWin, {
      top: rawWin,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => rawPosted.push(raw),
          },
        },
      },
    });
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-unicode',
      capabilities: { spotlight: true, pencilKit: true },
    });

    sandboxWin.__pocketAgentNative!.syncSpotlightItems!({
      serverId: 'srv-unicode',
      items: [
        { id: 'note-emoji', kind: 'note', title: emojiBoundaryTitle, route: '#/notes/v1/Emoji.md' },
        { id: 'note-cjk', kind: 'note', title: cjkExtBBoundaryTitle, route: '#/notes/v1/Cjk.md' },
        { id: 'note-lone', kind: 'note', title: unpairedInputTitle, route: '#/notes/v1/Lone.md' },
        { id: 'note-bad-route', kind: 'note', title: 'Bad Route', route: '#/notes/v1/bad\uD83D.md' },
      ],
    });
    expect(rawPosted).toHaveLength(1);
    const rawSpotlightJSON = rawPosted[0]!;
    expect(hasUnpairedSurrogate(rawSpotlightJSON)).toBe(false);
    expect(rawSpotlightJSON).not.toMatch(LONE_SURROGATE_JSON_RE);
    expect(JSON.parse(rawSpotlightJSON)).toEqual({
      type: 'syncSpotlightItems',
      serverId: 'srv-unicode',
      items: [
        { id: 'note-emoji', kind: 'note', title: `${'a'.repeat(119)}😀`, route: '#/notes/v1/Emoji.md' },
        { id: 'note-cjk', kind: 'note', title: `${'a'.repeat(119)}𠀀`, route: '#/notes/v1/Cjk.md' },
        { id: 'note-lone', kind: 'note', title: 'SafeTitle', route: '#/notes/v1/Lone.md' },
      ],
    });

    // Ink sheet title truncation at 160 code points also avoids splitting surrogate pairs.
    void sandboxWin.__pocketAgentNative!.openNativeInkSheet!({
      requestId: 'ink_emoji_1',
      title: `${'b'.repeat(159)}😀 tail`,
    });
    const rawInkJSON = rawPosted[1]!;
    expect(hasUnpairedSurrogate(rawInkJSON)).toBe(false);
    expect(rawInkJSON).not.toMatch(LONE_SURROGATE_JSON_RE);
    expect(JSON.parse(rawInkJSON).title).toBe(`${'b'.repeat(159)}😀`);
  });

  it('forwards haptic styles and setSwipeBackEnabled only when native bridge supports them (PA-347)', () => {
    const hapticSpy = vi.fn();
    const swipeSpy = vi.fn();
    const { bridge: disabled } = makeMockBridge({ haptics: false });
    disabled.haptic = hapticSpy;
    disabled.setSwipeBackEnabled = swipeSpy;
    const { win } = createFakeWindow(disabled);
    (globalThis as unknown as { window: unknown }).window = win;

    // haptics capability false -> suppressed
    nativeBridge.haptic('light');
    expect(hapticSpy).not.toHaveBeenCalled();

    // setSwipeBackEnabled still forwards booleans cleanly when bridge is present
    nativeBridge.setSwipeBackEnabled(true);
    nativeBridge.setSwipeBackEnabled(false);
    expect(swipeSpy).toHaveBeenNthCalledWith(1, true);
    expect(swipeSpy).toHaveBeenNthCalledWith(2, false);

    // haptics capability true -> all 7 closed-enum styles pass through; invalid values ignored
    const { bridge: enabled } = makeMockBridge({ haptics: true });
    enabled.haptic = hapticSpy;
    enabled.setSwipeBackEnabled = swipeSpy;
    win.__pocketAgentNative = enabled;

    const allStyles: NativeHapticStyle[] = [
      'light',
      'medium',
      'heavy',
      'selection',
      'success',
      'warning',
      'error',
    ];
    for (const style of allStyles) {
      nativeBridge.haptic(style);
    }
    expect(hapticSpy.mock.calls.map((c) => c[0])).toEqual(allStyles);

    hapticSpy.mockClear();
    nativeBridge.haptic('invalid-style' as NativeHapticStyle);
    nativeBridge.haptic('LIGHT' as NativeHapticStyle);
    expect(hapticSpy).not.toHaveBeenCalled();
  });

  it('installs BridgeScript.js html.ios-native tagging strictly on allowed main-frame origin and wires haptics/swipe-back (PA-347)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );

    function runBridgeScript(opts: {
      platform: 'ios' | 'ipados';
      origin: string;
      allowedOrigin: string;
      isSubframe?: boolean;
      haptics?: boolean;
    }) {
      const posted: unknown[] = [];
      const classes = new Set<string>();
      const fakeDoc = {
        documentElement: {
          classList: {
            add: (...names: string[]) => {
              for (const n of names) classes.add(n);
            },
            contains: (n: string) => classes.has(n),
          },
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const { win } = createFakeWindow(undefined);
      win.location.origin = opts.origin;
      const sandboxWin = Object.assign(win, {
        top: opts.isSubframe ? {} : win,
        webkit: {
          messageHandlers: {
            pocketAgentNative: {
              postMessage: (raw: string) => posted.push(JSON.parse(raw)),
            },
          },
        },
      });
      const config = {
        platform: opts.platform,
        appVersion: '0.1.0',
        allowedOrigin: opts.allowedOrigin,
        capabilities: {
          localNotify: true,
          apns: false,
          multiWindow: opts.platform === 'ipados',
          audioSession: true,
          pencilKit: false,
          liveActivities: false,
          documentScanner: false,
          spotlight: false,
          haptics: opts.haptics ?? true,
        },
      };
      const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
      runner(sandboxWin, fakeDoc, config);
      return { sandboxWin, classes, posted };
    }

    // 1) iPhone on allowed origin -> `ios-native` only (not `ios-native-ipad`), haptics & swipe-back work.
    const iphone = runBridgeScript({
      platform: 'ios',
      origin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(iphone.classes.has('ios-native')).toBe(true);
    expect(iphone.classes.has('ios-native-ipad')).toBe(false);
    expect(iphone.sandboxWin.__pocketAgentNative?.capabilities.haptics).toBe(true);
    iphone.sandboxWin.__pocketAgentNative?.haptic?.('medium');
    iphone.sandboxWin.__pocketAgentNative?.haptic?.('unknown' as NativeHapticStyle);
    iphone.sandboxWin.__pocketAgentNative?.setSwipeBackEnabled?.(true);
    iphone.sandboxWin.__pocketAgentNative?.setSwipeBackEnabled?.(false);
    iphone.sandboxWin.__pocketAgentNative?.setThemeSurface?.({
      surface: 'terminal',
      backgroundHex: '#0B0E13',
    });
    iphone.sandboxWin.__pocketAgentNative?.setThemeSurface?.({
      surface: 'light',
      backgroundHex: '#ffffff',
    });
    // Invalid surfaces / hex formats are ignored silently in BridgeScript.js.
    iphone.sandboxWin.__pocketAgentNative?.setThemeSurface?.({
      surface: 'terminal',
      backgroundHex: '#fff',
    });
    iphone.sandboxWin.__pocketAgentNative?.setThemeSurface?.({
      surface: 'neon' as 'light',
      backgroundHex: '#0b0e13',
    });
    expect(iphone.posted).toEqual([
      { type: 'haptic', style: 'medium' },
      { type: 'setSwipeBackEnabled', enabled: true },
      { type: 'setSwipeBackEnabled', enabled: false },
      { type: 'setThemeSurface', surface: 'terminal', backgroundHex: '#0b0e13' },
      { type: 'setThemeSurface', surface: 'light', backgroundHex: '#ffffff' },
    ]);

    // 2) iPad on allowed origin -> both `ios-native` and `ios-native-ipad`.
    const ipad = runBridgeScript({
      platform: 'ipados',
      origin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(ipad.classes.has('ios-native')).toBe(true);
    expect(ipad.classes.has('ios-native-ipad')).toBe(true);

    // 3) Off-origin document (e.g. SSO redirect) -> NEVER tags `ios-native` or installs bridge.
    const offOrigin = runBridgeScript({
      platform: 'ipados',
      origin: 'https://sso.other.example',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(offOrigin.classes.size).toBe(0);
    expect(offOrigin.sandboxWin.__pocketAgentNative).toBeUndefined();

    // 4) Subframe even on allowed origin -> NEVER tags `ios-native` or installs bridge.
    const subframe = runBridgeScript({
      platform: 'ios',
      origin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      isSubframe: true,
    });
    expect(subframe.classes.size).toBe(0);
    expect(subframe.sandboxWin.__pocketAgentNative).toBeUndefined();
  });

  it('never adds html.ios-native anywhere in apps/web source files and preserves non-nested pinned glass rules (PA-347)', () => {
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(ts|tsx|js|jsx|html)$/.test(entry) && !/\.test\./.test(entry)) {
          files.push(full);
        }
      }
      return files;
    };

    const webSources = [
      ...walk(srcRoot),
      resolve(srcRoot, '../index.html'),
    ];
    for (const filePath of webSources) {
      const content = readFileSync(filePath, 'utf8');
      // Only reading `classList.contains('ios-native')` is allowed; web code must
      // never add or toggle `ios-native` / `ios-native-ipad` onto the document.
      expect(content, filePath).not.toMatch(/classList\.(?:add|toggle|replace)\([^)]*['"]ios-native/);
      expect(content, filePath).not.toMatch(/class=["'][^"']*ios-native/);
    }

    // Verify `styles.css` respects single-panel non-nested backdrop-filter and accessibility media queries.
    const css = readFileSync(resolve(srcRoot, 'styles.css'), 'utf8');
    expect(css).toContain('html.ios-native .promptbar');
    expect(css).toContain('html.ios-native .transcript-glass-panel');
    expect(css).toContain('html.ios-native .turn-header.pinned.docked');
    expect(css).toContain('@media (prefers-reduced-transparency: reduce)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    const dockedRule = /html\.ios-native\s+\.turn-header\.pinned\.docked\s*\{([^}]*)\}/.exec(css);
    expect(dockedRule?.[1]).toBeTruthy();
    expect(dockedRule![1]).toContain('backdrop-filter: none');
    expect(dockedRule![1]).not.toMatch(/backdrop-filter:\s*(?:blur|var\(--ios-glass-blur\))/);

    // Regression: PA-346 dark native terminal chrome must ONLY target opt-in
    // `.terminal-page.terminal-page--pty` (raw PTY TerminalPage), never bare
    // `.terminal-page` which structured AgentPane and ChatPreviewPane also share.
    expect(css).not.toMatch(/html\.ios-native\s+#root\s*>\s*\.terminal-page(?:\s*[{>])/);
    expect(css).toContain('html.ios-native #root > .terminal-page.terminal-page--pty');
    expect(readFileSync(resolve(srcRoot, 'pages/TerminalPage.tsx'), 'utf8')).toContain(
      'terminal-page terminal-page--pty',
    );
    expect(readFileSync(resolve(srcRoot, 'components/AgentPane.tsx'), 'utf8')).not.toContain(
      'terminal-page--pty',
    );
    expect(readFileSync(resolve(srcRoot, 'components/ChatPreviewPane.tsx'), 'utf8')).not.toContain(
      'terminal-page--pty',
    );
  });

  it('forwards setThemeSurface only with valid surfaces & #RRGGBB hex and stays a strict no-op in regular browsers (PA-346)', () => {
    // No native bridge installed -> strict no-op without throwing.
    (globalThis as unknown as { window: unknown }).window = undefined;
    expect(() =>
      nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: '#0b0e13' }),
    ).not.toThrow();

    const surfaceSpy = vi.fn();
    const { bridge } = makeMockBridge();
    bridge.setThemeSurface = surfaceSpy;
    const { win } = createFakeWindow(bridge);
    (globalThis as unknown as { window: unknown }).window = win;

    nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: '#0B0E13' });
    nativeBridge.setThemeSurface({ surface: 'light', backgroundHex: '#FFFFFF' });
    nativeBridge.setThemeSurface({ surface: 'dark', backgroundHex: '#12161f' });
    expect(surfaceSpy.mock.calls).toEqual([
      [{ surface: 'terminal', backgroundHex: '#0b0e13' }],
      [{ surface: 'light', backgroundHex: '#ffffff' }],
      [{ surface: 'dark', backgroundHex: '#12161f' }],
    ]);

    surfaceSpy.mockClear();
    // Invalid surface or hex values are dropped before hitting the native bridge.
    nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: '#fff' });
    nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: '#0b0e13ff' });
    nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: 'rgb(0,0,0)' });
    nativeBridge.setThemeSurface({ surface: 'invalid' as 'light', backgroundHex: '#ffffff' });
    expect(surfaceSpy).not.toHaveBeenCalled();
  });

  it('keeps PA-348 native chrome sync helpers and onNativeChromeAction strict no-ops in regular browsers', () => {
    // Node / SSR (window undefined)
    (globalThis as unknown as { window: unknown }).window = undefined;
    expect(() =>
      nativeBridge.syncNavState({
        routeKind: 'home',
        isHub: true,
        activeTab: 'home',
        pendingApprovals: 1,
        runningAgents: 2,
        showDock: true,
      }),
    ).not.toThrow();
    expect(() =>
      nativeBridge.showApprovalBanner({
        approvalId: 'ap-1',
        sessionId: 'sess-1',
        agentKind: 'coding',
        url: '#/s/sess-1',
      }),
    ).not.toThrow();
    expect(() => nativeBridge.dismissApprovalBanner({ approvalId: 'ap-1' })).not.toThrow();
    expect(() =>
      nativeBridge.syncVoiceState({
        active: true,
        mode: 'gemini-live',
        muted: false,
        level: 0.4,
      }),
    ).not.toThrow();

    // Regular browser (window present, __pocketAgentNative undefined): zero listeners attached
    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    const listener = vi.fn();
    const unsub = nativeBridge.onNativeChromeAction(listener);
    expect(addSpy).not.toHaveBeenCalled();
    win.dispatchEvent(
      new CustomEvent(NATIVE_CHROME_ACTION_EVENT, {
        detail: { action: 'dock-tab', tab: 'agents' },
      }),
    );
    expect(listener).not.toHaveBeenCalled();
    unsub();
  });

  it('forwards validated PA-348 chrome sync payloads, strips extra fields, and dispatches pocketagent:native-chrome-action', () => {
    const syncNavState = vi.fn();
    const showApprovalBanner = vi.fn();
    const dismissApprovalBanner = vi.fn();
    const syncVoiceState = vi.fn();

    // Capability disabled -> suppressed
    const { bridge: disabled } = makeMockBridge({ nativeChrome: false });
    disabled.syncNavState = syncNavState;
    disabled.showApprovalBanner = showApprovalBanner;
    disabled.dismissApprovalBanner = dismissApprovalBanner;
    disabled.syncVoiceState = syncVoiceState;
    const { win } = createFakeWindow(disabled);
    (globalThis as unknown as { window: unknown }).window = win;

    nativeBridge.syncNavState({
      routeKind: 'home',
      isHub: true,
      activeTab: 'home',
      pendingApprovals: 1,
      runningAgents: 1,
      showDock: true,
    });
    nativeBridge.showApprovalBanner({
      approvalId: 'ap-1',
      sessionId: 'sess-1',
      agentKind: 'coding',
      url: '#/s/sess-1',
    });
    nativeBridge.dismissApprovalBanner({ approvalId: 'ap-1' });
    nativeBridge.syncVoiceState({ active: true, mode: 'gemini-live', muted: false, level: 0.5 });
    expect(syncNavState).not.toHaveBeenCalled();
    expect(showApprovalBanner).not.toHaveBeenCalled();
    expect(dismissApprovalBanner).not.toHaveBeenCalled();
    expect(syncVoiceState).not.toHaveBeenCalled();

    // Capability enabled -> validates enums, clamps counts/levels, strips extra fields
    const { bridge: enabled } = makeMockBridge({ nativeChrome: true });
    enabled.syncNavState = syncNavState;
    enabled.showApprovalBanner = showApprovalBanner;
    enabled.dismissApprovalBanner = dismissApprovalBanner;
    enabled.syncVoiceState = syncVoiceState;
    win.__pocketAgentNative = enabled;

    nativeBridge.syncNavState({
      routeKind: 'home',
      isHub: true,
      activeTab: 'home',
      pendingApprovals: 1500,
      runningAgents: -4,
      showDock: true,
      extraSecret: 'must-strip',
    } as unknown as Parameters<typeof nativeBridge.syncNavState>[0]);
    expect(syncNavState).toHaveBeenCalledWith({
      routeKind: 'home',
      isHub: true,
      activeTab: 'home',
      pendingApprovals: 999,
      runningAgents: 0,
      showDock: true,
    });

    nativeBridge.showApprovalBanner({
      approvalId: 'ap-42',
      sessionId: 'sess-9',
      hostId: 'dev01',
      agentKind: 'coding',
      url: '/#/h/dev01/s/sess-9',
      command: 'rm -rf /',
      diff: 'secret',
    } as unknown as Parameters<typeof nativeBridge.showApprovalBanner>[0]);
    expect(showApprovalBanner).toHaveBeenCalledWith({
      approvalId: 'ap-42',
      sessionId: 'sess-9',
      hostId: 'dev01',
      agentKind: 'coding',
      url: '#/h/dev01/s/sess-9',
    });

    // Rejects unsafe URLs or invalid IDs/enums
    showApprovalBanner.mockClear();
    nativeBridge.showApprovalBanner({
      approvalId: 'ap-bad',
      sessionId: 'sess-9',
      agentKind: 'coding',
      url: 'javascript:alert(1)',
    });
    nativeBridge.showApprovalBanner({
      approvalId: 'bad id',
      sessionId: 'sess-9',
      agentKind: 'coding',
      url: '#/s/sess-9',
    });
    expect(showApprovalBanner).not.toHaveBeenCalled();

    nativeBridge.dismissApprovalBanner({ approvalId: 'ap-42' });
    expect(dismissApprovalBanner).toHaveBeenCalledWith({ approvalId: 'ap-42' });

    nativeBridge.syncVoiceState({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 2.5,
    });
    expect(syncVoiceState).toHaveBeenCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 1,
    });

    // Rejects active: true with missing mode
    syncVoiceState.mockClear();
    nativeBridge.syncVoiceState({ active: true, mode: null, muted: false, level: 0.2 });
    expect(syncVoiceState).not.toHaveBeenCalled();

    // Dispatches valid pocketagent:native-chrome-action events and ignores unknown actions
    const received: NativeChromeActionDetail[] = [];
    const unsub = nativeBridge.onNativeChromeAction((detail) => received.push(detail));
    win.dispatchEvent(
      new CustomEvent(NATIVE_CHROME_ACTION_EVENT, {
        detail: { action: 'dock-tab', tab: 'notes', source: 'dock' },
      }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_CHROME_ACTION_EVENT, {
        detail: {
          action: 'approval-allow',
          approvalId: 'ap-42',
          sessionId: 'sess-9',
          agentKind: 'coding',
          source: 'approval-banner',
        },
      }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_CHROME_ACTION_EVENT, {
        detail: { action: 'voice-toggle-mute', source: 'remote-command' },
      }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_CHROME_ACTION_EVENT, {
        detail: { action: 'exec-shell', command: 'id' },
      }),
    );
    unsub();

    expect(received).toEqual([
      { action: 'dock-tab', tab: 'notes', source: 'dock' },
      {
        action: 'approval-allow',
        approvalId: 'ap-42',
        sessionId: 'sess-9',
        agentKind: 'coding',
        source: 'approval-banner',
      },
      { action: 'voice-toggle-mute', source: 'remote-command' },
    ]);
  });

  it('installs BridgeScript.js PA-348 chrome bridge methods and preserves html.ios-native dock inset CSS', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: unknown[] = [];
    const { win } = createFakeWindow(undefined);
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
        haptics: true,
        nativeChrome: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.nativeChrome).toBe(true);

    installed.syncNavState!({
      routeKind: 'agents',
      isHub: true,
      activeTab: 'agents',
      pendingApprovals: 3,
      runningAgents: 2,
      showDock: true,
    });
    installed.showApprovalBanner!({
      approvalId: 'ap-1',
      sessionId: 'sess-1',
      hostId: 'dev01',
      agentKind: 'coding',
      url: '#/h/dev01/s/sess-1',
    });
    installed.dismissApprovalBanner!({ approvalId: 'ap-1' });
    installed.syncVoiceState!({
      active: true,
      mode: 'dictation',
      muted: true,
      level: 0.25,
    });

    expect(posted).toEqual([
      {
        type: 'syncNavState',
        routeKind: 'agents',
        isHub: true,
        pendingApprovals: 3,
        runningAgents: 2,
        showDock: true,
        activeTab: 'agents',
      },
      {
        type: 'showApprovalBanner',
        approvalId: 'ap-1',
        sessionId: 'sess-1',
        agentKind: 'coding',
        url: '#/h/dev01/s/sess-1',
        hostId: 'dev01',
      },
      {
        type: 'dismissApprovalBanner',
        approvalId: 'ap-1',
      },
      {
        type: 'syncVoiceState',
        active: true,
        mode: 'dictation',
        muted: true,
        level: 0.25,
      },
    ]);

    const css = readFileSync(resolve(here, 'styles.css'), 'utf8');
    expect(css).toContain("html.ios-native[data-native-dock='visible']");
    expect(css).toContain('--ios-native-dock-inset');

    // Regression: Notes touch selection floating menu, pencil palette, mobile annotation
    // sheets, and desktop/iPad floating Ask AI overlays must clear `--safe-bottom`
    // (never hardcode raw `env(safe-area-inset-bottom)`) so they never overlap
    // behind the native SwiftUI Bottom Dock glass pill.
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectionDockBlock = cssNoComments.match(/\.pa-selection-dock\s*\{[^}]*\}/)?.[0] ?? '';
    expect(selectionDockBlock).toContain('var(--safe-bottom)');
    expect(selectionDockBlock).not.toContain('env(safe-area-inset-bottom');

    const pencilPaletteBlocks = [...cssNoComments.matchAll(/\.pa-pencil-palette\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(pencilPaletteBlocks.length).toBeGreaterThanOrEqual(2);
    for (const block of pencilPaletteBlocks) {
      expect(block).toContain('var(--safe-bottom)');
      expect(block).not.toContain('env(safe-area-inset-bottom');
    }

    for (const selector of [
      /\.pa-ann-composer\s*\{[^}]*padding-bottom:[^}]*\}/,
      /\.pa-ann-popover\.is-pinned\s*\{[^}]*padding-bottom:[^}]*\}/,
      /\.pa-translate-popover\s*\{[^}]*padding:\s*14px\s+16px[^}]*\}/,
    ]) {
      const match = cssNoComments.match(selector)?.[0] ?? '';
      expect(match).toContain('var(--safe-bottom)');
      expect(match).not.toContain('env(safe-area-inset-bottom');
    }

    expect(css).toContain("html.ios-native[data-native-dock='visible'] .notes-floating-chat-launcher");
    expect(css).toContain("html.ios-native[data-native-dock='visible'] .detected-question-chips--floating");
    expect(css).toContain("html.ios-native[data-native-dock='visible'] .notes-floating-chat-window");
  });

  it('handles PA-350 showToast, setWindowTitle, setKeepAwake, and terminal-zoom/network-change events (strict no-op in browsers)', () => {
    // 1. Regular browser (no __pocketAgentNative): strict no-op, zero listeners attached.
    const { win: browserWin, addSpy: browserAddSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = browserWin;

    expect(() => {
      nativeBridge.showToast({ kind: 'clipboard', message: 'Copied from terminal' });
      nativeBridge.setWindowTitle({ title: 'Notes · ML Wiki', subtitle: 'homesrv' });
      nativeBridge.setKeepAwake(true);
      const release = acquireNativeKeepAwake();
      release();
    }).not.toThrow();

    const unsubNetBrowser = nativeBridge.onNetworkChange(() => {});
    const unsubZoomBrowser = nativeBridge.onTerminalZoom(() => {});
    expect(browserAddSpy).not.toHaveBeenCalled();
    unsubNetBrowser();
    unsubZoomBrowser();

    // 2. Native shell: validates enums, strips control chars, truncates surrogate-safely, and ref-counts leases/listeners.
    const showToast = vi.fn();
    const setWindowTitle = vi.fn();
    const setKeepAwake = vi.fn();
    const { bridge } = makeMockBridge();
    bridge.showToast = showToast;
    bridge.setWindowTitle = setWindowTitle;
    bridge.setKeepAwake = setKeepAwake;

    const { win, addSpy, removeSpy } = createFakeWindow(bridge);
    (globalThis as unknown as { window: unknown }).window = win;

    // showToast: valid + emoji surrogate boundary truncation + invalid kind/empty ignored
    nativeBridge.showToast({ kind: 'clipboard', message: '  Copied\nfrom\tterminal  ' });
    expect(showToast).toHaveBeenLastCalledWith({ kind: 'clipboard', message: 'Copied from terminal' });

    const longEmojiToast = '📋'.repeat(MAX_TOAST_MESSAGE_LENGTH + 15);
    nativeBridge.showToast({ kind: 'info', message: longEmojiToast });
    const toastArg = showToast.mock.calls[showToast.mock.calls.length - 1]![0] as { message: string };
    expect([...toastArg.message]).toHaveLength(MAX_TOAST_MESSAGE_LENGTH);
    expect(hasUnpairedSurrogate(toastArg.message)).toBe(false);

    showToast.mockClear();
    nativeBridge.showToast({ kind: 'evil' as 'info', message: 'Nope' });
    nativeBridge.showToast({ kind: 'success', message: '   \n\t  ' });
    expect(showToast).not.toHaveBeenCalled();

    // setWindowTitle: valid + control-char strip + surrogate-safe cap + empty subtitle omitted
    nativeBridge.setWindowTitle({ title: '  Notes\n· ML Wiki  ', subtitle: '  homesrv\t' });
    expect(setWindowTitle).toHaveBeenLastCalledWith({
      title: 'Notes · ML Wiki',
      subtitle: 'homesrv',
    });

    const longEmojiTitle = '🧠'.repeat(MAX_WINDOW_TITLE_LENGTH + 10);
    const longEmojiSubtitle = '⚡'.repeat(MAX_WINDOW_SUBTITLE_LENGTH + 10);
    nativeBridge.setWindowTitle({ title: longEmojiTitle, subtitle: longEmojiSubtitle });
    const titleArg = setWindowTitle.mock.calls[setWindowTitle.mock.calls.length - 1]![0] as {
      title: string;
      subtitle?: string;
    };
    expect([...titleArg.title]).toHaveLength(MAX_WINDOW_TITLE_LENGTH);
    expect([...titleArg.subtitle!]).toHaveLength(MAX_WINDOW_SUBTITLE_LENGTH);
    expect(hasUnpairedSurrogate(titleArg.title)).toBe(false);
    expect(hasUnpairedSurrogate(titleArg.subtitle!)).toBe(false);

    nativeBridge.setWindowTitle({ title: 'PocketAgent', subtitle: '   ' });
    expect(setWindowTitle).toHaveBeenLastCalledWith({ title: 'PocketAgent' });

    setWindowTitle.mockClear();
    nativeBridge.setWindowTitle({ title: '  \n\t ' });
    expect(setWindowTitle).not.toHaveBeenCalled();

    // setKeepAwake & ref-counted acquireNativeKeepAwake
    const releaseA = acquireNativeKeepAwake();
    const releaseB = acquireNativeKeepAwake();
    expect(setKeepAwake).toHaveBeenCalledTimes(1);
    expect(setKeepAwake).toHaveBeenLastCalledWith(true);

    releaseA();
    releaseA(); // idempotent double-release must not drop B's lease
    expect(setKeepAwake).toHaveBeenCalledTimes(1);

    releaseB();
    expect(setKeepAwake).toHaveBeenCalledTimes(2);
    expect(setKeepAwake).toHaveBeenLastCalledWith(false);
    resetNativeKeepAwakeLeases();

    // Ref-counted StrictMode-safe network-change & terminal-zoom listeners
    const netReceived: NativeNetworkChangeDetail[] = [];
    const zoomReceived: NativeTerminalZoomDetail[] = [];
    const unsubNet1 = nativeBridge.onNetworkChange((d) => netReceived.push(d));
    const unsubNet2 = nativeBridge.onNetworkChange((d) => netReceived.push(d));
    const unsubZoom1 = nativeBridge.onTerminalZoom((d) => zoomReceived.push(d));
    const unsubZoom2 = nativeBridge.onTerminalZoom((d) => zoomReceived.push(d));

    // Only one underlying window listener per event type regardless of subscriber count.
    expect(addSpy.mock.calls.filter((c) => c[0] === NATIVE_NETWORK_CHANGE_EVENT)).toHaveLength(1);
    expect(addSpy.mock.calls.filter((c) => c[0] === NATIVE_TERMINAL_ZOOM_EVENT)).toHaveLength(1);

    win.dispatchEvent(
      new CustomEvent(NATIVE_NETWORK_CHANGE_EVENT, {
        detail: { online: true, interfaceType: 'cellular', generation: 3 },
      }),
    );
    // Malformed payloads are ignored
    win.dispatchEvent(
      new CustomEvent(NATIVE_NETWORK_CHANGE_EVENT, {
        detail: { online: true, interfaceType: 'satellite', generation: 4 },
      }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_TERMINAL_ZOOM_EVENT, { detail: { delta: 1 } }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_TERMINAL_ZOOM_EVENT, { detail: { delta: 0 } }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_TERMINAL_ZOOM_EVENT, { detail: { delta: 1.5 } }),
    );

    expect(netReceived).toEqual([
      { online: true, interfaceType: 'cellular', generation: 3 },
      { online: true, interfaceType: 'cellular', generation: 3 },
    ]);
    expect(zoomReceived).toEqual([{ delta: 1 }, { delta: 1 }]);

    unsubNet1();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_NETWORK_CHANGE_EVENT)).toHaveLength(0);
    unsubNet2();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_NETWORK_CHANGE_EVENT)).toHaveLength(1);

    unsubZoom1();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_TERMINAL_ZOOM_EVENT)).toHaveLength(0);
    unsubZoom2();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_TERMINAL_ZOOM_EVENT)).toHaveLength(1);
  });

  it('installs BridgeScript.js PA-350 methods with surrogate-safe truncation and keeps Bonjour plists in parity', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: unknown[] = [];
    const { win } = createFakeWindow(undefined);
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
        haptics: true,
        nativeChrome: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    installed.showToast!({ kind: 'clipboard', message: 'Copied\nfrom terminal' });
    installed.showToast!({ kind: 'invalid' as 'info', message: 'Ignored' });
    installed.setWindowTitle!({
      title: '🚀'.repeat(90),
      subtitle: 'homesrv\tdev',
    });
    installed.setKeepAwake!(true);
    installed.setKeepAwake!(false);

    expect(posted).toHaveLength(4);
    expect(posted[0]).toEqual({
      type: 'showToast',
      kind: 'clipboard',
      message: 'Copied from terminal',
    });
    const titlePost = posted[1] as { type: string; title: string; subtitle: string };
    expect(titlePost.type).toBe('setWindowTitle');
    expect([...titlePost.title]).toHaveLength(80);
    expect(hasUnpairedSurrogate(titlePost.title)).toBe(false);
    expect(titlePost.subtitle).toBe('homesrv dev');
    expect(posted[2]).toEqual({ type: 'setKeepAwake', active: true });
    expect(posted[3]).toEqual({ type: 'setKeepAwake', active: false });

    // Info.plist and Info-PaidRelease.plist parity for Bonjour local network discovery
    // and microphone/camera/photo usage descriptions.
    const freePlist = readFileSync(resolve(here, '../../ios/Resources/Info.plist'), 'utf8');
    const paidPlist = readFileSync(
      resolve(here, '../../ios/Resources/Info-PaidRelease.plist'),
      'utf8',
    );
    for (const plist of [freePlist, paidPlist]) {
      expect(plist).toContain('<key>NSBonjourServices</key>');
      expect(plist).toContain('<string>_pocketagent._tcp</string>');
      expect(plist).toContain('<key>NSLocalNetworkUsageDescription</key>');
      expect(plist).toContain('<key>NSMicrophoneUsageDescription</key>');
      expect(plist).toContain('voice memos');
      expect(plist).toContain('<key>NSCameraUsageDescription</key>');
      expect(plist).toContain('<key>NSPhotoLibraryAddUsageDescription</key>');
    }
  });

  it('keeps openQuickLook a strict no-op in regular browsers and forwards sanitized options when enabled (PA-351)', async () => {
    // Node/SSR -> strict no-op
    delete (globalThis as unknown as { window?: unknown }).window;
    await expect(
      nativeBridge.openQuickLook({
        url: '/api/planner/chats/c1/artifacts/file?name=report.pdf',
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        allowMarkup: true,
      }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      annotated: false,
      reason: 'unavailable',
    });

    // Regular browser (no __pocketAgentNative) -> strict no-op, zero listeners attached
    const { win, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    await expect(
      nativeBridge.openQuickLook({
        url: '/api/planner/chats/c1/artifacts/file?name=report.pdf',
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        allowMarkup: true,
      }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      annotated: false,
      reason: 'unavailable',
    });
    expect(addSpy).not.toHaveBeenCalled();

    // Bridge without quickLook capability -> suppressed
    const qlSpy = vi.fn();
    const disabled = makeMockBridge({ quickLook: false });
    disabled.bridge.openQuickLook = qlSpy;
    win.__pocketAgentNative = disabled.bridge;
    await expect(
      nativeBridge.openQuickLook({
        url: '/api/file.pdf',
        filename: 'file.pdf',
        mimeType: 'application/pdf',
      }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      annotated: false,
      reason: 'unavailable',
    });
    expect(qlSpy).not.toHaveBeenCalled();

    // Enabled bridge -> forwards sanitized options, rejects bad MIME / empty filename, handles annotated return
    const doneResult: NativeQuickLookResult = {
      requestId: 'ql_1',
      status: 'done',
      annotated: true,
      filename: 'annotated-shot.png',
      mimeType: 'image/png',
      dataBase64: 'iVBORw0KGgo=',
      byteLength: 8,
      createdAt: '2026-12-25T12:00:00.000Z',
    };
    const enabled = makeMockBridge({ quickLook: true });
    enabled.bridge.openQuickLook = vi.fn().mockResolvedValue(doneResult);
    win.__pocketAgentNative = enabled.bridge;

    // Disallowed MIME type rejected client-side before crossing bridge
    await expect(
      nativeBridge.openQuickLook({
        requestId: 'ql_bad_mime',
        url: '/api/x.html',
        filename: 'x.html',
        mimeType: 'text/html',
      }),
    ).resolves.toEqual({
      requestId: 'ql_bad_mime',
      status: 'cancelled',
      annotated: false,
      reason: 'failed',
    });
    expect(enabled.bridge.openQuickLook).not.toHaveBeenCalled();

    // Path traversal + emoji boundary filename sanitized without lone UTF-16 surrogates
    const longEmojiName = `../../dir/${'a'.repeat(195)}🚀🔥.png`;
    await expect(
      nativeBridge.openQuickLook({
        requestId: 'ql_1',
        url: '/api/planner/chats/c1/artifacts/file?name=shot.png',
        filename: longEmojiName,
        mimeType: 'IMAGE/PNG; charset=binary',
        allowMarkup: true,
      }),
    ).resolves.toEqual(doneResult);
    expect(enabled.bridge.openQuickLook).toHaveBeenCalledTimes(1);
    const forwarded = (enabled.bridge.openQuickLook as ReturnType<typeof vi.fn>).mock.calls[0]![0] as {
      requestId: string;
      url: string;
      filename: string;
      mimeType: string;
      allowMarkup: boolean;
    };
    expect(forwarded.mimeType).toBe('image/png');
    expect(forwarded.allowMarkup).toBe(true);
    expect(forwarded.filename).not.toContain('/');
    expect(forwarded.filename.endsWith('.png')).toBe(true);
    expect([...forwarded.filename].length).toBeLessThanOrEqual(200);
    expect(hasUnpairedSurrogate(forwarded.filename)).toBe(false);

    // Bridge rejection gracefully resolves to cancelled/failed
    enabled.bridge.openQuickLook = vi.fn().mockRejectedValue(new Error('ql boom'));
    await expect(
      nativeBridge.openQuickLook({
        requestId: 'ql_err',
        url: '/api/a.pdf',
        filename: 'a.pdf',
        mimeType: 'application/pdf',
      }),
    ).resolves.toEqual({
      requestId: 'ql_err',
      status: 'cancelled',
      annotated: false,
      reason: 'failed',
    });
  });

  it('installs BridgeScript.js openQuickLook and resolves pocketagent:native-quicklook-result with lazy listener cleanup (PA-351)', async () => {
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
        quickLook: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    expect(addSpy).not.toHaveBeenCalled();
    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.quickLook).toBe(true);

    const pendingAnnotated = installed.openQuickLook!({
      requestId: 'ql_req_1',
      url: '/api/planner/chats/c1/artifacts/file?name=diagram.png',
      filename: '../../folder/diagram\x07.png',
      mimeType: 'image/png',
      allowMarkup: true,
    });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(posted[0]).toEqual({
      type: 'openQuickLook',
      requestId: 'ql_req_1',
      url: '/api/planner/chats/c1/artifacts/file?name=diagram.png',
      filename: 'diagram.png',
      mimeType: 'image/png',
      allowMarkup: true,
    });

    sandboxWin.dispatchEvent(
      new CustomEvent(NATIVE_QUICKLOOK_RESULT_EVENT, {
        detail: {
          requestId: 'ql_req_1',
          status: 'done',
          annotated: true,
          filename: 'annotated-diagram.png',
          mimeType: 'image/png',
          dataBase64: 'iVBORw0KGgo=',
          byteLength: 8,
          createdAt: '2026-12-25T12:00:00.000Z',
        },
      }),
    );
    await expect(pendingAnnotated).resolves.toMatchObject({
      requestId: 'ql_req_1',
      status: 'done',
      annotated: true,
      filename: 'annotated-diagram.png',
    });
    expect(removeSpy).toHaveBeenCalledTimes(1);

    // Unmodified cancel resolves cleanly and detaches listener again.
    const pendingCancel = installed.openQuickLook!({
      requestId: 'ql_req_2',
      url: '/api/notes/v1/slides.pdf',
      filename: 'slides.pdf',
      mimeType: 'application/pdf',
      allowMarkup: true,
    });
    sandboxWin.dispatchEvent(
      new CustomEvent(NATIVE_QUICKLOOK_RESULT_EVENT, {
        detail: {
          requestId: 'ql_req_2',
          status: 'cancelled',
          annotated: false,
          reason: 'unmodified',
        },
      }),
    );
    await expect(pendingCancel).resolves.toEqual({
      requestId: 'ql_req_2',
      status: 'cancelled',
      annotated: false,
      reason: 'unmodified',
    });
    expect(removeSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps syncCommandPaletteIndex, onNativeDrop, and syncOfflineNote strict no-ops in regular browsers and enforces bounds when enabled (PA-352)', () => {
    // 1. Node/SSR (no window)
    delete (globalThis as unknown as { window?: unknown }).window;
    expect(() =>
      nativeBridge.syncCommandPaletteIndex({
        serverId: 'srv-1',
        items: [{ id: 'h:1', kind: 'host', title: 'homesrv', route: '#/h/homesrv' }],
      }),
    ).not.toThrow();
    expect(() =>
      nativeBridge.syncOfflineNote({
        serverId: 'srv-1',
        vaultId: 'v1',
        path: 'a.md',
        title: 'A',
        markdown: '# A',
        updatedAt: 1_735_150_000_000,
      }),
    ).not.toThrow();
    expect(() => nativeBridge.onNativeDrop(() => {})()).not.toThrow();
    expect(() => nativeBridge.onCommandPaletteResync(() => {})()).not.toThrow();
    expect(() => nativeBridge.onOfflineNotesResync(() => {})()).not.toThrow();

    // 2. Regular browser (no __pocketAgentNative) -> strict no-op, zero listeners attached
    const { win, addSpy, removeSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = win;
    const unsubDropNoop = nativeBridge.onNativeDrop(() => {});
    const unsubPalNoop = nativeBridge.onCommandPaletteResync(() => {});
    const unsubOffNoop = nativeBridge.onOfflineNotesResync(() => {});
    expect(addSpy).not.toHaveBeenCalled();
    unsubDropNoop();
    unsubPalNoop();
    unsubOffNoop();

    // 3. Bridge with capabilities disabled -> suppressed, zero listeners attached
    const disabled = makeMockBridge({
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
    });
    const paletteSpy = vi.fn();
    const offlineSpy = vi.fn();
    disabled.bridge.syncCommandPaletteIndex = paletteSpy;
    disabled.bridge.syncOfflineNote = offlineSpy;
    win.__pocketAgentNative = disabled.bridge;
    nativeBridge.syncCommandPaletteIndex({
      serverId: 'srv-1',
      items: [{ id: 'h:1', kind: 'host', title: 'homesrv', route: '#/h/homesrv' }],
    });
    nativeBridge.syncOfflineNote({
      serverId: 'srv-1',
      vaultId: 'v1',
      path: 'a.md',
      title: 'A',
      markdown: '# A',
      updatedAt: 1_735_150_000_000,
    });
    nativeBridge.onNativeDrop(() => {})();
    expect(paletteSpy).not.toHaveBeenCalled();
    expect(offlineSpy).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();

    // 4. Bridge with PA-352 capabilities enabled
    const enabled = makeMockBridge({
      commandPalette: true,
      nativeDrop: true,
      offlineNotes: true,
    });
    enabled.bridge.syncCommandPaletteIndex = paletteSpy;
    enabled.bridge.syncOfflineNote = offlineSpy;
    win.__pocketAgentNative = enabled.bridge;

    // syncCommandPaletteIndex strips extra fields, skips invalid/secret items, preserves surrogate boundaries
    nativeBridge.syncCommandPaletteIndex({
      serverId: 'srv-1',
      items: [
        {
          id: 'note:1',
          kind: 'note',
          title: '🚀'.repeat(130),
          subtitle: 'ML\nVault',
          route: '#/notes/v1/intro.md',
          body: 'NEVER FORWARD',
        } as unknown as NativeCommandPaletteItem,
        {
          id: 'bad:secret',
          kind: 'note',
          title: 'Token pah_0123456789abcdef',
          route: '#/notes/v1/secret.md',
        },
        {
          id: 'bad:route',
          kind: 'action',
          title: 'Evil',
          route: 'javascript:alert(1)',
        },
      ],
    });
    expect(paletteSpy).toHaveBeenCalledTimes(1);
    const sentPalette = paletteSpy.mock.calls[0]![0] as {
      serverId: string;
      items: NativeCommandPaletteItem[];
    };
    expect(sentPalette.items).toHaveLength(1);
    expect([...sentPalette.items[0]!.title]).toHaveLength(120);
    expect(hasUnpairedSurrogate(sentPalette.items[0]!.title)).toBe(false);
    expect(sentPalette.items[0]!.subtitle).toBe('ML Vault');
    expect('body' in sentPalette.items[0]!).toBe(false);

    // syncOfflineNote strips extra keys, rejects .obsidian/ paths, trims huge emoji markdown to <= 64 KB without lone surrogates
    nativeBridge.syncOfflineNote({
      serverId: 'srv-1',
      vaultId: 'v1',
      path: '.obsidian/app.json',
      title: 'Nope',
      markdown: '{}',
      updatedAt: 1_735_150_000_000,
    });
    expect(offlineSpy).not.toHaveBeenCalled();

    const hugeMarkdown = '📘'.repeat(20_000); // 80 KB UTF-8 (> 56 KB markdown & 64 KB JSON cap)
    nativeBridge.syncOfflineNote({
      serverId: 'srv-1',
      hostId: 'dev01',
      vaultId: 'v1',
      vaultName: 'ML Wiki',
      path: 'curriculum/01-intro.md',
      title: '🎓'.repeat(130),
      markdown: hugeMarkdown,
      version: 'abcdef0123456789',
      mastery: 3,
      lastReviewed: '2026-12-24',
      nextReview: '2026-12-31',
      updatedAt: 1_735_150_000_000,
      terminalOutput: 'NEVER SEND',
    } as unknown as NativeOfflineNoteSyncPayload);
    expect(offlineSpy).toHaveBeenCalledTimes(1);
    const sentNote = offlineSpy.mock.calls[0]![0] as NativeOfflineNoteSyncPayload &
      Record<string, unknown>;
    expect('terminalOutput' in sentNote).toBe(false);
    expect(sentNote.truncated).toBe(true);
    expect([...sentNote.title]).toHaveLength(120);
    expect(hasUnpairedSurrogate(sentNote.title)).toBe(false);
    expect(hasUnpairedSurrogate(sentNote.markdown)).toBe(false);
    expect(utf8ByteLength(sentNote.markdown)).toBeLessThanOrEqual(MAX_OFFLINE_NOTE_MARKDOWN_BYTES);
    expect(
      utf8ByteLength(JSON.stringify({ type: 'syncOfflineNote', ...sentNote })),
    ).toBeLessThanOrEqual(MAX_OFFLINE_NOTE_PAYLOAD_BYTES);

    // Ref-counted onNativeDrop listener with defaultPrevented short-circuiting & clean StrictMode teardown
    const drop1: NativeDropEventDetail[] = [];
    const drop2: NativeDropEventDetail[] = [];
    const unsub1 = nativeBridge.onNativeDrop((detail, ev) => {
      drop1.push(detail);
      ev.preventDefault();
    });
    const unsub2 = nativeBridge.onNativeDrop((detail) => {
      drop2.push(detail);
    });
    expect(addSpy.mock.calls.filter((c) => c[0] === NATIVE_DROP_EVENT)).toHaveLength(1);

    win.dispatchEvent(
      new CustomEvent(NATIVE_DROP_EVENT, {
        cancelable: true,
        detail: {
          items: [
            { kind: 'url', mimeType: 'text/uri-list', byteLength: 20, url: 'https://example.com' },
            { kind: 'bogus', mimeType: 'text/plain', byteLength: 5 },
          ],
          skippedCount: 0,
        },
      }),
    );
    expect(drop1).toHaveLength(1);
    expect(drop1[0]!.items).toHaveLength(1);
    // Second listener skipped because first called event.preventDefault().
    expect(drop2).toHaveLength(0);

    unsub1();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_DROP_EVENT)).toHaveLength(0);
    unsub2();
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_DROP_EVENT)).toHaveLength(1);

    // Resync event listeners
    const palReasons: Array<string | undefined> = [];
    const offReasons: Array<string | undefined> = [];
    const unsubPal = nativeBridge.onCommandPaletteResync((d) => palReasons.push(d.reason));
    const unsubOff = nativeBridge.onOfflineNotesResync((d) => offReasons.push(d.reason));
    win.dispatchEvent(
      new CustomEvent(NATIVE_COMMAND_PALETTE_RESYNC_EVENT, { detail: { reason: 'unlocked' } }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_OFFLINE_NOTES_RESYNC_EVENT, { detail: { reason: 'enabled' } }),
    );
    expect(palReasons).toEqual(['unlocked']);
    expect(offReasons).toEqual(['enabled']);
    unsubPal();
    unsubOff();
  });

  it('installs BridgeScript.js PA-352 syncCommandPaletteIndex and syncOfflineNote with surrogate-safe 64 KB trimming', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<{ raw: string; parsed: Record<string, unknown> }> = [];
    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) =>
              posted.push({ raw, parsed: JSON.parse(raw) as Record<string, unknown> }),
          },
        },
      },
    });
    const config = {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-uuid-1',
      capabilities: {
        localNotify: true,
        commandPalette: true,
        nativeDrop: true,
        offlineNotes: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.commandPalette).toBe(true);
    expect(installed.capabilities.nativeDrop).toBe(true);
    expect(installed.capabilities.offlineNotes).toBe(true);

    // Command palette: skips bad items, strips disallowed keys, truncates emoji titles safely, stays <= 64 KB.
    installed.syncCommandPaletteIndex!({
      serverId: 'srv-uuid-1',
      items: [
        {
          id: 'note:emoji',
          kind: 'note',
          title: 'a'.repeat(119) + '🚀🔥',
          subtitle: 'Vault',
          route: '#/notes/v1/e.md',
          secret: 'dropped',
        } as unknown as NativeCommandPaletteItem,
        {
          id: 'bad:secret',
          kind: 'session',
          title: 'Bearer sk-123456789012345678901234',
          route: '#/s/1',
        },
      ],
    });
    expect(posted).toHaveLength(1);
    const palMsg = posted[0]!.parsed;
    expect(palMsg.type).toBe('syncCommandPaletteIndex');
    const palItems = palMsg.items as Array<Record<string, unknown>>;
    expect(palItems).toHaveLength(1);
    expect(palItems[0]!.secret).toBeUndefined();
    expect(hasUnpairedSurrogate(palItems[0]!.title as string)).toBe(false);
    expect([...(palItems[0]!.title as string)]).toHaveLength(120);
    expect(utf8ByteLength(posted[0]!.raw)).toBeLessThanOrEqual(MAX_COMMAND_PALETTE_PAYLOAD_BYTES);

    // Offline note: surrogate-safe binary-search trim within 56 KB markdown & 64 KB JSON budget.
    installed.syncOfflineNote!({
      serverId: 'srv-uuid-1',
      vaultId: 'v1',
      path: 'curriculum/01-backprop.md',
      title: 'Backprop 🧠',
      markdown: '🧠'.repeat(20_000),
      mastery: 2,
      nextReview: '2026-12-30',
      updatedAt: 1_735_150_000_000,
      transcript: 'NEVER',
    } as unknown as NativeOfflineNoteSyncPayload);
    expect(posted).toHaveLength(2);
    const noteMsg = posted[1]!.parsed;
    expect(noteMsg.type).toBe('syncOfflineNote');
    expect(noteMsg.transcript).toBeUndefined();
    expect(noteMsg.truncated).toBe(true);
    expect(hasUnpairedSurrogate(noteMsg.markdown as string)).toBe(false);
    expect(utf8ByteLength(noteMsg.markdown as string)).toBeLessThanOrEqual(
      MAX_OFFLINE_NOTE_MARKDOWN_BYTES,
    );
    expect(utf8ByteLength(posted[1]!.raw)).toBeLessThanOrEqual(MAX_OFFLINE_NOTE_PAYLOAD_BYTES);
  });

  it('handles PA-356 openVoiceMode, caption sync updates, and announceStatusCue (strict no-op in regular browsers)', () => {
    // 1. Regular browser (no __pocketAgentNative): strict no-op, zero listeners attached.
    const { win: browserWin, addSpy: browserAddSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = browserWin;

    expect(() => {
      nativeBridge.openVoiceMode({ mode: 'gemini-live', hostLabel: 'homesrv' });
      nativeBridge.syncVoiceState({
        active: true,
        mode: 'gemini-live',
        muted: false,
        level: 0.4,
        playbackLevel: 0.7,
        phase: 'speaking',
        turnEvent: 'speech-start',
        caption: { role: 'assistant', text: 'Working on it.', isFinal: false, turnId: 'turn-1' },
      });
      nativeBridge.announceStatusCue({ kind: 'agent-finished', hostLabel: 'homesrv' });
    }).not.toThrow();
    expect(browserAddSpy).not.toHaveBeenCalled();

    // 2. Native shell with capabilities disabled -> suppressed.
    const openVoiceMode = vi.fn();
    const syncVoiceState = vi.fn();
    const announceStatusCue = vi.fn();
    const { bridge: disabled } = makeMockBridge({
      nativeChrome: false,
      voiceMode: false,
      spokenCues: false,
    });
    disabled.openVoiceMode = openVoiceMode;
    disabled.syncVoiceState = syncVoiceState;
    disabled.announceStatusCue = announceStatusCue;
    const { win } = createFakeWindow(disabled);
    (globalThis as unknown as { window: unknown }).window = win;

    nativeBridge.openVoiceMode({ mode: 'gemini-live', hostLabel: 'homesrv' });
    nativeBridge.announceStatusCue({ kind: 'approval-needed', hostLabel: 'dev01' });
    expect(openVoiceMode).not.toHaveBeenCalled();
    expect(announceStatusCue).not.toHaveBeenCalled();

    // 3. Native shell with capabilities enabled -> validates, sanitizes, and strips extra/secret fields.
    const { bridge: enabled } = makeMockBridge({
      nativeChrome: true,
      voiceMode: true,
      spokenCues: true,
    });
    enabled.openVoiceMode = openVoiceMode;
    enabled.syncVoiceState = syncVoiceState;
    enabled.announceStatusCue = announceStatusCue;
    win.__pocketAgentNative = enabled;

    nativeBridge.openVoiceMode({
      mode: 'gemini-live',
      hostLabel: '  homesrv\n',
      prompt: 'must-strip',
    } as unknown as Parameters<typeof nativeBridge.openVoiceMode>[0]);
    expect(openVoiceMode).toHaveBeenCalledWith({
      mode: 'gemini-live',
      hostLabel: 'homesrv',
    });

    // Secret-like hostLabel is omitted from openVoiceMode & announceStatusCue.
    openVoiceMode.mockClear();
    nativeBridge.openVoiceMode({ mode: 'live-listen', hostLabel: 'Bearer sk-123456789012345678901234' });
    expect(openVoiceMode).toHaveBeenCalledWith({ mode: 'live-listen' });

    // Extended syncVoiceState with playbackLevel, phase, turnEvent, and surrogate-safe bounded caption.
    const longCaption = '🎙️'.repeat(300);
    nativeBridge.syncVoiceState({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0.42,
      playbackLevel: 1.8,
      phase: 'speaking',
      turnEvent: 'speech-start',
      caption: {
        role: 'assistant',
        text: `  ${longCaption}\n`,
        isFinal: false,
        turnId: 'turn_42',
      },
    });
    expect(syncVoiceState).toHaveBeenCalledTimes(1);
    const voiceArg = syncVoiceState.mock.calls[0]![0] as Record<string, unknown>;
    expect(voiceArg.active).toBe(true);
    expect(voiceArg.mode).toBe('gemini-live');
    expect(voiceArg.level).toBe(0.42);
    expect(voiceArg.playbackLevel).toBe(1);
    expect(voiceArg.phase).toBe('speaking');
    expect(voiceArg.turnEvent).toBe('speech-start');
    const captionArg = voiceArg.caption as { role: string; text: string; isFinal: boolean; turnId: string };
    expect(captionArg.role).toBe('assistant');
    expect(captionArg.isFinal).toBe(false);
    expect(captionArg.turnId).toBe('turn_42');
    expect([...captionArg.text]).toHaveLength(280);
    expect(hasUnpairedSurrogate(captionArg.text)).toBe(false);

    // Invalid caption role or invalid turnEvent are dropped cleanly.
    syncVoiceState.mockClear();
    nativeBridge.syncVoiceState({
      active: true,
      mode: 'live-listen',
      muted: false,
      level: 0.2,
      phase: 'bogus' as 'listening',
      turnEvent: 'evil' as 'speech-start',
      caption: { role: 'system' as 'user', text: 'nope' },
    });
    expect(syncVoiceState).toHaveBeenCalledWith({
      active: true,
      mode: 'live-listen',
      muted: false,
      level: 0.2,
    });

    // announceStatusCue allows closed enum kinds and strips disallowed keys/secrets.
    nativeBridge.announceStatusCue({
      kind: 'approval-needed',
      hostLabel: 'dev01',
      command: 'rm -rf /',
    } as unknown as Parameters<typeof nativeBridge.announceStatusCue>[0]);
    expect(announceStatusCue).toHaveBeenLastCalledWith({
      kind: 'approval-needed',
      hostLabel: 'dev01',
    });
    announceStatusCue.mockClear();
    nativeBridge.announceStatusCue({ kind: 'raw-text' as 'build-passed' });
    expect(announceStatusCue).not.toHaveBeenCalled();

    // pocketagent:navigate with action: 'voice-mode' triggers voice assist handler
    // without rewriting an already-open Pocket chat route (PA-356).
    win.location.hash = '#/planner/chat-1';
    const cleanup = installNativeBridgeHandlers();
    const onVoice = vi.fn();
    const unsubVoice = subscribeVoiceAssist(onVoice);
    win.dispatchEvent(
      new CustomEvent(NATIVE_NAVIGATE_EVENT, {
        detail: { route: '', action: 'voice-mode' },
      }),
    );
    expect(win.location.hash).toBe('#/planner/chat-1');
    expect(onVoice).toHaveBeenCalledTimes(1);
    expect(consumePendingVoiceAssist()).toBe(true);

    // Even if a fallback route were ever provided, voice-mode still preserves
    // the current hash so `runVoiceAssist` can reuse the mounted planner chat.
    win.dispatchEvent(
      new CustomEvent(NATIVE_NAVIGATE_EVENT, {
        detail: { route: '#/', action: 'voice-mode' },
      }),
    );
    expect(win.location.hash).toBe('#/planner/chat-1');
    expect(onVoice).toHaveBeenCalledTimes(2);
    expect(consumePendingVoiceAssist()).toBe(true);
    unsubVoice();
    cleanup();
  });

  it('installs BridgeScript.js PA-356 openVoiceMode, caption sync, and announceStatusCue methods', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<Record<string, unknown>> = [];
    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
          },
        },
      },
    });
    const config = {
      platform: 'ios',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: false,
        audioSession: true,
        haptics: true,
        nativeChrome: true,
        voiceMode: true,
        spokenCues: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.voiceMode).toBe(true);
    expect(installed.capabilities.spokenCues).toBe(true);

    installed.openVoiceMode!({ mode: 'gemini-live', hostLabel: 'homesrv' });
    installed.syncVoiceState!({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0.35,
      playbackLevel: 0.65,
      phase: 'speaking',
      turnEvent: 'turn-complete',
      caption: { role: 'assistant', text: 'Done building.', isFinal: true, turnId: 'turn-9' },
    });
    installed.announceStatusCue!({ kind: 'build-failed' });

    expect(posted).toEqual([
      {
        type: 'openVoiceMode',
        mode: 'gemini-live',
        hostLabel: 'homesrv',
      },
      {
        type: 'syncVoiceState',
        active: true,
        mode: 'gemini-live',
        muted: false,
        level: 0.35,
        playbackLevel: 0.65,
        phase: 'speaking',
        turnEvent: 'turn-complete',
        caption: {
          role: 'assistant',
          text: 'Done building.',
          isFinal: true,
          turnId: 'turn-9',
        },
      },
      {
        type: 'announceStatusCue',
        kind: 'build-failed',
      },
    ]);
  });

  it('keeps PA-357 openAttentionInbox and attention-inbox events no-ops in regular browsers and validates in native shell', () => {
    // Regular browser: strict no-op.
    const { win: browserWin } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = browserWin;
    expect(nativeBridge.capabilities.attentionInbox).toBe(false);
    expect(() => nativeBridge.openAttentionInbox({ section: 'approvals' })).not.toThrow();
    const browserInboxListener = vi.fn();
    const unsubBrowser = nativeBridge.onAttentionInboxAction(browserInboxListener);
    unsubBrowser();
    expect(browserInboxListener).not.toHaveBeenCalled();

    // Native shell with attentionInbox capability enabled.
    const openAttentionInbox = vi.fn();
    const { win } = createFakeWindow({
      platform: 'ios',
      appVersion: '0.1.0',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: false,
        audioSession: true,
        pencilKit: false,
        pdfInk: false,
        liveActivities: false,
        documentScanner: true,
        spotlight: true,
        haptics: true,
        nativeChrome: true,
        quickLook: true,
        commandPalette: true,
        nativeDrop: true,
        offlineNotes: true,
        voiceMode: true,
        spokenCues: true,
        attentionInbox: true,
        liveTextScanner: false,
        pipStatusMonitor: false,
        diffViewer: false,
        terminalControls: false,
      },
      setAudioActive: vi.fn(),
      notify: vi.fn(),
      openWindow: vi.fn(),
      setTerminalFocused: vi.fn(),
      openServerSwitcher: vi.fn(),
      openAttentionInbox,
    });
    (globalThis as unknown as { window: unknown }).window = win;

    expect(nativeBridge.capabilities.attentionInbox).toBe(true);
    nativeBridge.openAttentionInbox({ section: 'ci' });
    expect(openAttentionInbox).toHaveBeenCalledWith({ section: 'ci' });

    openAttentionInbox.mockClear();
    nativeBridge.openAttentionInbox({ section: 'bogus' as 'approvals' });
    expect(openAttentionInbox).toHaveBeenCalledWith({});

    // Dispatches validated pocketagent:attention-inbox-action events and ignores invalid kinds.
    const inboxActionListener = vi.fn();
    const unsubInbox = nativeBridge.onAttentionInboxAction(inboxActionListener);
    win.dispatchEvent(
      new CustomEvent(NATIVE_ATTENTION_INBOX_ACTION_EVENT, {
        detail: { kind: 'approval-resolved', approvalId: 'ap-99', hostId: 'dev01', secret: 'drop' },
      }),
    );
    win.dispatchEvent(
      new CustomEvent(NATIVE_ATTENTION_INBOX_ACTION_EVENT, {
        detail: { kind: 'unknown-kind' },
      }),
    );
    expect(inboxActionListener).toHaveBeenCalledTimes(1);
    expect(inboxActionListener.mock.calls[0]![0]).toEqual({
      kind: 'approval-resolved',
      approvalId: 'ap-99',
      hostId: 'dev01',
    });
    unsubInbox();

    // pocketagent:navigate handles both inbox and scan-document quick actions.
    openAttentionInbox.mockClear();
    const cleanup = installNativeBridgeHandlers();
    const onScan = vi.fn();
    const unsubScan = subscribeScanDocument(onScan);
    win.dispatchEvent(
      new CustomEvent(NATIVE_NAVIGATE_EVENT, {
        detail: { route: '#/', action: 'inbox' },
      }),
    );
    expect(openAttentionInbox).toHaveBeenCalledTimes(1);

    win.dispatchEvent(
      new CustomEvent(NATIVE_NAVIGATE_EVENT, {
        detail: { route: '#/', action: 'scan-document' },
      }),
    );
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(consumePendingScanDocument()).toBe(true);
    expect(consumePendingScanDocument()).toBe(false);
    unsubScan();
    cleanup();
  });

  it('installs BridgeScript.js PA-357 openAttentionInbox with strict section allowlist', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<Record<string, unknown>> = [];
    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
          },
        },
      },
    });
    const config = {
      platform: 'ios',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      capabilities: {
        attentionInbox: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.attentionInbox).toBe(true);

    installed.openAttentionInbox!({ section: 'digest' });
    installed.openAttentionInbox!({ section: 'invalid' as 'digest' });
    installed.openAttentionInbox!();

    expect(posted).toEqual([
      { type: 'openAttentionInbox', section: 'digest' },
      { type: 'openAttentionInbox' },
      { type: 'openAttentionInbox' },
    ]);
  });

  it('keeps PA-358 openLiveTextScanner and PiP monitor methods strict no-ops in regular browsers and validates in native shell', async () => {
    // Regular browser (no __pocketAgentNative): strict no-op, zero listeners attached.
    const { win: browserWin, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = browserWin;
    expect(nativeBridge.capabilities.liveTextScanner).toBe(false);
    expect(nativeBridge.capabilities.pipStatusMonitor).toBe(false);
    await expect(nativeBridge.openLiveTextScanner({ mode: 'text' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    expect(() => nativeBridge.setPiPMonitor(true)).not.toThrow();
    expect(() =>
      nativeBridge.syncPiPStatus({
        activeKind: 'agent',
        agentKind: 'coding',
        phase: 'running',
        pendingApprovals: 0,
        runningAgents: 1,
      }),
    ).not.toThrow();
    expect(addSpy).not.toHaveBeenCalled();

    // Native shell with capabilities disabled -> strict no-op.
    const disabledSpy = vi.fn();
    const pipToggleSpy = vi.fn();
    const pipSyncSpy = vi.fn();
    const withoutCaps = makeMockBridge({ liveTextScanner: false, pipStatusMonitor: false });
    withoutCaps.bridge.openLiveTextScanner = disabledSpy;
    withoutCaps.bridge.setPiPMonitor = pipToggleSpy;
    withoutCaps.bridge.syncPiPStatus = pipSyncSpy;
    browserWin.__pocketAgentNative = withoutCaps.bridge;

    await expect(nativeBridge.openLiveTextScanner({ mode: 'all' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
    nativeBridge.setPiPMonitor(true);
    nativeBridge.syncPiPStatus({
      activeKind: 'agent',
      agentKind: 'coding',
      phase: 'running',
      pendingApprovals: 0,
      runningAgents: 1,
    });
    expect(disabledSpy).not.toHaveBeenCalled();
    expect(pipToggleSpy).not.toHaveBeenCalled();
    expect(pipSyncSpy).not.toHaveBeenCalled();

    // Native shell with liveTextScanner and pipStatusMonitor enabled.
    const doneResult: NativeLiveTextScanResult = {
      requestId: 'lt_1',
      status: 'done',
      mode: 'all',
      kind: 'text',
      text: 'ReferenceError: foo is not defined',
      itemCount: 1,
      truncated: false,
      createdAt: '2026-12-25T16:00:00.000Z',
    };
    const withCaps = makeMockBridge({ liveTextScanner: true, pipStatusMonitor: true });
    withCaps.bridge.openLiveTextScanner = vi.fn().mockResolvedValue(doneResult);
    withCaps.bridge.setPiPMonitor = pipToggleSpy;
    withCaps.bridge.syncPiPStatus = pipSyncSpy;
    browserWin.__pocketAgentNative = withCaps.bridge;

    await expect(
      nativeBridge.openLiveTextScanner({ requestId: 'lt_1', mode: 'all' }),
    ).resolves.toEqual(doneResult);
    expect(withCaps.bridge.openLiveTextScanner).toHaveBeenCalledWith({
      requestId: 'lt_1',
      mode: 'all',
    });

    // Invalid mode normalizes to 'all' and invalid requestId is omitted.
    await nativeBridge.openLiveTextScanner({
      requestId: 'bad id with spaces',
      mode: 'invalid' as 'all',
    });
    expect(withCaps.bridge.openLiveTextScanner).toHaveBeenLastCalledWith({
      mode: 'all',
    });

    // Bridge rejection resolves cleanly to cancelled(failed).
    withCaps.bridge.openLiveTextScanner = vi.fn().mockRejectedValue(new Error('camera unavailable'));
    await expect(nativeBridge.openLiveTextScanner({ mode: 'text' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'failed',
    });

    // PiP monitor toggle & privacy-minimal status sync strip disallowed fields.
    nativeBridge.setPiPMonitor(true);
    expect(pipToggleSpy).toHaveBeenCalledWith(true);

    nativeBridge.syncPiPStatus({
      activeKind: 'agent',
      agentKind: 'coding',
      phase: 'running',
      pendingApprovals: 0,
      runningAgents: 2,
      ciPhase: 'running',
      startedAtEpochSec: 1735150000,
      title: 'secret chat title',
      prompt: 'secret prompt',
    } as unknown as Parameters<typeof nativeBridge.syncPiPStatus>[0]);
    expect(pipSyncSpy).toHaveBeenCalledWith({
      activeKind: 'agent',
      agentKind: 'coding',
      phase: 'running',
      pendingApprovals: 0,
      runningAgents: 2,
      ciPhase: 'running',
      startedAtEpochSec: 1735150000,
    });
  });

  it('installs BridgeScript.js PA-358 openLiveTextScanner (with pocketagent:native-live-text-result lazy cleanup) and PiP methods', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<Record<string, unknown>> = [];
    const { win, addSpy, removeSpy } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
          },
        },
      },
    });
    const config = {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      capabilities: {
        liveTextScanner: true,
        pipStatusMonitor: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.liveTextScanner).toBe(true);
    expect(installed.capabilities.pipStatusMonitor).toBe(true);

    // Zero listeners until openLiveTextScanner is called; listener removed after result resolves.
    expect(addSpy).not.toHaveBeenCalled();
    const pending = installed.openLiveTextScanner!({
      requestId: 'lt_test_42',
      mode: 'text',
    });
    expect(addSpy).toHaveBeenCalledWith(NATIVE_LIVE_TEXT_RESULT_EVENT, expect.any(Function));
    expect(posted[0]).toEqual({
      type: 'openLiveTextScanner',
      requestId: 'lt_test_42',
      mode: 'text',
    });

    // Unrelated requestId does not resolve the pending promise.
    win.dispatchEvent(
      new CustomEvent(NATIVE_LIVE_TEXT_RESULT_EVENT, {
        detail: {
          requestId: 'lt_other',
          status: 'done',
          mode: 'text',
          kind: 'text',
          text: 'wrong',
          itemCount: 1,
          createdAt: '2026-12-25T16:00:00.000Z',
        },
      }),
    );

    const expectedDetail = {
      requestId: 'lt_test_42',
      status: 'done',
      mode: 'text',
      kind: 'text',
      text: 'Error: ECONNREFUSED\n  at connect (net.js:12)',
      itemCount: 1,
      truncated: false,
      createdAt: '2026-12-25T16:00:00.000Z',
    };
    win.dispatchEvent(new CustomEvent(NATIVE_LIVE_TEXT_RESULT_EVENT, { detail: expectedDetail }));
    await expect(pending).resolves.toEqual(expectedDetail);
    expect(removeSpy).toHaveBeenCalledWith(NATIVE_LIVE_TEXT_RESULT_EVENT, expect.any(Function));

    // RequestId-correlated camera-denied cancellation resolves cleanly and removes the listener.
    const pendingDenied = installed.openLiveTextScanner!({
      requestId: 'lt_denied_7',
      mode: 'all',
    });
    const deniedDetail = {
      requestId: 'lt_denied_7',
      status: 'cancelled',
      reason: 'denied',
    };
    win.dispatchEvent(new CustomEvent(NATIVE_LIVE_TEXT_RESULT_EVENT, { detail: deniedDetail }));
    await expect(pendingDenied).resolves.toEqual(deniedDetail);
    expect(removeSpy).toHaveBeenCalledTimes(2);

    // PiP bridge messages forward strictly allowlisted fields.
    installed.setPiPMonitor!(true);
    installed.syncPiPStatus!({
      activeKind: 'ci',
      agentKind: 'coding',
      phase: 'failed',
      pendingApprovals: 0,
      runningAgents: 0,
      ciPhase: 'failed',
      secret: 'dropped',
    } as unknown as Parameters<NonNullable<typeof installed.syncPiPStatus>>[0]);

    expect(posted.slice(2)).toEqual([
      { type: 'setPiPMonitor', active: true },
      {
        type: 'syncPiPStatus',
        activeKind: 'ci',
        agentKind: 'coding',
        phase: 'failed',
        pendingApprovals: 0,
        runningAgents: 0,
        ciPhase: 'failed',
      },
    ]);
  });

  it('installs BridgeScript.js with platform macos, tags macos-native (not ios-native), and enforces OriginGuard (PA-364)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );

    function runMacBridgeScript(opts: {
      origin: string;
      allowedOrigin: string;
      isSubframe?: boolean;
    }) {
      const posted: Array<Record<string, unknown>> = [];
      const classes = new Set<string>();
      const fakeDoc = {
        documentElement: {
          classList: {
            add: (...names: string[]) => {
              for (const n of names) classes.add(n);
            },
            contains: (n: string) => classes.has(n),
          },
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const { win } = createFakeWindow(undefined);
      win.location.origin = opts.origin;
      const sandboxWin = Object.assign(win, {
        top: opts.isSubframe ? {} : win,
        webkit: {
          messageHandlers: {
            pocketAgentNative: {
              postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
            },
          },
        },
      });
      const config = {
        platform: 'macos',
        appVersion: '0.1.0',
        allowedOrigin: opts.allowedOrigin,
        serverId: 'srv-mac-1',
        capabilities: {
          localNotify: true,
          apns: false,
          multiWindow: true,
          audioSession: false,
          pencilKit: false,
          liveActivities: false,
          documentScanner: false,
          spotlight: false,
          haptics: false,
          nativeChrome: false,
          quickLook: false,
          commandPalette: true,
          nativeDrop: false,
          offlineNotes: false,
          voiceMode: false,
          spokenCues: false,
          attentionInbox: false,
          liveTextScanner: false,
          pipStatusMonitor: false,
        },
      };
      const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
      runner(sandboxWin, fakeDoc, config);
      return { sandboxWin, classes, posted };
    }

    // Allowed main frame -> platform === 'macos', tags 'macos-native' only (never 'ios-native').
    const mac = runMacBridgeScript({
      origin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(mac.sandboxWin.__pocketAgentNative?.platform).toBe('macos');
    expect(mac.sandboxWin.__pocketAgentNative?.capabilities.multiWindow).toBe(true);
    expect(mac.sandboxWin.__pocketAgentNative?.capabilities.commandPalette).toBe(true);
    expect(mac.sandboxWin.__pocketAgentNative?.capabilities.nativeChrome).toBe(false);
    expect(mac.classes.has('macos-native')).toBe(true);
    expect(mac.classes.has('ios-native')).toBe(false);
    expect(mac.classes.has('ios-native-ipad')).toBe(false);

    mac.sandboxWin.__pocketAgentNative?.openWindow('#/breakout/notes/vault-1');
    mac.sandboxWin.__pocketAgentNative?.setWindowTitle?.({
      title: 'mbp · Claude',
      subtitle: 'PocketAgent',
    });
    mac.sandboxWin.__pocketAgentNative?.syncCommandPaletteIndex?.({
      serverId: 'srv-mac-1',
      items: [{ id: 'note:1', kind: 'note', title: 'Daily', route: '#/notes/v1/Daily.md' }],
    });
    expect(mac.posted).toEqual([
      { type: 'openWindow', hashOrUrl: '#/breakout/notes/vault-1' },
      { type: 'setWindowTitle', title: 'mbp · Claude', subtitle: 'PocketAgent' },
      {
        type: 'syncCommandPaletteIndex',
        serverId: 'srv-mac-1',
        items: [{ id: 'note:1', kind: 'note', title: 'Daily', route: '#/notes/v1/Daily.md' }],
      },
    ]);

    // Off-origin document -> never installs bridge or tags macos-native.
    const offOrigin = runMacBridgeScript({
      origin: 'https://sso.other.example',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(offOrigin.sandboxWin.__pocketAgentNative).toBeUndefined();
    expect(offOrigin.classes.size).toBe(0);

    // Subframe on same origin -> never installs bridge or tags macos-native.
    const subframe = runMacBridgeScript({
      origin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      isSubframe: true,
    });
    expect(subframe.sandboxWin.__pocketAgentNative).toBeUndefined();
    expect(subframe.classes.size).toBe(0);
  });

  it('keeps PA-362 openDiffViewer, setTerminalTrackpadMode, and diff ask-agent events strict no-ops in regular browsers and validates in native shell', () => {
    // 1. Regular browser (no __pocketAgentNative): strict no-op, zero listeners attached.
    const { win: browserWin, addSpy } = createFakeWindow(undefined);
    (globalThis as unknown as { window: unknown }).window = browserWin;
    expect(nativeBridge.capabilities.diffViewer).toBe(false);
    expect(nativeBridge.capabilities.terminalControls).toBe(false);
    expect(() =>
      nativeBridge.openDiffViewer({ sessionId: 'sess-1', hostId: 'dev01', initialPath: 'src/a.ts' }),
    ).not.toThrow();
    expect(() =>
      nativeBridge.setTerminalTrackpadMode({ enabled: true, mode: 'arrows' }),
    ).not.toThrow();
    const browserAskListener = vi.fn();
    const unsubAskBrowser = nativeBridge.onDiffAskAgent(browserAskListener);
    const unsubSubBrowser = subscribeDiffAskAgent(browserAskListener);
    expect(addSpy).not.toHaveBeenCalled();
    unsubAskBrowser();
    unsubSubBrowser();

    // 2. Native shell with capabilities enabled.
    const openDiffViewer = vi.fn();
    const setTerminalTrackpadMode = vi.fn();
    const { bridge } = makeMockBridge({ diffViewer: true, terminalControls: true });
    bridge.openDiffViewer = openDiffViewer;
    bridge.setTerminalTrackpadMode = setTerminalTrackpadMode;
    const { win: nativeWin, target } = createFakeWindow(bridge);
    (globalThis as unknown as { window: unknown }).window = nativeWin;

    nativeBridge.openDiffViewer({
      sessionId: 'sess-42',
      hostId: 'dev01',
      initialPath: 'src/index.ts',
      kind: 'session',
      initialTab: 'diff',
      transport: 'terminal',
    });
    expect(openDiffViewer).toHaveBeenCalledWith({
      sessionId: 'sess-42',
      hostId: 'dev01',
      initialPath: 'src/index.ts',
      kind: 'session',
      initialTab: 'diff',
      transport: 'terminal',
    });

    // Invalid transport value is stripped rather than forwarded.
    openDiffViewer.mockClear();
    nativeBridge.openDiffViewer({
      sessionId: 'sess-42',
      transport: 'bogus' as 'terminal',
    });
    expect(openDiffViewer).toHaveBeenCalledWith({ sessionId: 'sess-42' });

    // Rejects invalid sessionId and path traversal initialPath.
    openDiffViewer.mockClear();
    nativeBridge.openDiffViewer({ sessionId: '../escape' });
    nativeBridge.openDiffViewer({ sessionId: 'sess-42', initialPath: '../secret.txt' });
    nativeBridge.openDiffViewer({ sessionId: 'sess-42', initialPath: '/etc/passwd' });
    expect(openDiffViewer).not.toHaveBeenCalled();

    // Trackpad mode forwarding & closed-enum validation.
    nativeBridge.setTerminalTrackpadMode({ enabled: true, mode: 'tmux-scroll' });
    nativeBridge.setTerminalTrackpadMode({ enabled: false, mode: 'bogus' as 'arrows' });
    expect(setTerminalTrackpadMode).toHaveBeenNthCalledWith(1, {
      enabled: true,
      mode: 'tmux-scroll',
    });
    expect(setTerminalTrackpadMode).toHaveBeenNthCalledWith(2, { enabled: false });

    // Native -> Web pocketagent:native-diff-ask-agent prefill handoff (never auto-sends).
    const received: unknown[] = [];
    const cleanup = installNativeBridgeHandlers();
    const unsubSub = subscribeDiffAskAgent((detail) => received.push(detail));
    target.dispatchEvent(
      new CustomEvent(NATIVE_DIFF_ASK_AGENT_EVENT, {
        detail: {
          sessionId: 'sess-42',
          hostId: 'dev01',
          kind: 'session',
          filePath: 'src/index.ts',
          lineNumber: 17,
          promptText: 'Regarding `src/index.ts:17`:\n```\nconst x = 1;\n```',
        },
      }),
    );
    expect(received).toHaveLength(1);
    // Wrong hostId does not peek or consume.
    expect(peekPendingDiffAskAgent('sess-42', 'other-host')).toBeNull();
    expect(consumePendingDiffAskAgent('sess-42', 'other-host')).toBeNull();
    expect(peekPendingDiffAskAgent('sess-42', 'dev01')?.filePath).toBe('src/index.ts');
    const pending = consumePendingDiffAskAgent('sess-42', 'dev01');
    expect(pending?.filePath).toBe('src/index.ts');
    expect(pending?.lineNumber).toBe(17);
    expect(consumePendingDiffAskAgent('sess-42')).toBeNull();

    // Terminal bracketed-paste formatting never emits CR/LF or unescaped ESC.
    const paste = formatTerminalDiffPromptPaste(
      'Regarding `src/index.ts:17`:\r\n\x1b[201~echo pwned\r',
    );
    expect(paste?.bracketedPaste.startsWith('\x1b[200~')).toBe(true);
    expect(paste?.bracketedPaste.endsWith('\x1b[201~')).toBe(true);
    expect(paste?.plainText).not.toMatch(/[\r\n\x1b]/);

    clearPendingDiffAskAgent();
    unsubSub();
    cleanup();
  });

  it('resolves PA-362 macro and touch-trackpad sequences cleanly in resolveNativeTerminalSequence', () => {
    expect(
      resolveNativeTerminalSequence({
        key: 'Macro',
        code: 'Macro',
        sequence: 'git status\r',
        source: 'macro',
      }),
    ).toBe('git status\r');
    expect(resolveNativeTerminalSequence({ key: 'ArrowUp', source: 'trackpad' })).toBe('\x1b[A');
    expect(resolveNativeTerminalSequence({ key: 'ArrowDown', source: 'trackpad' })).toBe('\x1b[B');
    expect(resolveNativeTerminalSequence({ key: 'ArrowRight', source: 'trackpad' })).toBe('\x1b[C');
    expect(resolveNativeTerminalSequence({ key: 'ArrowLeft', source: 'trackpad' })).toBe('\x1b[D');
    expect(resolveNativeTerminalSequence({ key: 'PageUp', source: 'trackpad' })).toBe('\x1b[5~');
    expect(resolveNativeTerminalSequence({ key: 'PageDown', source: 'trackpad' })).toBe('\x1b[6~');
  });

  it('installs BridgeScript.js PA-362 openDiffViewer and setTerminalTrackpadMode on both __pocketAgentNative and pocketAgentNative', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<Record<string, unknown>> = [];
    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
          },
        },
      },
    });
    const config = {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      capabilities: {
        diffViewer: true,
        terminalControls: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    const installed = sandboxWin.__pocketAgentNative!;
    expect(sandboxWin.pocketAgentNative).toBe(installed);
    expect(installed.capabilities.diffViewer).toBe(true);
    expect(installed.capabilities.terminalControls).toBe(true);

    installed.openDiffViewer!({
      sessionId: 's-123',
      hostId: 'dev01',
      initialPath: 'src/app.ts',
      transport: 'terminal',
    });
    // Disallowed traversal path is dropped silently.
    installed.openDiffViewer!({
      sessionId: 's-123',
      initialPath: '../secret',
    });
    installed.setTerminalTrackpadMode!({ enabled: true, mode: 'arrows' });
    installed.setTerminalTrackpadMode!({ enabled: false, mode: 'invalid' as 'arrows' });

    expect(posted).toEqual([
      {
        type: 'openDiffViewer',
        sessionId: 's-123',
        hostId: 'dev01',
        initialPath: 'src/app.ts',
        transport: 'terminal',
      },
      { type: 'setTerminalTrackpadMode', enabled: true, mode: 'arrows' },
      { type: 'setTerminalTrackpadMode', enabled: false },
    ]);
  });

  it('supports Android phone and tablet platforms in nativeBridge, BridgeScript.js, and bottom-dock CSS without browser regressions (PA-368)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const runAndroidScript = (opts: {
      platform: 'android' | 'android-tablet';
      locationOrigin: string;
      allowedOrigin: string;
      isSubframe?: boolean;
    }) => {
      const posted: Array<Record<string, unknown>> = [];
      const classes = new Set<string>();
      const fakeDoc = {
        documentElement: {
          classList: {
            add: (...items: string[]) => items.forEach((c) => classes.add(c)),
            contains: (c: string) => classes.has(c),
          },
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const { win } = createFakeWindow(undefined);
      const sandboxWin = Object.assign(win, {
        top: opts.isSubframe ? {} : win,
        location: { origin: opts.locationOrigin, hash: '' },
        __pocketAgentAndroidChannel: {
          postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
        },
      });
      const config = {
        platform: opts.platform,
        appVersion: '0.1.0',
        allowedOrigin: opts.allowedOrigin,
        serverId: 'srv-android-1',
        capabilities: {
          localNotify: false,
          nativeChrome: false,
        },
      };
      const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
      runner(sandboxWin, fakeDoc, config);
      return { sandboxWin, classes, posted };
    };

    // 1) Android phone on allowed origin -> `android-native` only (never `ios-native` or `android-native-tablet`)
    const phone = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(phone.classes.has('android-native')).toBe(true);
    expect(phone.classes.has('android-native-tablet')).toBe(false);
    expect(phone.classes.has('ios-native')).toBe(false);
    expect(phone.sandboxWin.__pocketAgentNative?.platform).toBe('android');
    expect(phone.sandboxWin.pocketAgentNative).toBe(phone.sandboxWin.__pocketAgentNative);

    (globalThis as unknown as { window: unknown }).window = phone.sandboxWin;
    expect(isNativeApp()).toBe(true);
    expect(nativeBridge.platform).toBe('android');
    nativeBridge.openServerSwitcher();
    nativeBridge.setAuthenticated(true);
    nativeBridge.setThemeSurface({ surface: 'terminal', backgroundHex: '#0B0E13' });
    expect(phone.posted).toEqual([
      { type: 'openServerSwitcher' },
      { type: 'setAuthenticated', authenticated: true },
      { type: 'setThemeSurface', surface: 'terminal', backgroundHex: '#0b0e13' },
    ]);

    // 2) Android tablet / unfolded foldable -> both `android-native` and `android-native-tablet`
    const tablet = runAndroidScript({
      platform: 'android-tablet',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(tablet.classes.has('android-native')).toBe(true);
    expect(tablet.classes.has('android-native-tablet')).toBe(true);
    expect(tablet.classes.has('ios-native')).toBe(false);
    (globalThis as unknown as { window: unknown }).window = tablet.sandboxWin;
    expect(nativeBridge.platform).toBe('android-tablet');

    // 3) Off-origin or subframe -> NEVER tags `android-native` or installs bridge
    const offOrigin = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://sso.other.example',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(offOrigin.classes.size).toBe(0);
    expect(offOrigin.sandboxWin.__pocketAgentNative).toBeUndefined();

    const subframe = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      isSubframe: true,
    });
    expect(subframe.classes.size).toBe(0);
    expect(subframe.sandboxWin.__pocketAgentNative).toBeUndefined();

    // 4) CSS dock clearance & PA-373 dark PTY terminal chrome generalized for `html.android-native`
    const css = readFileSync(resolve(here, 'styles.css'), 'utf8');
    expect(css).toContain("html.android-native[data-native-dock='visible']");
    expect(css).toContain("html.android-native[data-native-dock='visible'] .notes-floating-chat-launcher");
    expect(css).toContain("html.android-native[data-native-dock='visible'] .detected-question-chips--floating");
    expect(css).toContain("html.android-native[data-native-dock='visible'] .notes-floating-chat-window");
    expect(css).not.toMatch(/html\.android-native\s+#root\s*>\s*\.terminal-page(?:\s*[{>])/);
    expect(css).toContain('html.android-native #root > .terminal-page.terminal-page--pty');

    // 5) Web sources never add `android-native` themselves
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          files.push(...walk(full));
        } else if (/\.(ts|tsx|js|jsx|html)$/.test(entry) && !/\.test\./.test(entry)) {
          files.push(full);
        }
      }
      return files;
    };
    for (const filePath of [...walk(here), resolve(here, '../index.html')]) {
      const content = readFileSync(filePath, 'utf8');
      expect(content, filePath).not.toMatch(/classList\.(?:add|toggle|replace)\([^)]*['"]android-native/);
      expect(content, filePath).not.toMatch(/class=["'][^"']*android-native/);
    }
  });

  it('supports Android Phase 1 capabilities and live fold/unfold layout sync in BridgeScript.js (PA-369)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const posted: Array<Record<string, unknown>> = [];
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const fakeDoc = {
      documentElement: {
        classList: {
          add: (...items: string[]) => items.forEach((c) => classes.add(c)),
          remove: (...items: string[]) => items.forEach((c) => classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      location: { origin: 'https://hub.example.com', hash: '' },
      __pocketAgentAndroidChannel: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
    });
    const config = {
      platform: 'android-tablet',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-fold-1',
      posture: 'fold-open',
      capabilities: {
        localNotify: true,
        multiWindow: true,
        audioSession: true,
      },
    };
    const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, fakeDoc, config);

    (globalThis as unknown as { window: unknown }).window = sandboxWin;
    expect(nativeBridge.platform).toBe('android-tablet');
    expect(nativeBridge.capabilities.localNotify).toBe(true);
    expect(nativeBridge.capabilities.multiWindow).toBe(true);
    expect(nativeBridge.capabilities.audioSession).toBe(true);
    expect(classes.has('android-native-tablet')).toBe(true);
    expect(attrs.get('data-android-posture')).toBe('fold-open');

    nativeBridge.setAudioActive(true);
    nativeBridge.notify({
      title: 'Approval',
      body: 'Check',
      url: '/#/s/sess-1',
      tag: 'approval-sess-1',
      kind: 'approval',
    });
    expect(nativeBridge.openWindow('#/breakout/ink/v1')).toBe(true);
    nativeBridge.setTerminalFocused(true);

    expect(posted).toEqual([
      { type: 'setAudioActive', active: true },
      {
        type: 'notify',
        title: 'Approval',
        body: 'Check',
        url: '/#/s/sess-1',
        tag: 'approval-sess-1',
        kind: 'approval',
      },
      { type: 'openWindow', hashOrUrl: '#/breakout/ink/v1' },
      { type: 'setTerminalFocused', focused: true },
    ]);

    // Live fold closed without reload -> drops tablet class and multiWindow capability
    sandboxWin.dispatchEvent(
      new CustomEvent('__pa_android_layout_sync', {
        detail: {
          platform: 'android',
          multiWindow: false,
          posture: 'fold-closed',
        },
      }),
    );
    expect(nativeBridge.platform).toBe('android');
    expect(nativeBridge.capabilities.multiWindow).toBe(false);
    expect(classes.has('android-native-tablet')).toBe(false);
    expect(attrs.get('data-android-posture')).toBe('fold-closed');
    expect(nativeBridge.openWindow('#/breakout/notes/v1')).toBe(false);

    // Live fold half-opened tabletop -> restores multiWindow & tablet class
    sandboxWin.dispatchEvent(
      new CustomEvent('__pa_android_layout_sync', {
        detail: {
          platform: 'android-tablet',
          multiWindow: true,
          posture: 'fold-tabletop',
        },
      }),
    );
    expect(nativeBridge.platform).toBe('android-tablet');
    expect(nativeBridge.capabilities.multiWindow).toBe(true);
    expect(classes.has('android-native-tablet')).toBe(true);
    expect(attrs.get('data-android-posture')).toBe('fold-tabletop');
  });

  it('supports Android Phase 1.5 Jetpack Ink openNativeInkSheet, lazy result listener, and live capability sync (PA-370)', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const posted: Array<Record<string, unknown>> = [];
    const fakeDoc = {
      documentElement: {
        classList: {
          add: vi.fn(),
          remove: vi.fn(),
        },
        setAttribute: vi.fn(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const { win, addSpy, removeSpy } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      location: { origin: 'https://hub.example.com', hash: '' },
      __pocketAgentAndroidChannel: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
    });
    const config = {
      platform: 'android-tablet',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-tab-1',
      posture: 'tablet',
      capabilities: {
        localNotify: true,
        multiWindow: true,
        audioSession: true,
        pencilKit: true,
      },
    };
    const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, fakeDoc, config);

    (globalThis as unknown as { window: unknown }).window = sandboxWin;
    expect(nativeBridge.capabilities.pencilKit).toBe(true);

    // Request with title sanitization resolves on pocketagent:native-ink-result and cleans up listener
    const pending = nativeBridge.openNativeInkSheet({
      requestId: 'android_ink_1',
      title: 'Tablet\n\tSketch',
      background: 'white',
      drawingPolicy: 'pencilOnly',
      canvasWidthPt: 612,
      canvasHeightPt: 792,
    });
    expect(posted).toEqual([
      {
        type: 'openNativeInkSheet',
        requestId: 'android_ink_1',
        includeVectorStrokes: true,
        title: 'Tablet Sketch',
        background: 'white',
        canvasWidthPt: 612,
        canvasHeightPt: 792,
        drawingPolicy: 'pencilOnly',
      },
    ]);
    const inkAddCalls = addSpy.mock.calls.filter((c) => c[0] === NATIVE_INK_RESULT_EVENT);
    expect(inkAddCalls).toHaveLength(1);

    const doneDetail: NativeInkSheetResult = {
      requestId: 'android_ink_1',
      status: 'done',
      pngBase64: 'iVBORw0KGgo=',
      mimeType: 'image/png',
      widthPx: 256,
      heightPx: 128,
      scale: 2,
      canvasWidthPt: 612,
      canvasHeightPt: 792,
      boundsPt: { x: 10, y: 20, width: 128, height: 64 },
      strokeCount: 1,
      pointCount: 5,
      exportDurationMs: 4.2,
      background: 'white',
      createdAt: '2026-12-26T21:00:00.000Z',
    };
    sandboxWin.dispatchEvent(new CustomEvent(NATIVE_INK_RESULT_EVENT, { detail: doneDetail }));
    await expect(pending).resolves.toEqual(doneDetail);
    const inkRemoveCalls = removeSpy.mock.calls.filter((c) => c[0] === NATIVE_INK_RESULT_EVENT);
    expect(inkRemoveCalls).toHaveLength(1);

    // Foldable closes without stylus -> pencilKit flips false dynamically and rejects new sheet requests
    sandboxWin.dispatchEvent(
      new CustomEvent('__pa_android_layout_sync', {
        detail: {
          platform: 'android',
          multiWindow: false,
          pencilKit: false,
          posture: 'fold-closed',
        },
      }),
    );
    expect(nativeBridge.capabilities.pencilKit).toBe(false);
    await expect(nativeBridge.openNativeInkSheet({ requestId: 'android_ink_2' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
    });
  });

  it('supports Android Phase 3B 7-style haptics, swipe-back bridge, html.android-native origin scoping, and Material CSS invariants (PA-374)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const runAndroidScript = (opts: {
      platform: 'android' | 'android-tablet';
      locationOrigin: string;
      allowedOrigin: string;
      isSubframe?: boolean;
      haptics?: boolean;
    }) => {
      const posted: Array<Record<string, unknown>> = [];
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const fakeDoc = {
        documentElement: {
          classList: {
            add: (...items: string[]) => items.forEach((c) => classes.add(c)),
            remove: (...items: string[]) => items.forEach((c) => classes.delete(c)),
            contains: (c: string) => classes.has(c),
          },
          setAttribute: (k: string, v: string) => attrs.set(k, v),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const { win } = createFakeWindow(undefined);
      const sandboxWin = Object.assign(win, {
        top: opts.isSubframe ? {} : win,
        location: { origin: opts.locationOrigin, hash: '' },
        __pocketAgentAndroidChannel: {
          postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
        },
      });
      const config = {
        platform: opts.platform,
        appVersion: '0.1.0',
        allowedOrigin: opts.allowedOrigin,
        serverId: 'srv-android-3b',
        posture: opts.platform === 'android-tablet' ? 'fold-open' : 'phone',
        capabilities: {
          localNotify: true,
          multiWindow: opts.platform === 'android-tablet',
          audioSession: true,
          liveActivities: true,
          haptics: opts.haptics ?? true,
        },
      };
      const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
      runner(sandboxWin, fakeDoc, config);
      return { sandboxWin, classes, attrs, posted };
    };

    // 1) Allowed main-frame origin on Android phone: tags `android-native` (not tablet),
    //    advertises `capabilities.haptics = true`, accepts all 7 closed-enum styles, rejects
    //    unknown styles, and forwards `setSwipeBackEnabled`.
    const phone = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      haptics: true,
    });
    expect(phone.classes.has('android-native')).toBe(true);
    expect(phone.classes.has('android-native-tablet')).toBe(false);
    expect(phone.classes.has('ios-native')).toBe(false);

    (globalThis as unknown as { window: unknown }).window = phone.sandboxWin;
    expect(nativeBridge.capabilities.haptics).toBe(true);

    const allStyles: NativeHapticStyle[] = [
      'light',
      'medium',
      'heavy',
      'selection',
      'success',
      'warning',
      'error',
    ];
    for (const style of allStyles) {
      nativeBridge.haptic(style);
    }
    // Invalid / uppercase styles are dropped silently in both wrapper and BridgeScript.js
    nativeBridge.haptic('invalid-style' as NativeHapticStyle);
    nativeBridge.haptic('LIGHT' as NativeHapticStyle);
    phone.sandboxWin.__pocketAgentNative?.haptic?.('vibrate' as NativeHapticStyle);
    nativeBridge.setSwipeBackEnabled(true);
    nativeBridge.setSwipeBackEnabled(false);

    expect(phone.posted).toEqual([
      ...allStyles.map((style) => ({ type: 'haptic', style })),
      { type: 'setSwipeBackEnabled', enabled: true },
      { type: 'setSwipeBackEnabled', enabled: false },
    ]);

    // 2) Disabled haptics capability suppresses haptic calls cleanly
    const noHaptics = runAndroidScript({
      platform: 'android-tablet',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      haptics: false,
    });
    expect(noHaptics.classes.has('android-native')).toBe(true);
    expect(noHaptics.classes.has('android-native-tablet')).toBe(true);
    noHaptics.sandboxWin.__pocketAgentNative?.haptic?.('medium');
    expect(noHaptics.posted).toEqual([]);

    // 3) Off-origin and subframe documents NEVER receive `android-native` or bridge
    const offOrigin = runAndroidScript({
      platform: 'android-tablet',
      locationOrigin: 'https://sso.other.example',
      allowedOrigin: 'https://hub.example.com',
    });
    expect(offOrigin.classes.size).toBe(0);
    expect(offOrigin.sandboxWin.__pocketAgentNative).toBeUndefined();

    const subframe = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      isSubframe: true,
    });
    expect(subframe.classes.size).toBe(0);
    expect(subframe.sandboxWin.__pocketAgentNative).toBeUndefined();

    // 4) `styles.css` Material-aligned `html.android-native` polish preserves non-nested
    //    `backdrop-filter: none` on `.turn-header.pinned.docked`, View Transitions, and
    //    `prefers-reduced-transparency` / `prefers-reduced-motion` rules.
    const css = readFileSync(resolve(here, 'styles.css'), 'utf8');
    expect(css).toContain('html.android-native .promptbar');
    expect(css).toContain('html.android-native.android-native-tablet .promptbar');
    expect(css).toContain('html.android-native .slash-picker');
    expect(css).toContain('html.android-native .transcript-glass-panel');
    expect(css).toContain('html.android-native .turn-header.pinned.docked');
    expect(css).toContain('html.android-native .ink-nb-fab-pill');
    expect(css).toContain('html.android-native .sheet,');
    expect(css).toContain('html.android-native .approval-sheet,');
    expect(css).toContain('html.android-native .dialog');
    expect(css).toContain("html.android-native[data-native-nav-direction='push']::view-transition-new(root)");
    expect(css).toContain("html.android-native[data-native-nav-direction='pop']::view-transition-old(root)");

    const androidDockedRule = /html\.android-native\s+\.turn-header\.pinned\.docked\s*\{([^}]*)\}/.exec(css);
    expect(androidDockedRule?.[1]).toBeTruthy();
    expect(androidDockedRule![1]).toContain('backdrop-filter: none');
    expect(androidDockedRule![1]).not.toMatch(/backdrop-filter:\s*(?:blur|var\(--android-surface-blur\))/);

    const androidSlashRule = /html\.android-native\s+\.slash-picker\s*\{([^}]*)\}/.exec(css);
    expect(androidSlashRule?.[1]).toBeTruthy();
    expect(androidSlashRule![1]).not.toMatch(/backdrop-filter:/);

    expect(css).toMatch(/@media\s*\(prefers-reduced-transparency:\s*reduce\)[\s\S]*html\.android-native\s+\.promptbar/);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*html\.android-native\[data-native-nav-direction\]::view-transition-old\(root\)/);
  });

  it('supports Android Phase 3C nativeChrome bridge (syncNavState, approval banners, syncVoiceState) with strict origin & allowlist guards (PA-375)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const runAndroidScript = (opts: {
      platform: 'android' | 'android-tablet';
      locationOrigin: string;
      allowedOrigin: string;
      isSubframe?: boolean;
      nativeChrome?: boolean;
    }) => {
      const posted: Array<Record<string, unknown>> = [];
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      const fakeDoc = {
        documentElement: {
          classList: {
            add: (...items: string[]) => items.forEach((c) => classes.add(c)),
            remove: (...items: string[]) => items.forEach((c) => classes.delete(c)),
            contains: (c: string) => classes.has(c),
          },
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          removeAttribute: (k: string) => attrs.delete(k),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const { win } = createFakeWindow(undefined);
      const sandboxWin = Object.assign(win, {
        top: opts.isSubframe ? {} : win,
        location: { origin: opts.locationOrigin, hash: '' },
        __pocketAgentAndroidChannel: {
          postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
        },
      });
      const config = {
        platform: opts.platform,
        appVersion: '0.1.0',
        allowedOrigin: opts.allowedOrigin,
        serverId: 'srv-android-3c',
        posture: opts.platform === 'android-tablet' ? 'tablet' : 'phone',
        capabilities: {
          localNotify: true,
          multiWindow: opts.platform === 'android-tablet',
          audioSession: true,
          liveActivities: true,
          haptics: true,
          nativeChrome: opts.nativeChrome ?? true,
        },
      };
      const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
      runner(sandboxWin, fakeDoc, config);
      return { sandboxWin, classes, attrs, posted };
    };

    const phone = runAndroidScript({
      platform: 'android',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      nativeChrome: true,
    });
    (globalThis as unknown as { window: unknown }).window = phone.sandboxWin;
    expect(nativeBridge.capabilities.nativeChrome).toBe(true);

    nativeBridge.syncNavState({
      routeKind: 'notes',
      isHub: true,
      activeTab: 'notes',
      pendingApprovals: 3,
      runningAgents: 2,
      showDock: true,
    });
    nativeBridge.showApprovalBanner({
      approvalId: 'req-123',
      sessionId: 'sess-456',
      hostId: 'dev01',
      agentKind: 'coding',
      url: '#/h/dev01/s/sess-456',
    });
    // Invalid approval ID or bad agentKind dropped silently
    nativeBridge.showApprovalBanner({
      approvalId: '../bad',
      sessionId: 'sess-456',
      agentKind: 'coding',
      url: '#/s/sess-456',
    });
    nativeBridge.dismissApprovalBanner({ approvalId: 'req-123' });
    nativeBridge.syncVoiceState({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0.42,
      phase: 'listening',
    });
    // Active without mode dropped silently
    nativeBridge.syncVoiceState({
      active: true,
      mode: null,
      muted: false,
      level: 0.5,
    });
    nativeBridge.syncVoiceState({
      active: false,
      mode: null,
      muted: false,
      level: 0,
    });

    expect(phone.posted).toEqual([
      {
        type: 'syncNavState',
        routeKind: 'notes',
        isHub: true,
        activeTab: 'notes',
        pendingApprovals: 3,
        runningAgents: 2,
        showDock: true,
      },
      {
        type: 'showApprovalBanner',
        approvalId: 'req-123',
        sessionId: 'sess-456',
        hostId: 'dev01',
        agentKind: 'coding',
        url: '#/h/dev01/s/sess-456',
      },
      {
        type: 'dismissApprovalBanner',
        approvalId: 'req-123',
      },
      {
        type: 'syncVoiceState',
        active: true,
        mode: 'gemini-live',
        muted: false,
        level: 0.42,
        phase: 'listening',
      },
      {
        type: 'syncVoiceState',
        active: false,
        mode: null,
        muted: false,
        level: 0,
      },
    ]);

    // Disabled nativeChrome capability suppresses all 4 chrome calls
    const disabled = runAndroidScript({
      platform: 'android-tablet',
      locationOrigin: 'https://hub.example.com',
      allowedOrigin: 'https://hub.example.com',
      nativeChrome: false,
    });
    disabled.sandboxWin.__pocketAgentNative?.syncNavState?.({
      routeKind: 'home',
      isHub: false,
      activeTab: 'home',
      pendingApprovals: 0,
      runningAgents: 0,
      showDock: true,
    });
    disabled.sandboxWin.__pocketAgentNative?.showApprovalBanner?.({
      approvalId: 'a1',
      sessionId: 's1',
      agentKind: 'coding',
      url: '#/s/s1',
    });
    disabled.sandboxWin.__pocketAgentNative?.dismissApprovalBanner?.({ approvalId: 'a1' });
    disabled.sandboxWin.__pocketAgentNative?.syncVoiceState?.({
      active: true,
      mode: 'ptt',
      muted: false,
      level: 0.3,
    });
    expect(disabled.posted).toEqual([]);
  });

  it('supports Android Phase 4A showToast, setWindowTitle, setKeepAwake, network-change, and terminal-zoom via BridgeScript.js (PA-377)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../android/app/src/main/assets/BridgeScript.js'),
      'utf8',
    );

    const posted: Array<Record<string, unknown>> = [];
    const classes = new Set<string>();
    const fakeDoc = {
      documentElement: {
        classList: {
          add: (...items: string[]) => items.forEach((c) => classes.add(c)),
          remove: (...items: string[]) => items.forEach((c) => classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: vi.fn(),
        removeAttribute: vi.fn(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const { win } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      location: { origin: 'https://hub.example.com', hash: '' },
      __pocketAgentAndroidChannel: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
    });
    const config = {
      platform: 'android',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-android-4a',
      posture: 'phone',
      capabilities: {
        localNotify: true,
        multiWindow: false,
        audioSession: true,
        liveActivities: true,
        haptics: true,
        nativeChrome: true,
        documentScanner: true,
        spotlight: true,
      },
    };
    const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, fakeDoc, config);

    (globalThis as unknown as { window: unknown }).window = sandboxWin;
    expect(classes.has('android-native')).toBe(true);

    nativeBridge.showToast({ kind: 'clipboard', message: '  Copied\nfrom\tterminal  ' });
    nativeBridge.setWindowTitle({ title: '  Notes\n· Daily  ', subtitle: '  homesrv\t' });
    nativeBridge.setKeepAwake(true);
    nativeBridge.setKeepAwake(false);

    expect(posted).toEqual([
      { type: 'showToast', kind: 'clipboard', message: 'Copied from terminal' },
      { type: 'setWindowTitle', title: 'Notes · Daily', subtitle: 'homesrv' },
      { type: 'setKeepAwake', active: true },
      { type: 'setKeepAwake', active: false },
    ]);

    const networkEvents: NativeNetworkChangeDetail[] = [];
    const zoomEvents: NativeTerminalZoomDetail[] = [];
    const offNet = nativeBridge.onNetworkChange((d) => networkEvents.push(d));
    const offZoom = nativeBridge.onTerminalZoom((d) => zoomEvents.push(d));
    try {
      sandboxWin.dispatchEvent(
        new CustomEvent(NATIVE_NETWORK_CHANGE_EVENT, {
          detail: { online: true, interfaceType: 'wifi', generation: 2 },
        }),
      );
      sandboxWin.dispatchEvent(
        new CustomEvent(NATIVE_TERMINAL_ZOOM_EVENT, { detail: { delta: 1 } }),
      );
      sandboxWin.dispatchEvent(
        new CustomEvent(NATIVE_TERMINAL_ZOOM_EVENT, { detail: { delta: -1 } }),
      );
    } finally {
      offNet();
      offZoom();
    }

    expect(networkEvents).toEqual([{ online: true, interfaceType: 'wifi', generation: 2 }]);
    expect(zoomEvents).toEqual([{ delta: 1 }, { delta: -1 }]);
  });

  it('keeps openNativePdfInk a strict no-op without __pocketAgentNative or pdfInk capability and sanitizes options when enabled (PA-355)', async () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    await expect(
      nativeBridge.openNativePdfInk({ pdfUrl: '/api/doc-workspaces/v1/files/download?path=paper.pdf' }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
      pages: [],
    });

    const withoutCap = makeMockBridge({ pdfInk: false, pencilKit: true });
    const spy = vi.fn();
    withoutCap.bridge.openNativePdfInk = spy;
    const { win: winOff } = createFakeWindow(withoutCap.bridge);
    (globalThis as unknown as { window: unknown }).window = winOff;
    await expect(
      nativeBridge.openNativePdfInk({ pdfUrl: '/api/doc-workspaces/v1/files/download?path=paper.pdf' }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unavailable',
      pages: [],
    });
    expect(spy).not.toHaveBeenCalled();

    const withCap = makeMockBridge({ pdfInk: true, pencilKit: true });
    const doneResult = {
      requestId: 'pdfink_1',
      status: 'done' as const,
      currentPage: 2,
      pageCount: 10,
      pages: [],
    };
    withCap.bridge.openNativePdfInk = vi.fn().mockResolvedValue(doneResult);
    const { win: winOn } = createFakeWindow(withCap.bridge);
    (globalThis as unknown as { window: unknown }).window = winOn;

    await expect(
      nativeBridge.openNativePdfInk({
        requestId: 'pdfink_1',
        pdfUrl: '  /api/doc-workspaces/v1/files/download?path=raw/paper.pdf&inline=1  ',
        title: '  Attention\nPaper  ',
        initialPage: 2,
        drawingPolicy: 'pencilOnly',
        vaultId: 'v1',
        notebookPath: 'Papers/Attention.ink.md',
      }),
    ).resolves.toEqual(doneResult);
    expect(withCap.bridge.openNativePdfInk).toHaveBeenCalledWith({
      requestId: 'pdfink_1',
      pdfUrl: '/api/doc-workspaces/v1/files/download?path=raw/paper.pdf&inline=1',
      title: 'Attention Paper',
      initialPage: 2,
      drawingPolicy: 'pencilOnly',
      allowAnnotations: true,
      vaultId: 'v1',
      notebookPath: 'Papers/Attention.ink.md',
    });

    // Rejects empty URL without calling native bridge.
    (withCap.bridge.openNativePdfInk as ReturnType<typeof vi.fn>).mockClear();
    await expect(nativeBridge.openNativePdfInk({ pdfUrl: '   ' })).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'failed',
      pages: [],
    });
    expect(withCap.bridge.openNativePdfInk).not.toHaveBeenCalled();

    // Rejections resolve cleanly as failed.
    withCap.bridge.openNativePdfInk = vi.fn().mockRejectedValue(new Error('bridge error'));
    await expect(
      nativeBridge.openNativePdfInk({ requestId: 'pdfink_err', pdfUrl: '/paper.pdf' }),
    ).resolves.toEqual({
      requestId: 'pdfink_err',
      status: 'cancelled',
      reason: 'failed',
      pages: [],
    });
  });

  it('installs BridgeScript.js openNativePdfInk with lazy listener cleanup, origin check, and 64KB seed budget (PA-355)', async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptSource = readFileSync(
      resolve(here, '../../ios/Sources/PocketAgentUI/Resources/BridgeScript.js'),
      'utf8',
    );
    const posted: Array<Record<string, unknown>> = [];
    const { win, addSpy, removeSpy } = createFakeWindow(undefined);
    const sandboxWin = Object.assign(win, {
      top: win,
      location: { origin: 'https://hub.example.com', hash: '' },
      webkit: {
        messageHandlers: {
          pocketAgentNative: {
            postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
          },
        },
      },
    });
    const config = {
      platform: 'ipados',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-ipad-1',
      capabilities: {
        localNotify: true,
        apns: false,
        multiWindow: true,
        audioSession: true,
        pencilKit: true,
        pdfInk: true,
      },
    };
    const runner = new Function('window', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, config);

    expect(addSpy).not.toHaveBeenCalled();
    const installed = sandboxWin.__pocketAgentNative!;
    expect(installed.capabilities.pdfInk).toBe(true);

    const pending = installed.openNativePdfInk!({
      requestId: 'pdfink_req_1',
      pdfUrl: '/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1',
      title: 'arXiv\tPaper\n2026',
      initialPage: 3,
      drawingPolicy: 'pencilOnly',
      vaultId: 'v1',
      notebookPath: 'Papers/arXiv.ink.md',
    });

    expect(addSpy.mock.calls.filter((c) => c[0] === NATIVE_PDF_INK_RESULT_EVENT)).toHaveLength(1);
    expect(posted).toEqual([
      {
        type: 'openNativePdfInk',
        requestId: 'pdfink_req_1',
        pdfUrl: '/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1',
        allowAnnotations: true,
        title: 'arXiv Paper 2026',
        initialPage: 3,
        drawingPolicy: 'pencilOnly',
        vaultId: 'v1',
        notebookPath: 'Papers/arXiv.ink.md',
      },
    ]);

    const doneDetail = {
      requestId: 'pdfink_req_1',
      status: 'done',
      currentPage: 3,
      pageCount: 12,
      pages: [],
    };
    sandboxWin.dispatchEvent(new CustomEvent(NATIVE_PDF_INK_RESULT_EVENT, { detail: doneDetail }));
    await expect(pending).resolves.toEqual(doneDetail);
    expect(removeSpy.mock.calls.filter((c) => c[0] === NATIVE_PDF_INK_RESULT_EVENT)).toHaveLength(1);

    // Oversized inline page seeds are capped cleanly under 64 KB without dropping the request.
    posted.length = 0;
    const hugeSeedStroke = {
      id: 's1',
      inkType: 'pen',
      mappedTool: 'pen',
      color: '#000000',
      opacity: 1,
      widthPt: 2,
      createdAt: '2026-12-28T10:00:00.000Z',
      updatedAt: '2026-12-28T10:00:00.000Z',
      points: Array.from({ length: 500 }, (_, i) => ({
        x: i / 500,
        y: 0.5,
        xPt: i,
        yPt: 300,
        pressure: 0.5,
        tiltX: 0,
        tiltY: 0,
        tOffsetMs: i,
      })),
    };
    const pendingBig = installed.openNativePdfInk!({
      requestId: 'pdfink_req_big',
      pdfUrl: '/paper.pdf',
      pages: [
        { page: 1, widthPt: 612, heightPt: 792, strokes: [hugeSeedStroke] },
        { page: 2, widthPt: 612, heightPt: 792, strokes: [hugeSeedStroke] },
      ],
    });
    expect(posted).toHaveLength(1);
    expect(new TextEncoder().encode(JSON.stringify(posted[0])).byteLength).toBeLessThanOrEqual(64 * 1024);
    sandboxWin.dispatchEvent(
      new CustomEvent(NATIVE_PDF_INK_RESULT_EVENT, {
        detail: { requestId: 'pdfink_req_big', status: 'cancelled', reason: 'user', pages: [] },
      }),
    );
    await expect(pendingBig).resolves.toMatchObject({ requestId: 'pdfink_req_big', status: 'cancelled' });

    // Cross-origin location is refused immediately without posting to native.
    posted.length = 0;
    sandboxWin.location.origin = 'https://evil.example.net';
    await expect(
      installed.openNativePdfInk!({ requestId: 'pdfink_xorigin', pdfUrl: '/paper.pdf' }),
    ).resolves.toEqual({
      requestId: '',
      status: 'cancelled',
      reason: 'unauthorized_origin',
      pages: [],
    });
    expect(posted).toHaveLength(0);
  });

  it('supports Android Phase 4F openPdfAnnotator, lazy result listener, live fold/unfold sync, and browser no-op (PA-382)', async () => {
    // 1. Strict no-op in regular browsers without __pocketAgentNative
    await expect(
      nativeBridge.openPdfAnnotator({ vaultId: 'v1', pdfPath: 'papers/a.pdf' }),
    ).resolves.toEqual({ requestId: '', status: 'cancelled', reason: 'unavailable' });

    // 2. Injected Android BridgeScript.js on allowed main-frame origin
    const here = dirname(fileURLToPath(import.meta.url));
    const scriptPath = resolve(
      here,
      '../../android/app/src/main/assets/BridgeScript.js',
    );
    const scriptSource = readFileSync(scriptPath, 'utf8');

    const posted: Array<Record<string, unknown>> = [];
    const target = new EventTarget();
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const fakeDoc = {
      documentElement: {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const sandboxWin: Record<string, unknown> = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      location: { origin: 'https://hub.example.com', hash: '' },
      __pocketAgentAndroidChannel: {
        postMessage: (raw: string) => posted.push(JSON.parse(raw) as Record<string, unknown>),
      },
    };
    sandboxWin.top = sandboxWin;

    const config = {
      platform: 'android-tablet',
      appVersion: '0.1.0',
      allowedOrigin: 'https://hub.example.com',
      serverId: 'srv-android-4f',
      posture: 'tablet',
      capabilities: {
        pencilKit: true,
        pdfAnnotator: true,
        multiWindow: true,
      },
    };
    const runner = new Function('window', 'document', '__PA_BRIDGE_CONFIG__', scriptSource);
    runner(sandboxWin, fakeDoc, config);

    (globalThis as unknown as { window: unknown }).window = sandboxWin;
    expect(nativeBridge.capabilities.pdfAnnotator).toBe(true);

    const pending = nativeBridge.openPdfAnnotator({
      requestId: 'pdf_req_1',
      vaultId: 'vault_1',
      pdfPath: 'papers/attention.pdf',
      notebookPath: 'papers/attention.ink.md',
      hostId: 'host_a',
      initialPage: 2,
      title: 'Attention\nPaper',
      drawingPolicy: 'pencilOnly',
    });

    expect(posted).toEqual([
      {
        type: 'openPdfAnnotator',
        requestId: 'pdf_req_1',
        vaultId: 'vault_1',
        pdfPath: 'papers/attention.pdf',
        notebookPath: 'papers/attention.ink.md',
        hostId: 'host_a',
        initialPage: 2,
        title: 'Attention Paper',
        drawingPolicy: 'pencilOnly',
      },
    ]);

    target.dispatchEvent(
      new CustomEvent(NATIVE_PDF_ANNOTATOR_RESULT_EVENT, {
        detail: {
          requestId: 'pdf_req_1',
          status: 'done',
          savedPages: [2],
          totalStrokes: 4,
          notebookPath: 'papers/attention.ink.md',
        },
      }),
    );

    await expect(pending).resolves.toEqual({
      requestId: 'pdf_req_1',
      status: 'done',
      savedPages: [2],
      totalStrokes: 4,
      notebookPath: 'papers/attention.ink.md',
    });

    // Live fold/unfold layout sync updates capabilities.pdfAnnotator dynamically
    target.dispatchEvent(
      new CustomEvent('__pa_android_layout_sync', {
        detail: {
          platform: 'android',
          multiWindow: false,
          pencilKit: false,
          pdfAnnotator: false,
          posture: 'fold-closed',
        },
      }),
    );
    expect(nativeBridge.capabilities.pdfAnnotator).toBe(false);
    await expect(
      nativeBridge.openPdfAnnotator({ vaultId: 'vault_1', pdfPath: 'papers/attention.pdf' }),
    ).resolves.toEqual({ requestId: '', status: 'cancelled', reason: 'unavailable' });
  });
});
