import { PageDelta as PageDeltaSchema } from '@pocketagent/protocol';
import type { ExtensionMessage } from './messages.js';
import { PageWatchController, type TabSummary } from './watch-lifecycle.js';

/**
 * PA-214 / PA-215 / PA-216 / PA-217 (Page Watch): MV3 service worker.
 *
 * Thin Chrome API adapter around `PageWatchController` (`watch-lifecycle.ts`):
 * - Pairing (`POST /api/page-watch/pair/exchange`) and `pax_` token storage in
 *   `chrome.storage.local` (the extension holds NO LLM API keys)
 * - Side panel opening on extension icon click
 * - Explicit user-gesture multi-tab DOM watching (`activeTab` +
 *   `chrome.scripting.executeScript` with `allFrames: true` + visible `ON`
 *   action badge on every watched tab)
 * - Interactive Region Picker per watched tab
 * - Context-menu ("PocketAgent: Answer this") and side-panel "Answer Selection"
 *   for user-selected text (sent as a manual question, bypassing extraction)
 * - Pin / dismiss tracked questions in the side panel
 * - Explicit user-gesture multi-tab audio + optional mic capture via
 *   `chrome.tabCapture` + offscreen document (`USER_MEDIA`, `AUDIO_PLAYBACK`)
 *   with visible `REC` badge
 * - Teardown of ALL capture on Stop Watch, last Tab Close, or Token Revocation (401)
 * - Never logs page text, audio bytes, or speech transcripts (PA-213 invariant).
 */

const OFFSCREEN_PATH = 'offscreen.html';
const ANSWER_SELECTION_MENU_ID = 'pocketagent-answer-selection';
const CAPTURE_TAB_AUDIO_MENU_ID = 'pocketagent-capture-tab-audio';

export function registerBackgroundServiceWorker(
  chromeApi: typeof chrome = chrome,
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): PageWatchController {
  void chromeApi.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
    // Older Chromium builds or headless contexts without sidePanel action hook.
  });

  function registerContextMenus(): void {
    if (!chromeApi.contextMenus?.create) return;
    try {
      chromeApi.contextMenus.removeAll(() => {
        try {
          chromeApi.contextMenus.create(
            {
              id: ANSWER_SELECTION_MENU_ID,
              title: 'PocketAgent: Answer this',
              contexts: ['selection'],
            },
            () => {
              // Read lastError to avoid unchecked runtime error warning on reload.
              void chromeApi.runtime?.lastError;
            },
          );
          chromeApi.contextMenus.create(
            {
              id: CAPTURE_TAB_AUDIO_MENU_ID,
              title: 'PocketAgent: Capture Tab Audio',
              contexts: ['page', 'audio', 'video'],
            },
            () => {
              void chromeApi.runtime?.lastError;
            },
          );
        } catch {
          // Ignore in restricted environments.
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
      if (exact) return { id: exact.id, url: exact.url, title: exact.title };
      return { id: explicitTabId };
    }
    const active = await chromeApi.tabs.query({ active: true, currentWindow: true });
    const first = active[0];
    return first ? { id: first.id, url: first.url, title: first.title } : null;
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
        // Side panel not open — normal.
      });
    },
    queryActiveTab: resolveTargetTab,
    injectContentScript: async (tabId) => {
      try {
        await chromeApi.scripting.executeScript({
          target: { tabId, allFrames: true },
          files: ['content.js'],
        });
      } catch {
        // Fallback to top frame if a restricted subframe rejects injection.
        await chromeApi.scripting.executeScript({
          target: { tabId },
          files: ['content.js'],
        });
      }
    },
    readTabSelection: async (tabId) => {
      try {
        const results = await chromeApi.scripting.executeScript<string>({
          target: { tabId },
          func: () => (window.getSelection ? window.getSelection()?.toString() ?? '' : ''),
        });
        const text = results[0]?.result;
        return typeof text === 'string' ? text : null;
      } catch {
        return null;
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
        await chromeApi.action.setBadgeBackgroundColor({ tabId, color });
      }
      await chromeApi.action.setBadgeText({ tabId, text });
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
    if (info.menuItemId === CAPTURE_TAB_AUDIO_MENU_ID) {
      if (tab?.id !== undefined) {
        void chromeApi.sidePanel?.open?.({ tabId: tab.id }).catch(() => {});
        void controller.startTabAudio({ tabId: tab.id });
      }
      return;
    }
    if (info.menuItemId !== ANSWER_SELECTION_MENU_ID) return;
    const text = (info.selectionText ?? '').trim();
    if (!text) return;
    if (tab?.id !== undefined) {
      void chromeApi.sidePanel?.open?.({ tabId: tab.id }).catch(() => {});
    }
    void controller.answerSelection({
      text,
      tabId: tab?.id,
      url: info.pageUrl ?? tab?.url,
      title: tab?.title,
    });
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
      },
      tab ? { id: tab.id, url: tab.url, title: tab.title } : undefined,
    );
  });

  chromeApi.runtime.onMessage.addListener((raw, sender, sendResponse) => {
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
      case 'START_WATCH':
        void controller
          .startWatch({ tabId: msg.tabId, agentId: msg.agentId, preset: msg.preset })
          .then(sendResponse);
        return true;
      case 'ADD_TAB_TO_WATCH':
        void controller.addTabToWatch({ tabId: msg.tabId }).then(sendResponse);
        return true;
      case 'REMOVE_TAB_FROM_WATCH':
        void controller.removeTabFromWatch(msg.tabId).then(sendResponse);
        return true;
      case 'REBASELINE_WATCH':
        void controller.rebaselineWatch().then(sendResponse);
        return true;
      case 'STOP_WATCH':
        void controller.stopWatch(msg.tabId).then(sendResponse);
        return true;
      case 'START_REGION_PICKER':
        void controller.startRegionPicker(msg.tabId).then(sendResponse);
        return true;
      case 'CLEAR_REGION':
        void controller.clearRegion(msg.tabId).then(sendResponse);
        return true;
      case 'CONTENT_REGION_SELECTED':
        if (typeof sender.frameId === 'number' && sender.frameId > 0) {
          sendResponse({ ok: false });
          return false;
        }
        void controller
          .handleRegionSelected(sender.tab?.id ?? msg.tabId, msg.regionLabel, msg.regionSelector)
          .then(() => sendResponse({ ok: true }));
        return true;
      case 'CONTENT_REGION_CANCELLED':
        controller.handleRegionCancelled();
        sendResponse({ ok: true });
        return false;
      case 'ANSWER_SELECTION':
        void controller
          .answerSelection({
            text: msg.text,
            tabId: msg.tabId,
            url: msg.url,
            title: msg.title,
            agentId: msg.agentId,
            preset: msg.preset,
          })
          .then(sendResponse);
        return true;
      case 'REFRESH_QUESTIONS':
        void controller.refreshQuestions().then(sendResponse);
        return true;
      case 'PIN_QUESTION':
        void controller.pinQuestion(msg.questionId, msg.pinned).then(sendResponse);
        return true;
      case 'DISMISS_QUESTION':
        void controller.dismissQuestion(msg.questionId).then(sendResponse);
        return true;
      case 'PAGE_DELTA': {
        const frameSuffix =
          typeof sender.frameId === 'number' && sender.frameId > 0 ? `f${sender.frameId}:` : '';
        const rawDelta = msg.delta;
        const prefixedDelta =
          frameSuffix && rawDelta
            ? {
                ...rawDelta,
                tabId: sender.tab?.id ?? rawDelta.tabId,
                added: rawDelta.added.map((b) => ({
                  ...b,
                  key: b.key.startsWith('frame:') ? b.key : `${frameSuffix}${b.key}`,
                })),
                updated: rawDelta.updated.map((b) => ({
                  ...b,
                  key: b.key.startsWith('frame:') ? b.key : `${frameSuffix}${b.key}`,
                })),
                removedKeys: rawDelta.removedKeys.map((k) =>
                  k.startsWith('frame:') ? k : `${frameSuffix}${k}`,
                ),
              }
            : {
                ...rawDelta,
                tabId: sender.tab?.id ?? rawDelta.tabId,
              };
        const parsed = PageDeltaSchema.safeParse(prefixedDelta);
        if (!parsed.success) {
          sendResponse({ ok: false });
          return;
        }
        void controller.forwardPageDelta(parsed.data, sender.tab?.id, sender.frameId).then(sendResponse);
        return true;
      }
      case 'START_TAB_AUDIO':
        void controller
          .startTabAudio({
            tabId: msg.tabId,
            includeMic: msg.includeMic,
            agentId: msg.agentId,
            preset: msg.preset,
          })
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
        void controller.handleOffscreenTrackEnded(msg.source, msg.tabId).then(() => sendResponse({ ok: true }));
        return true;
      default:
        return;
    }
  });

  // Reconcile persisted watch/audio state with any surviving offscreen document
  // on every MV3 service-worker startup (idle restart or browser startup) so
  // orphaned audio/mic capture never runs without an active watch and indicator.
  chromeApi.runtime?.onStartup?.addListener(() => {
    void controller.reconcileCaptureState();
  });
  void controller.reconcileCaptureState();

  return controller;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  registerBackgroundServiceWorker(chrome);
}
