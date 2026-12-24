import { CoderPadSyncPayload } from '@pocketagent/protocol';
import type { ExtensionMessage } from './messages.js';
import { extractReadablePageInTab } from './page-reader.js';
import { PageWatchController, type TabSummary } from './watch-lifecycle.js';

/**
 * PocketAgent Browser Context: MV3 service worker.
 *
 * Thin Chrome API adapter around `PageWatchController` (`watch-lifecycle.ts`):
 * - Pairing (`POST /api/page-watch/pair/exchange`) and `pax_` token storage in
 *   `chrome.storage.local` (the extension holds NO LLM API keys)
 * - Live CoderPad.io snapshot syncing (`POST /api/page-watch/coderpad/sync`) +
 *   "Scan all files" & "Sync now" forwarding to `https://app.coderpad.io/*` tabs
 * - Explicit user-gesture multi-tab audio + optional mic capture via
 *   `chrome.tabCapture` + offscreen document (`USER_MEDIA`, `AUDIO_PLAYBACK`)
 *   with visible `REC` badge (no Chrome Side Panel and no auto-answering)
 * - Open PocketAgent tab detection (`Focus PA` / `Answer in PA`)
 * - Teardown of ALL capture on Stop, last Tab Close, Unpair, or 401 Revocation
 * - Never logs code, page text, audio bytes, or speech transcripts.
 */

const OFFSCREEN_PATH = 'offscreen.html';
const CLIP_SELECTION_MENU_ID = 'pocketagent-clip-selection';
const CLIP_LINK_MENU_ID = 'pocketagent-clip-link';
const CLIP_PAGE_MENU_ID = 'pocketagent-clip-page';
const CLIP_PAGE_INGEST_MENU_ID = 'pocketagent-clip-page-ingest';
const MENU_SEPARATOR_ID = 'pocketagent-menu-separator';
const CAPTURE_TAB_AUDIO_MENU_ID = 'pocketagent-capture-tab-audio';
const COMMAND_KEEPALIVE_ALARM = 'pocketagent-command-bridge-keepalive';

function formatVaultMenuTarget(vaultName: string | null): string {
  const cleaned = vaultName?.trim();
  if (!cleaned) return 'Knowledge Vault';
  return cleaned.length > 36 ? `${cleaned.slice(0, 35)}…` : cleaned;
}

export function registerBackgroundServiceWorker(
  chromeApi: typeof chrome = chrome,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): PageWatchController {
  let currentVaultLabel: string | null = null;

  function registerContextMenus(vaultName: string | null = currentVaultLabel): void {
    currentVaultLabel = vaultName;
    if (!chromeApi.contextMenus?.create) return;
    const target = formatVaultMenuTarget(vaultName);
    const items: chrome.contextMenus.CreateProperties[] = [
      {
        id: CLIP_SELECTION_MENU_ID,
        title: `Clip selection to ${target}`,
        contexts: ['selection'],
      },
      {
        id: CLIP_LINK_MENU_ID,
        title: `Clip link to ${target}`,
        contexts: ['link'],
      },
      {
        id: CLIP_PAGE_MENU_ID,
        title: `Clip page to ${target}`,
        contexts: ['page', 'selection', 'link'],
      },
      {
        id: CLIP_PAGE_INGEST_MENU_ID,
        title: 'Clip page & ingest with AI',
        contexts: ['page', 'selection'],
      },
      {
        id: MENU_SEPARATOR_ID,
        type: 'separator',
        contexts: ['page', 'selection', 'link', 'audio', 'video'],
      },
      {
        id: CAPTURE_TAB_AUDIO_MENU_ID,
        title: 'Capture tab audio',
        contexts: ['page', 'audio', 'video'],
      },
    ];
    try {
      chromeApi.contextMenus.removeAll(() => {
        for (const item of items) {
          try {
            chromeApi.contextMenus.create(item, () => {
              void chromeApi.runtime?.lastError;
            });
          } catch {
            // Ignore in restricted environments.
          }
        }
      });
    } catch {
      // Ignore if contextMenus unavailable.
    }
  }

  chromeApi.runtime?.onInstalled?.addListener(() => {
    registerContextMenus();
  });
  registerContextMenus();

  async function resolveTargetTab(explicitTabId?: number): Promise<TabSummary | null> {
    if (explicitTabId !== undefined) {
      const all = await chromeApi.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
      const exact = all.find((t) => t.id === explicitTabId);
      if (exact) {
        return {
          id: exact.id,
          url: exact.url,
          title: exact.title,
          active: exact.active,
          windowId: exact.windowId,
        };
      }
      return { id: explicitTabId };
    }
    const active = await chromeApi.tabs.query({ active: true, currentWindow: true });
    const first = active[0];
    return first
      ? {
          id: first.id,
          url: first.url,
          title: first.title,
          active: first.active,
          windowId: first.windowId,
        }
      : null;
  }

  async function hasOffscreenDocument(): Promise<boolean> {
    try {
      const offscreenUrl = chromeApi.runtime.getURL(OFFSCREEN_PATH);
      const existing = await chromeApi.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [offscreenUrl],
      });
      return existing.length > 0;
    } catch {
      return false;
    }
  }

  const sessionStorageArea = chromeApi.storage.session ?? chromeApi.storage.local;

  const controller = new PageWatchController({
    fetch: fetchImpl,
    storageGet: (keys) => chromeApi.storage.local.get([...keys]),
    storageSet: (items) => chromeApi.storage.local.set(items),
    storageRemove: (keys) => chromeApi.storage.local.remove([...keys]),
    sessionStorageGet: (keys) => sessionStorageArea.get([...keys]),
    sessionStorageSet: (items) => sessionStorageArea.set(items),
    sessionStorageRemove: (keys) => sessionStorageArea.remove([...keys]),
    broadcastStatus: (status) => {
      const msg: ExtensionMessage = { type: 'STATUS_UPDATED', status };
      chromeApi.runtime.sendMessage(msg).catch(() => {
        // Popup closed — normal.
      });
    },
    queryActiveTab: resolveTargetTab,
    queryTabs: async (filter) => {
      const tabs = await chromeApi.tabs.query(filter).catch(() => [] as chrome.tabs.Tab[]);
      return tabs.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: t.active,
        audible: t.audible,
        windowId: t.windowId,
      }));
    },
    hasOriginPermission: async (originPattern) => {
      try {
        return (await chromeApi.permissions?.contains?.({ origins: [originPattern] })) === true;
      } catch {
        return false;
      }
    },
    readTabContent: async (tabId, maxChars) => {
      if (!chromeApi.scripting?.executeScript) {
        return { tabId, ok: false, error: 'Scripting API unavailable.' };
      }
      try {
        const results = await chromeApi.scripting.executeScript({
          target: { tabId },
          func: extractReadablePageInTab,
          args: [maxChars],
        });
        const first = results?.[0]?.result;
        if (!first) {
          return { tabId, ok: false, error: 'No readable content returned from tab.' };
        }
        return { tabId, ...first };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/cannot access|missing host permission|not allowed/i.test(msg)) {
          return {
            tabId,
            ok: false,
            error:
              'Extension does not have host permission to read this website. Click "Allow all websites" or "Allow this site" in the PocketAgent Browser Context extension popup.',
          };
        }
        return { tabId, ok: false, error: msg || 'Failed to read tab.' };
      }
    },
    focusTab: async (tabId, windowId) => {
      if (typeof windowId === 'number' && chromeApi.windows?.update) {
        await chromeApi.windows.update(windowId, { focused: true }).catch(() => {});
      }
      if (chromeApi.tabs?.update) {
        await chromeApi.tabs.update(tabId, { active: true }).catch(() => {});
      }
    },
    updateTabUrl: async (tabId, url, windowId) => {
      if (typeof windowId === 'number' && chromeApi.windows?.update) {
        await chromeApi.windows.update(windowId, { focused: true }).catch(() => {});
      }
      if (chromeApi.tabs?.update) {
        await chromeApi.tabs.update(tabId, { active: true, url }).catch(() => {});
      }
    },
    openTab: async (url) => {
      if (chromeApi.tabs?.create) {
        await chromeApi.tabs.create({ url }).catch(() => {});
      }
    },
    onClipContextChanged: (vaultName) => {
      if (vaultName !== currentVaultLabel) {
        registerContextMenus(vaultName);
      }
    },
    sendTabMessage: async <T = unknown>(
      tabId: number,
      message: ExtensionMessage,
      options?: { frameId?: number },
    ): Promise<T> => {
      if (options?.frameId !== undefined) {
        return chromeApi.tabs.sendMessage<T>(tabId, message, { frameId: options.frameId });
      }
      return chromeApi.tabs.sendMessage<T>(tabId, message);
    },
    setBadge: async (tabId, text, color) => {
      if (color) {
        await chromeApi.action
          .setBadgeBackgroundColor(tabId !== undefined ? { tabId, color } : { color })
          .catch(() => {});
      }
      await chromeApi.action
        .setBadgeText(tabId !== undefined ? { tabId, text } : { text })
        .catch(() => {});
    },
    getTabCaptureStreamId: (tabId) => chromeApi.tabCapture.getMediaStreamId({ targetTabId: tabId }),
    hasOffscreenDocument,
    ensureOffscreenDocument: async () => {
      if (await hasOffscreenDocument()) return;
      await chromeApi.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
        justification:
          'Capture tab audio via chrome.tabCapture and optional microphone, play tab audio back so the tab is not muted, and run shared VAD before uploading speech utterances.',
      });
    },
    closeOffscreenDocument: async () => {
      await chromeApi.offscreen.closeDocument();
    },
    sendOffscreenMessage: <T = unknown>(message: ExtensionMessage) =>
      chromeApi.runtime.sendMessage<T>(message),
  });

  chromeApi.contextMenus?.onClicked?.addListener((info, tab) => {
    const tabId = tab?.id;
    const pageUrl = info.pageUrl || tab?.url;
    if (info.menuItemId === CAPTURE_TAB_AUDIO_MENU_ID && tabId !== undefined) {
      void controller.startTabAudio({ tabId });
      return;
    }
    if (info.menuItemId === CLIP_SELECTION_MENU_ID) {
      void controller.clipFromBrowser({
        mode: 'selection',
        ...(tabId !== undefined ? { tabId } : {}),
        ...(pageUrl ? { pageUrl } : {}),
        ...(info.selectionText ? { selectionText: info.selectionText } : {}),
      });
      return;
    }
    if (info.menuItemId === CLIP_LINK_MENU_ID && info.linkUrl) {
      void controller.clipFromBrowser({
        mode: 'link',
        ...(tabId !== undefined ? { tabId } : {}),
        linkUrl: info.linkUrl,
      });
      return;
    }
    if (info.menuItemId === CLIP_PAGE_MENU_ID) {
      void controller.clipFromBrowser({
        mode: 'page',
        ...(tabId !== undefined ? { tabId } : {}),
        ...(pageUrl ? { pageUrl } : {}),
      });
      return;
    }
    if (info.menuItemId === CLIP_PAGE_INGEST_MENU_ID) {
      void controller.clipFromBrowser({
        mode: 'page',
        ...(tabId !== undefined ? { tabId } : {}),
        ...(pageUrl ? { pageUrl } : {}),
        openAndIngest: true,
      });
    }
  });

  chromeApi.tabs.onCreated?.addListener((tab) => {
    void controller.handleTabCreated(
      tab
        ? {
            id: tab.id,
            url: tab.url,
            title: tab.title,
            active: tab.active,
            audible: tab.audible,
            windowId: tab.windowId,
          }
        : undefined,
    );
  });

  chromeApi.tabs.onActivated?.addListener((info) => {
    void controller.handleTabActivated(info.tabId);
  });

  chromeApi.tabs.onRemoved.addListener((tabId) => {
    void controller.handleTabRemoved(tabId);
  });

  chromeApi.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
    void controller.handleTabUpdated(
      tabId,
      {
        status: changeInfo.status,
        url: changeInfo.url,
        title: changeInfo.title,
        audible: changeInfo.audible,
      },
      tab
        ? {
            id: tab.id,
            url: tab.url,
            title: tab.title,
            active: tab.active,
            audible: tab.audible,
            windowId: tab.windowId,
          }
        : undefined,
    );
  });

  chromeApi.permissions?.onAdded?.addListener(() => {
    void controller.syncOpenTabs(true);
  });
  chromeApi.permissions?.onRemoved?.addListener(() => {
    void controller.syncOpenTabs(true);
  });

  try {
    chromeApi.alarms?.create?.(COMMAND_KEEPALIVE_ALARM, { periodInMinutes: 1 });
    chromeApi.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm.name === COMMAND_KEEPALIVE_ALARM) {
        void controller.handleKeepaliveAlarm();
      }
    });
  } catch {
    // Alarms unavailable in unit tests.
  }

  chromeApi.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
    const msg = raw as ExtensionMessage | undefined;
    if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

    switch (msg.type) {
      case 'GET_STATUS':
        void controller.getStatus().then(sendResponse);
        return true;
      case 'PAIR_EXTENSION':
        void controller.pairExtension(msg.serverUrl, msg.code, msg.label).then(sendResponse);
        return true;
      case 'UNPAIR_EXTENSION':
        void controller.unpairExtension().then(sendResponse);
        return true;
      case 'FETCH_CONFIG':
        void controller.fetchConfig().then(sendResponse);
        return true;
      case 'SET_CODERPAD_SYNC_ENABLED':
        void controller.setCoderPadSyncEnabled(msg.enabled).then(sendResponse);
        return true;
      case 'SET_OPEN_TABS_SYNC_ENABLED':
        void controller.setOpenTabsSyncEnabled(msg.enabled).then(sendResponse);
        return true;
      case 'REFRESH_OPEN_TABS':
        void controller.syncOpenTabs(true).then(sendResponse);
        return true;
      case 'PERMISSIONS_CHANGED':
        void controller.syncOpenTabs(true).then(sendResponse);
        return true;
      case 'CODERPAD_SYNC_SNAPSHOT': {
        const parsed = CoderPadSyncPayload.safeParse(msg.payload);
        if (!parsed.success) {
          sendResponse({ ok: false, error: 'Invalid CoderPad payload.' });
          return false;
        }
        void controller.syncCoderPadSnapshot(parsed.data).then(sendResponse);
        return true;
      }
      case 'CODERPAD_FORCE_SYNC_ALL':
        void controller.forceSyncCoderPadTabs().then(sendResponse);
        return true;
      case 'CODERPAD_SCAN_PROJECT_FILES_ALL':
        void controller.scanCoderPadProjectFiles().then(sendResponse);
        return true;
      case 'CODERPAD_CLEAR':
        void controller.clearCoderPadSnapshots().then(sendResponse);
        return true;
      case 'SET_DETECT_QUESTIONS':
        void controller.setDetectQuestions(msg.enabled, msg.includeMic).then(sendResponse);
        return true;
      case 'REFRESH_QUESTIONS':
        void controller.refreshQuestions().then(sendResponse);
        return true;
      case 'DISMISS_QUESTION':
        void controller.dismissQuestion(msg.questionId).then(sendResponse);
        return true;
      case 'ANSWER_QUESTION_IN_PA':
        void controller.answerQuestionInPa(msg.questionId).then(sendResponse);
        return true;
      case 'FOCUS_PA_TAB':
        void controller.focusPaTab().then(sendResponse);
        return true;
      case 'SET_DEFAULT_CLIP_VAULT':
        void controller.setDefaultClipVault(msg.vaultId).then(sendResponse);
        return true;
      case 'CLIP_CURRENT_PAGE':
        void controller
          .clipFromBrowser({
            mode: msg.mode ?? 'page',
            ...(msg.vaultId !== undefined ? { vaultId: msg.vaultId } : {}),
            ...(msg.openAndIngest !== undefined ? { openAndIngest: msg.openAndIngest } : {}),
            ...(msg.tabId !== undefined ? { tabId: msg.tabId } : {}),
          })
          .then(sendResponse);
        return true;
      case 'START_TAB_AUDIO':
        void controller
          .startTabAudio({ tabId: msg.tabId, includeMic: msg.includeMic })
          .then(sendResponse);
        return true;
      case 'STOP_TAB_AUDIO':
        void controller.stopTabAudio(msg.tabId).then(sendResponse);
        return true;
      case 'SET_MIC_ENABLED':
        void controller.setMicEnabled(msg.enabled).then(sendResponse);
        return true;
      case 'OFFSCREEN_AUDIO_UTTERANCE':
        void controller
          .handleAudioUtterance({
            source: msg.source,
            speaker: msg.speaker,
            tabId: msg.tabId,
            audioBase64: msg.audioBase64,
            pcmBytes: msg.pcmBytes,
            durationMs: msg.durationMs,
            voicedMs: msg.voicedMs,
            speechEndedAtMs: msg.speechEndedAtMs,
          })
          .then(sendResponse);
        return true;
      case 'OFFSCREEN_TRACK_ENDED':
        void controller
          .handleOffscreenTrackEnded(msg.source, msg.tabId)
          .then(() => sendResponse({ ok: true }));
        return true;
      default:
        return;
    }
  });

  chromeApi.runtime?.onStartup?.addListener(() => {
    void controller.reconcileCaptureState();
  });
  void controller.reconcileCaptureState();

  return controller;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  registerBackgroundServiceWorker(chrome);
}
