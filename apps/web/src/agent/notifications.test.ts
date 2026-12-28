import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_ID } from '../api/host.js';
import type { PocketAgentNativeBridge } from '../native-bridge.js';
import {
  notificationsSupported,
  notifyApproval,
  notifyIdle,
  notifyTurnComplete,
  pushSupported,
} from './notifications.js';

function makeNativeBridge(localNotify = true) {
  const notify = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ios',
    appVersion: '0.1.0',
    capabilities: {
      localNotify,
      apns: false,
      multiWindow: false,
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
    },
    setAudioActive: vi.fn(),
    notify,
    openWindow: vi.fn(),
    setTerminalFocused: vi.fn(),
    openServerSwitcher: vi.fn(),
  };
  return { bridge, notify };
}

describe('notifications (PA-335 native fallback & Web Notification preservation)', () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalNotification = (globalThis as unknown as { Notification?: unknown }).Notification;

  function restoreGlobals() {
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    (globalThis as unknown as { document: unknown }).document = originalDocument;
    if (originalNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        value: originalNavigator,
        configurable: true,
        writable: true,
      });
    }
    if (originalNotification === undefined) {
      delete (globalThis as unknown as { Notification?: unknown }).Notification;
    } else {
      (globalThis as unknown as { Notification: unknown }).Notification = originalNotification;
    }
  }

  afterEach(() => {
    restoreGlobals();
  });

  it('falls back to nativeBridge.notify when window.Notification is absent (WKWebView)', async () => {
    const { bridge, notify } = makeNativeBridge(true);
    (globalThis as unknown as { window: unknown }).window = {
      isSecureContext: true,
      __pocketAgentNative: bridge,
    };
    (globalThis as unknown as { document: unknown }).document = {
      visibilityState: 'hidden',
      hasFocus: () => false,
    };
    delete (globalThis as unknown as { Notification?: unknown }).Notification;

    expect(notificationsSupported()).toBe(false);
    expect(pushSupported()).toBe(false);

    await notifyApproval('Approve bash?', 'sess-1', DEFAULT_HOST_ID);
    expect(notify).toHaveBeenCalledWith({
      title: 'PocketAgent — approval needed',
      body: 'Approve bash?',
      url: '/#/s/sess-1',
      tag: 'approval-sess-1',
      kind: 'approval',
    });

    await notifyTurnComplete('Build', 'sess-2', 'dev02');
    expect(notify).toHaveBeenCalledWith({
      title: 'PocketAgent — turn complete',
      body: 'Build finished and is waiting for your next prompt.',
      url: '/#/h/dev02/s/sess-2',
      tag: 'turn-complete-sess-2',
      kind: 'turn-complete',
    });

    await notifyIdle('Shell', 'sess-3');
    expect(notify).toHaveBeenCalledWith({
      title: 'PocketAgent — session idle',
      body: "Shell looks like it's waiting for you.",
      url: '/#/s/sess-3',
      tag: 'idle-sess-3',
      kind: 'idle',
    });
  });

  it('delivers native local notification for unfocused Split View window and skips when focused', async () => {
    const { bridge, notify } = makeNativeBridge(true);
    (globalThis as unknown as { window: unknown }).window = {
      isSecureContext: false,
      __pocketAgentNative: bridge,
    };
    (globalThis as unknown as { document: unknown }).document = {
      visibilityState: 'visible',
      hasFocus: () => false,
    };
    delete (globalThis as unknown as { Notification?: unknown }).Notification;

    await notifyApproval('Approve?', 's-1');
    expect(notify).toHaveBeenCalledTimes(1);

    notify.mockClear();
    (globalThis as unknown as { document: unknown }).document = {
      visibilityState: 'visible',
      hasFocus: () => true,
    };
    await notifyApproval('Approve?', 's-1');
    expect(notify).not.toHaveBeenCalled();
  });

  it('does nothing when neither window.Notification nor native localNotify is available', async () => {
    (globalThis as unknown as { window: unknown }).window = { isSecureContext: true };
    (globalThis as unknown as { document: unknown }).document = { visibilityState: 'hidden' };
    delete (globalThis as unknown as { Notification?: unknown }).Notification;

    await expect(notifyApproval('Hi', 's-1')).resolves.toBeUndefined();
    await expect(notifyTurnComplete('Hi', 's-1')).resolves.toBeUndefined();
    await expect(notifyIdle('Hi', 's-1')).resolves.toBeUndefined();
  });

  it('preserves desktop/Safari Web Notification and Web Push without invoking native bridge', async () => {
    const showNotification = vi.fn().mockResolvedValue(undefined);
    const NotificationCtor = vi.fn();
    (NotificationCtor as unknown as { permission: NotificationPermission }).permission = 'granted';
    const { bridge, notify } = makeNativeBridge(true);

    (globalThis as unknown as { Notification: unknown }).Notification = NotificationCtor;
    (globalThis as unknown as { window: unknown }).window = {
      isSecureContext: true,
      Notification: NotificationCtor,
      PushManager: {},
      __pocketAgentNative: bridge,
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        serviceWorker: {
          getRegistration: vi.fn().mockResolvedValue({ showNotification }),
        },
      },
      configurable: true,
      writable: true,
    });
    (globalThis as unknown as { document: unknown }).document = {
      visibilityState: 'hidden',
      hasFocus: () => false,
    };

    expect(notificationsSupported()).toBe(true);
    expect(pushSupported()).toBe(true);

    await notifyApproval('Deploy?', 's-9', 'prod');
    expect(showNotification).toHaveBeenCalledWith('PocketAgent — approval needed', {
      body: 'Deploy?',
      tag: 'approval-s-9',
      requireInteraction: true,
      data: { url: '/#/h/prod/s/s-9' },
    });
    expect(notify).not.toHaveBeenCalled();

    // When visible, Web Notification path stays silent just like before.
    showNotification.mockClear();
    (globalThis as unknown as { document: unknown }).document = { visibilityState: 'visible' };
    await notifyTurnComplete('Deploy', 's-9');
    expect(showNotification).not.toHaveBeenCalled();
    expect(NotificationCtor).not.toHaveBeenCalled();

    // When permission is denied, nothing fires.
    (NotificationCtor as unknown as { permission: NotificationPermission }).permission = 'denied';
    (globalThis as unknown as { document: unknown }).document = { visibilityState: 'hidden' };
    await notifyIdle('Deploy', 's-9');
    expect(showNotification).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
