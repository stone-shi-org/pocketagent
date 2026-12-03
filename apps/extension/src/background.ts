import {
  CreatePageWatchResponse,
  ExchangePageWatchPairingCodeResponse,
  PageDelta as PageDeltaSchema,
  PageWatchConfigResponse,
  PostPageWatchDeltaResponse,
  type PageDelta,
} from '@pocketagent/protocol';
import type { ExtensionConfigPayload, ExtensionMessage, WatchStatus } from './messages.js';

/**
 * PA-214 / PA-215 (Page Watch): MV3 service worker.
 *
 * Coordinates:
 * - Pairing (`POST /api/page-watch/pair/exchange`) and `pax_` token storage in
 *   `chrome.storage.local` (the extension holds NO LLM API keys)
 * - Side panel opening on extension icon click
 * - Explicit user-gesture DOM watching (`activeTab` + `chrome.scripting.executeScript`
 *   with `allFrames: true` + visible `ON` action badge)
 * - Forwarding incremental `PAGE_DELTA` payloads to `POST /api/page-watch/watches/:id/deltas`
 * - "Re-baseline now" (`CONTENT_REBASELINE`) and Stop Watch
 * - Offscreen document lifecycle for `chrome.tabCapture` (Phase 2)
 * - Never logs page text or audio (PA-213 invariant).
 */

const OFFSCREEN_PATH = 'offscreen.html';
const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const STORAGE_KEYS = [
  'serverUrl',
  'paxToken',
  'tokenPrefix',
  'tokenLabel',
  'selectedAgentId',
  'selectedPreset',
] as const;

let paxToken: string | null = null;
let hydrated = false;

const status: WatchStatus = {
  paired: false,
  serverUrl: DEFAULT_SERVER_URL,
  tokenPrefix: null,
  tokenLabel: null,
  watchId: null,
  chatId: null,
  agentId: null,
  preset: null,
  watchingTabId: null,
  watchingUrl: null,
  watchingTitle: null,
  audioTabId: null,
  deltaCount: 0,
  lastDeltaBytes: 0,
  questionCount: 0,
  audioUtteranceCount: 0,
  lastAudioSample: null,
  diagnostics: null,
  lastError: null,
};

void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
  // Older Chromium builds or headless contexts without sidePanel action hook.
});

async function ensureHydrated(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const stored = await chrome.storage.local.get([...STORAGE_KEYS]);
    if (typeof stored['serverUrl'] === 'string' && stored['serverUrl'].trim()) {
      status.serverUrl = normalizeServerUrl(stored['serverUrl']);
    }
    if (typeof stored['paxToken'] === 'string' && stored['paxToken'].startsWith('pax_')) {
      paxToken = stored['paxToken'];
      status.paired = true;
      status.tokenPrefix = typeof stored['tokenPrefix'] === 'string' ? stored['tokenPrefix'] : paxToken.slice(0, 12);
      status.tokenLabel = typeof stored['tokenLabel'] === 'string' ? stored['tokenLabel'] : null;
    }
    if (typeof stored['selectedAgentId'] === 'string' && stored['selectedAgentId']) {
      status.agentId = stored['selectedAgentId'];
    }
    if (typeof stored['selectedPreset'] === 'string' && stored['selectedPreset']) {
      status.preset = stored['selectedPreset'];
    }
  } catch {
    // Storage unavailable in isolated tests
  }
}

function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
}

function broadcastStatus(): void {
  const msg: ExtensionMessage = { type: 'STATUS_UPDATED', status: { ...status } };
  chrome.runtime.sendMessage(msg).catch(() => {
    // Side panel not open — normal.
  });
}

async function clearPairing(reason?: string): Promise<void> {
  paxToken = null;
  status.paired = false;
  status.tokenPrefix = null;
  status.tokenLabel = null;
  status.lastError = reason ?? null;
  await chrome.storage.local.remove(['paxToken', 'tokenPrefix', 'tokenLabel']).catch(() => {});
  broadcastStatus();
}

async function apiFetch(
  path: string,
  init: { method?: string; body?: unknown; requireAuth?: boolean } = {},
): Promise<{ status: number; ok: boolean; json: unknown; errorMessage?: string }> {
  await ensureHydrated();
  const requireAuth = init.requireAuth !== false;
  if (requireAuth && !paxToken) {
    return { status: 401, ok: false, json: null, errorMessage: 'Extension is not paired.' };
  }

  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (requireAuth && paxToken) headers['authorization'] = `Bearer ${paxToken}`;

  const url = `${normalizeServerUrl(status.serverUrl)}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      mode: 'cors',
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (err) {
    return {
      status: 0,
      ok: false,
      json: null,
      errorMessage: err instanceof Error ? err.message : 'Network error contacting PocketAgent.',
    };
  }

  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // empty or non-json body
  }

  if (res.status === 401 && requireAuth) {
    await clearPairing('Extension token was revoked or rejected — pair again in Settings.');
  }

  const errorMessage =
    !res.ok && json && typeof json === 'object' && 'error' in json
      ? String((json as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`)
      : !res.ok
        ? `HTTP ${res.status}`
        : undefined;

  return { status: res.status, ok: res.ok, json, errorMessage };
}

async function pairExtension(
  serverUrl: string,
  code: string,
  label?: string,
): Promise<{ ok: boolean; error?: string }> {
  await ensureHydrated();
  status.serverUrl = normalizeServerUrl(serverUrl);
  status.lastError = null;
  await chrome.storage.local.set({ serverUrl: status.serverUrl }).catch(() => {});

  const res = await apiFetch('/api/page-watch/pair/exchange', {
    method: 'POST',
    requireAuth: false,
    body: {
      code: code.trim(),
      ...(label?.trim() ? { label: label.trim() } : {}),
    },
  });
  if (!res.ok) {
    status.lastError = res.errorMessage ?? 'Pairing failed.';
    broadcastStatus();
    return { ok: false, error: status.lastError };
  }

  const parsed = ExchangePageWatchPairingCodeResponse.safeParse(res.json);
  if (!parsed.success) {
    status.lastError = 'Server returned an unexpected pairing response.';
    broadcastStatus();
    return { ok: false, error: status.lastError };
  }

  paxToken = parsed.data.token;
  status.paired = true;
  status.tokenPrefix = parsed.data.client.tokenPrefix;
  status.tokenLabel = parsed.data.client.label;
  status.lastError = null;

  await chrome.storage.local
    .set({
      serverUrl: status.serverUrl,
      paxToken,
      tokenPrefix: status.tokenPrefix,
      tokenLabel: status.tokenLabel,
    })
    .catch(() => {});

  broadcastStatus();
  return { ok: true };
}

async function unpairExtension(): Promise<{ ok: true }> {
  await stopWatch();
  await clearPairing();
  return { ok: true };
}

async function fetchConfig(): Promise<ExtensionConfigPayload> {
  const res = await apiFetch('/api/page-watch/config', { method: 'GET' });
  if (!res.ok) {
    return { ok: false, error: res.errorMessage ?? 'Could not load Page Watch configuration.' };
  }
  const parsed = PageWatchConfigResponse.safeParse(res.json);
  if (!parsed.success) {
    return { ok: false, error: 'Invalid configuration payload from server.' };
  }
  return {
    ok: true,
    agents: parsed.data.agents,
    presets: parsed.data.presets,
  };
}

async function resolveTargetTab(explicitTabId?: number): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (explicitTabId !== undefined) {
    return tabs.find((t) => t.id === explicitTabId) ?? { id: explicitTabId };
  }
  return tabs[0] ?? null;
}

async function startWatch(opts: {
  tabId?: number;
  agentId?: string;
  preset?: string;
}): Promise<{ ok: boolean; watchId?: string; chatId?: string; error?: string }> {
  await ensureHydrated();
  const tab = await resolveTargetTab(opts.tabId);
  if (!tab?.id) return { ok: false, error: 'No active tab to watch.' };

  if (status.watchingTabId !== null && status.watchingTabId !== tab.id) {
    await stopWatch(status.watchingTabId);
  }

  let watchId: string | null = null;
  let chatId: string | null = null;
  if (paxToken) {
    const createRes = await apiFetch('/api/page-watch/watches', {
      method: 'POST',
      body: {
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.preset ? { preset: opts.preset } : {}),
        tabId: tab.id,
        ...(tab.url ? { url: tab.url } : {}),
      },
    });
    if (!createRes.ok) {
      status.lastError = createRes.errorMessage ?? 'Could not create watch session.';
      broadcastStatus();
      return { ok: false, error: status.lastError };
    }
    const parsed = CreatePageWatchResponse.safeParse(createRes.json);
    if (!parsed.success) {
      status.lastError = 'Server returned an unexpected watch response.';
      broadcastStatus();
      return { ok: false, error: status.lastError };
    }
    watchId = parsed.data.watch.id;
    chatId = parsed.data.watch.chatId;
  }

  // Inject into the main frame and all accessible iframes (`allFrames: true`).
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ['content.js'],
    });
  } catch (allFramesErr) {
    // Fallback to top frame if a restricted subframe rejects injection.
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js'],
      });
    } catch (err) {
      if (watchId) {
        await apiFetch(`/api/page-watch/watches/${encodeURIComponent(watchId)}/stop`, { method: 'POST' }).catch(
          () => {},
        );
      }
      const message =
        err instanceof Error
          ? err.message
          : allFramesErr instanceof Error
            ? allFramesErr.message
            : 'Failed to inject content script.';
      status.lastError = message;
      broadcastStatus();
      return { ok: false, error: message };
    }
  }

  status.watchId = watchId;
  status.chatId = chatId;
  status.agentId = opts.agentId ?? status.agentId;
  status.preset = opts.preset ?? status.preset;
  status.watchingTabId = tab.id;
  status.watchingUrl = tab.url ?? null;
  status.watchingTitle = tab.title ?? null;
  status.deltaCount = 0;
  status.lastDeltaBytes = 0;
  status.questionCount = 0;
  status.diagnostics = null;
  status.lastError = null;

  await chrome.storage.local
    .set({
      ...(status.agentId ? { selectedAgentId: status.agentId } : {}),
      ...(status.preset ? { selectedPreset: status.preset } : {}),
      ...(chatId ? { chatId } : {}),
    })
    .catch(() => {});

  await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#16a34a' });
  await chrome.action.setBadgeText({ tabId: tab.id, text: 'ON' });
  broadcastStatus();
  return { ok: true, ...(watchId ? { watchId } : {}), ...(chatId ? { chatId } : {}) };
}

async function rebaselineWatch(): Promise<{ ok: boolean; error?: string }> {
  if (status.watchingTabId === null) {
    return { ok: false, error: 'Not watching any tab.' };
  }
  await chrome.tabs
    .sendMessage(status.watchingTabId, { type: 'CONTENT_REBASELINE' } satisfies ExtensionMessage)
    .catch(() => {});
  return { ok: true };
}

async function stopWatch(explicitTabId?: number): Promise<{ ok: boolean }> {
  const tabId = explicitTabId ?? status.watchingTabId;
  const activeWatchId = status.watchId;
  if (tabId !== null) {
    await chrome.tabs.sendMessage(tabId, { type: 'CONTENT_STOP_WATCH' } satisfies ExtensionMessage).catch(() => {});
    await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  }
  if (tabId === null || status.watchingTabId === tabId) {
    status.watchingTabId = null;
    status.watchingUrl = null;
    status.watchingTitle = null;
    status.watchId = null;
    status.diagnostics = null;
  }
  if (activeWatchId && paxToken) {
    await apiFetch(`/api/page-watch/watches/${encodeURIComponent(activeWatchId)}/stop`, {
      method: 'POST',
    }).catch(() => {});
  }
  broadcastStatus();
  return { ok: true };
}

async function forwardPageDelta(delta: PageDelta): Promise<{ ok: boolean }> {
  status.deltaCount++;
  status.lastDeltaBytes = delta.diagnostics?.deltaBytes ?? 0;
  if (delta.diagnostics) {
    status.diagnostics = {
      canvasDetected: delta.diagnostics.canvasDetected,
      virtualizedDetected: delta.diagnostics.virtualizedDetected,
      redactedCount: delta.diagnostics.redactedCount,
    };
  }
  broadcastStatus();

  if (!status.watchId || !paxToken) {
    return { ok: true };
  }

  const res = await apiFetch(`/api/page-watch/watches/${encodeURIComponent(status.watchId)}/deltas`, {
    method: 'POST',
    body: delta,
  });
  if (!res.ok) {
    status.lastError = res.errorMessage ?? 'Failed to send page delta.';
    broadcastStatus();
    return { ok: false };
  }

  const parsed = PostPageWatchDeltaResponse.safeParse(res.json);
  if (parsed.success) {
    status.questionCount += parsed.data.dispatchedCount;
    status.lastError = null;
    broadcastStatus();
  }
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
    void stopWatch(tabId);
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
      void ensureHydrated().then(() => sendResponse({ ...status }));
      return true;
    case 'PAIR_EXTENSION':
      void pairExtension(msg.serverUrl, msg.code, msg.label).then(sendResponse);
      return true;
    case 'UNPAIR_EXTENSION':
      void unpairExtension().then(sendResponse);
      return true;
    case 'FETCH_CONFIG':
      void fetchConfig().then(sendResponse);
      return true;
    case 'START_WATCH':
      void startWatch({ tabId: msg.tabId, agentId: msg.agentId, preset: msg.preset }).then(sendResponse);
      return true;
    case 'REBASELINE_WATCH':
      void rebaselineWatch().then(sendResponse);
      return true;
    case 'STOP_WATCH':
      void stopWatch(msg.tabId).then(sendResponse);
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
              removedKeys: rawDelta.removedKeys.map((k) => (k.startsWith('frame:') ? k : `${frameSuffix}${k}`)),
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
      void forwardPageDelta(parsed.data).then(sendResponse);
      return true;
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
