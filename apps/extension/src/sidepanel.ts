import type { ExtensionMessage, WatchStatus } from './messages.js';

/**
 * PA-214 (Page Watch Phase 0): Side panel UI hosting `<iframe src="<server>/embed/...">`.
 *
 * Displays active watched-tab / tab-audio state clearly (no stealth features)
 * and lets the operator test `/embed/` framing, cookie auth, SSE streaming,
 * DOM watching, and tab-audio capture at side-panel width (360-400 px).
 */

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const serverUrlInput = document.getElementById('server-url') as HTMLInputElement;
const chatIdInput = document.getElementById('chat-id') as HTMLInputElement;
const loadBtn = document.getElementById('load-btn') as HTMLButtonElement;
const watchBtn = document.getElementById('watch-btn') as HTMLButtonElement;
const audioBtn = document.getElementById('audio-btn') as HTMLButtonElement;
const statusText = document.getElementById('status-text') as HTMLSpanElement;
const extIdEl = document.getElementById('ext-id') as HTMLSpanElement;
const telemetryText = document.getElementById('telemetry-text') as HTMLSpanElement;
const frame = document.getElementById('pa-frame') as HTMLIFrameElement;

let currentStatus: WatchStatus = {
  watchingTabId: null,
  watchingUrl: null,
  watchingTitle: null,
  audioTabId: null,
  deltaCount: 0,
  lastDeltaBytes: 0,
  audioUtteranceCount: 0,
  lastAudioSample: null,
};

function buildEmbedUrl(serverUrl: string, chatId: string): string {
  const cleanBase = serverUrl.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
  const cleanChat = chatId.trim();
  return cleanChat
    ? `${cleanBase}/embed/#/planner/${encodeURIComponent(cleanChat)}`
    : `${cleanBase}/embed/`;
}

function loadFrame(): void {
  const url = buildEmbedUrl(serverUrlInput.value, chatIdInput.value);
  frame.src = url;
  void chrome.storage?.local?.set({
    serverUrl: serverUrlInput.value.trim(),
    chatId: chatIdInput.value.trim(),
  });
}

function renderStatus(next: WatchStatus): void {
  currentStatus = next;
  const watching = next.watchingTabId !== null;
  const capturing = next.audioTabId !== null;

  watchBtn.textContent = watching ? 'Stop Watch' : 'Watch Tab';
  watchBtn.classList.toggle('active', watching);

  audioBtn.textContent = capturing ? 'Stop Audio' : 'Tab Audio';
  audioBtn.classList.toggle('rec', capturing);

  const parts: string[] = [];
  if (watching) parts.push(`DOM #${next.watchingTabId}`);
  if (capturing) parts.push(`Audio #${next.audioTabId}`);
  statusText.textContent = parts.length > 0 ? parts.join(' + ') : 'Idle';

  const metrics: string[] = [];
  if (next.deltaCount > 0) metrics.push(`Δ${next.deltaCount} (${next.lastDeltaBytes}B)`);
  if (next.lastAudioSample) {
    metrics.push(`STT ${next.lastAudioSample.endOfSpeechToTranscriptMs}ms (${next.lastAudioSample.verdict})`);
  }
  telemetryText.textContent = metrics.join(' · ');
}

loadBtn.addEventListener('click', () => loadFrame());

watchBtn.addEventListener('click', async () => {
  const msg: ExtensionMessage =
    currentStatus.watchingTabId !== null ? { type: 'STOP_WATCH' } : { type: 'START_WATCH' };
  const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>(msg);
  if (res && res.ok === false && res.error) {
    statusText.textContent = res.error;
  }
});

audioBtn.addEventListener('click', async () => {
  const msg: ExtensionMessage =
    currentStatus.audioTabId !== null
      ? { type: 'STOP_TAB_AUDIO' }
      : {
          type: 'START_TAB_AUDIO',
          serverUrl: serverUrlInput.value.trim() || DEFAULT_SERVER_URL,
          ...(chatIdInput.value.trim() ? { chatId: chatIdInput.value.trim() } : {}),
        };
  const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>(msg);
  if (res && res.ok === false && res.error) {
    statusText.textContent = res.error;
  }
});

chrome.runtime.onMessage.addListener((raw) => {
  const msg = raw as ExtensionMessage | undefined;
  if (msg?.type === 'STATUS_UPDATED') {
    renderStatus(msg.status);
  } else if (msg?.type === 'AUDIO_ERROR') {
    statusText.textContent = msg.message;
  }
});

async function init(): Promise<void> {
  extIdEl.textContent = `ext:${chrome.runtime?.id ?? 'unknown'}`;

  // Allow Playwright spike harness to pass `?server=...&chatId=...` directly.
  const params = new URLSearchParams(window.location.search);
  const stored: Record<string, unknown> =
    (await chrome.storage?.local?.get(['serverUrl', 'chatId']).catch(() => ({}))) ?? {};
  const storedServerUrl = typeof stored['serverUrl'] === 'string' ? stored['serverUrl'] : '';
  const storedChatId = typeof stored['chatId'] === 'string' ? stored['chatId'] : '';
  serverUrlInput.value =
    params.get('server') ?? (storedServerUrl ? storedServerUrl : DEFAULT_SERVER_URL);
  chatIdInput.value = params.get('chatId') ?? storedChatId;

  const initialStatus = await chrome.runtime
    .sendMessage<WatchStatus>({ type: 'GET_STATUS' } satisfies ExtensionMessage)
    .catch(() => null);
  if (initialStatus) renderStatus(initialStatus);

  loadFrame();
}

void init();
