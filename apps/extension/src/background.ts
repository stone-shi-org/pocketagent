import { PageDelta as PageDeltaSchema } from '@pocketagent/protocol';
import type { ExtensionMessage, WatchStatus } from './messages.js';

/**
 * PA-214 (Page Watch Phase 0): MV3 service worker.
 *
 * Coordinates:
 * - Side panel opening on extension icon click
 * - Explicit user-gesture DOM watching (`chrome.scripting.executeScript` + visible ON badge)
 * - Offscreen document lifecycle for `chrome.tabCapture` audio capture
 * - Status telemetry pushed to the side panel (never logging page text or audio)
 */

const OFFSCREEN_PATH = 'offscreen.html';

const status: WatchStatus = {
  watchingTabId: null,
  watchingUrl: null,
  watchingTitle: null,
  audioTabId: null,
  deltaCount: 0,
  lastDeltaBytes: 0,
  audioUtteranceCount: 0,
  lastAudioSample: null,
};

void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
  // Older Chromium builds or headless contexts without sidePanel action hook.
});

function broadcastStatus(): void {
  const msg: ExtensionMessage = { type: 'STATUS_UPDATED', status: { ...status } };
  chrome.runtime.sendMessage(msg).catch(() => {
    // Side panel not open — normal.
  });
}

async function resolveTargetTab(explicitTabId?: number): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (explicitTabId !== undefined) {
    return tabs.find((t) => t.id === explicitTabId) ?? { id: explicitTabId };
  }
  return tabs[0] ?? null;
}

async function startWatch(explicitTabId?: number): Promise<{ ok: boolean; error?: string }> {
  const tab = await resolveTargetTab(explicitTabId);
  if (!tab?.id) return { ok: false, error: 'No active tab to watch.' };

  if (status.watchingTabId !== null && status.watchingTabId !== tab.id) {
    await stopWatch(status.watchingTabId);
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js'],
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to inject content script.',
    };
  }

  status.watchingTabId = tab.id;
  status.watchingUrl = tab.url ?? null;
  status.watchingTitle = tab.title ?? null;
  status.deltaCount = 0;
  status.lastDeltaBytes = 0;

  await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#16a34a' });
  await chrome.action.setBadgeText({ tabId: tab.id, text: 'ON' });
  broadcastStatus();
  return { ok: true };
}

async function stopWatch(explicitTabId?: number): Promise<{ ok: boolean }> {
  const tabId = explicitTabId ?? status.watchingTabId;
  if (tabId !== null) {
    await chrome.tabs.sendMessage(tabId, { type: 'CONTENT_STOP_WATCH' } satisfies ExtensionMessage).catch(() => {});
    await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
  if (tabId === null || status.watchingTabId === tabId) {
    status.watchingTabId = null;
    status.watchingUrl = null;
    status.watchingTitle = null;
  }
  broadcastStatus();
  return { ok: true };
}

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [offscreenUrl],
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification:
      'Capture tab audio via chrome.tabCapture, re-route playback to speakers so the tab stays audible, and run VAD before sending utterances to live-stt.',
  });
}

async function startTabAudio(
  serverUrl: string,
  chatId: string | undefined,
  explicitTabId?: number,
): Promise<{ ok: boolean; error?: string }> {
  const tab = await resolveTargetTab(explicitTabId);
  if (!tab?.id) return { ok: false, error: 'No active tab for audio capture.' };

  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    await ensureOffscreenDocument();
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'OFFSCREEN_START_AUDIO',
      streamId,
      tabId: tab.id,
      serverUrl,
      ...(chatId ? { chatId } : {}),
    } satisfies ExtensionMessage);
    if (!res?.ok) {
      return { ok: false, error: res?.error ?? 'Offscreen audio start failed.' };
    }
    status.audioTabId = tab.id;
    status.audioUtteranceCount = 0;
    status.lastAudioSample = null;
    await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#dc2626' });
    await chrome.action.setBadgeText({ tabId: tab.id, text: 'REC' });
    broadcastStatus();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to start tab audio capture.',
    };
  }
}

async function stopTabAudio(): Promise<{ ok: boolean }> {
  const tabId = status.audioTabId;
  await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_AUDIO' } satisfies ExtensionMessage).catch(() => {});
  await chrome.offscreen.closeDocument().catch(() => {});
  status.audioTabId = null;
  if (tabId !== null) {
    const text = status.watchingTabId === tabId ? 'ON' : '';
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' }).catch(() => {});
    }
    await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  }
  broadcastStatus();
  return { ok: true };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (status.watchingTabId === tabId) {
    status.watchingTabId = null;
    status.watchingUrl = null;
    status.watchingTitle = null;
    broadcastStatus();
  }
  if (status.audioTabId === tabId) {
    void stopTabAudio();
  }
});

chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
  const msg = raw as ExtensionMessage | undefined;
  if (!msg || typeof msg !== 'object' || !('type' in msg)) return;

  switch (msg.type) {
    case 'GET_STATUS':
      sendResponse({ ...status });
      return;
    case 'START_WATCH':
      void startWatch(msg.tabId).then(sendResponse);
      return true;
    case 'STOP_WATCH':
      void stopWatch(msg.tabId).then(sendResponse);
      return true;
    case 'PAGE_DELTA': {
      const parsed = PageDeltaSchema.safeParse({
        ...msg.delta,
        tabId: sender.tab?.id ?? msg.delta.tabId,
      });
      if (parsed.success) {
        status.deltaCount++;
        status.lastDeltaBytes = parsed.data.diagnostics?.deltaBytes ?? 0;
        broadcastStatus();
      }
      sendResponse({ ok: parsed.success });
      return;
    }
    case 'START_TAB_AUDIO':
      void startTabAudio(msg.serverUrl, msg.chatId, msg.tabId).then(sendResponse);
      return true;
    case 'STOP_TAB_AUDIO':
      void stopTabAudio().then(sendResponse);
      return true;
    case 'AUDIO_METRIC':
      status.audioUtteranceCount++;
      status.lastAudioSample = msg.sample;
      broadcastStatus();
      sendResponse({ ok: true });
      return;
    default:
      return;
  }
});
