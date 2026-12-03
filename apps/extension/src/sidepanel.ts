import type { ExtensionConfigPayload, ExtensionMessage, WatchStatus } from './messages.js';

/**
 * PA-214 / PA-215 (Page Watch): Side panel UI hosting `<iframe src="<server>/embed/...">`.
 *
 * - Pairs via a short one-time code minted in Settings -> Page Watch (stored as
 *   a `pax_` token in `chrome.storage.local`).
 * - Requests runtime `host_permissions` (`chrome.permissions.request`) for any
 *   non-localhost PocketAgent server URL inside the user gesture so
 *   `SameSite=Strict` cookies work inside the `/embed/` iframe (PA-214 finding).
 * - Starts/stops tab DOM watching from a user gesture, supports "Re-baseline now",
 *   and always keeps an "Open in tab" (`#/planner/<chatId>`) fallback.
 * - Clearly shows live watched-tab status and extension ID (no stealth features).
 */

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const pairPanel = document.getElementById('pair-panel') as HTMLElement;
const watchPanel = document.getElementById('watch-panel') as HTMLElement;
const serverUrlInput = document.getElementById('server-url') as HTMLInputElement;
const pairCodeInput = document.getElementById('pair-code') as HTMLInputElement;
const pairBtn = document.getElementById('pair-btn') as HTMLButtonElement;
const agentSelect = document.getElementById('agent-select') as HTMLSelectElement;
const presetSelect = document.getElementById('preset-select') as HTMLSelectElement;
const watchBtn = document.getElementById('watch-btn') as HTMLButtonElement;
const rebaselineBtn = document.getElementById('rebaseline-btn') as HTMLButtonElement;
const openTabBtn = document.getElementById('open-tab-btn') as HTMLButtonElement;
const unpairBtn = document.getElementById('unpair-btn') as HTMLButtonElement;
const errorBox = document.getElementById('error-box') as HTMLDivElement;
const warnBox = document.getElementById('warn-box') as HTMLDivElement;
const statusText = document.getElementById('status-text') as HTMLSpanElement;
const extIdEl = document.getElementById('ext-id') as HTMLSpanElement;
const telemetryText = document.getElementById('telemetry-text') as HTMLSpanElement;
const frame = document.getElementById('pa-frame') as HTMLIFrameElement;

let currentStatus: WatchStatus = {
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

let loadedFrameUrl = '';
let explicitQueryChatId = '';

function cleanBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
}

function buildEmbedUrl(serverUrl: string, chatId: string | null): string {
  const base = cleanBaseUrl(serverUrl);
  const cleanChat = (chatId ?? '').trim();
  return cleanChat
    ? `${base}/embed/#/planner/${encodeURIComponent(cleanChat)}`
    : `${base}/embed/`;
}

function buildTabUrl(serverUrl: string, chatId: string | null): string {
  const base = cleanBaseUrl(serverUrl);
  const cleanChat = (chatId ?? '').trim();
  return cleanChat ? `${base}/#/planner/${encodeURIComponent(cleanChat)}` : `${base}/`;
}

function showError(msg: string | null): void {
  if (msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  } else {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }
}

function showWarning(msg: string | null): void {
  if (msg) {
    warnBox.textContent = msg;
    warnBox.classList.remove('hidden');
  } else {
    warnBox.textContent = '';
    warnBox.classList.add('hidden');
  }
}

function syncFrame(serverUrl: string, chatId: string | null): void {
  const target = buildEmbedUrl(serverUrl, chatId || explicitQueryChatId || null);
  if (target !== loadedFrameUrl) {
    loadedFrameUrl = target;
    frame.src = target;
  }
}

/**
 * PA-214 mandatory requirement: `SameSite=Strict` cookies inside `/embed/`
 * require Chrome `host_permissions` for the server origin. Localhost is in the
 * static manifest; any remote/Tailscale origin is requested here inside the
 * Pair button's user gesture.
 */
async function ensureHostPermission(serverUrl: string): Promise<boolean> {
  let originPattern: string;
  try {
    const parsed = new URL(cleanBaseUrl(serverUrl));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    originPattern = `${parsed.origin}/*`;
  } catch {
    return false;
  }

  try {
    const already = await chrome.permissions?.contains?.({ origins: [originPattern] });
    if (already) return true;
    const granted = await chrome.permissions?.request?.({ origins: [originPattern] });
    return granted === true;
  } catch {
    return false;
  }
}

async function refreshConfig(): Promise<void> {
  if (!currentStatus.paired) return;
  const res = await chrome.runtime
    .sendMessage<ExtensionConfigPayload>({ type: 'FETCH_CONFIG' } satisfies ExtensionMessage)
    .catch(() => null);
  if (!res?.ok) {
    if (res?.error) showError(res.error);
    return;
  }

  agentSelect.innerHTML = '';
  for (const agent of res.agents ?? []) {
    const opt = document.createElement('option');
    opt.value = agent.id;
    opt.textContent = agent.name;
    agentSelect.appendChild(opt);
  }
  if (currentStatus.agentId && [...agentSelect.options].some((o) => o.value === currentStatus.agentId)) {
    agentSelect.value = currentStatus.agentId;
  }

  presetSelect.innerHTML = '';
  for (const preset of res.presets ?? []) {
    const opt = document.createElement('option');
    opt.value = preset.slug;
    opt.textContent = preset.name;
    presetSelect.appendChild(opt);
  }
  if (currentStatus.preset && [...presetSelect.options].some((o) => o.value === currentStatus.preset)) {
    presetSelect.value = currentStatus.preset;
  }
}

function renderStatus(next: WatchStatus): void {
  const wasPaired = currentStatus.paired;
  currentStatus = next;

  pairPanel.classList.toggle('hidden', next.paired);
  watchPanel.classList.toggle('hidden', !next.paired);

  if (next.serverUrl && document.activeElement !== serverUrlInput) {
    serverUrlInput.value = next.serverUrl;
  }

  const watching = next.watchingTabId !== null;
  watchBtn.textContent = watching ? 'Stop Watch' : 'Watch Tab';
  watchBtn.classList.toggle('active', watching);
  watchBtn.classList.toggle('primary', !watching);
  rebaselineBtn.disabled = !watching;
  agentSelect.disabled = watching;
  presetSelect.disabled = watching;

  const activeChatId = next.chatId || explicitQueryChatId || null;
  openTabBtn.disabled = !next.serverUrl;

  const parts: string[] = [];
  if (watching) {
    parts.push(`Watching tab #${next.watchingTabId}`);
  } else if (next.paired) {
    parts.push(`Paired (${next.tokenPrefix ?? 'pax_'}…)`);
  } else {
    parts.push('Not paired');
  }
  statusText.textContent = parts.join(' · ');

  const metrics: string[] = [];
  if (next.deltaCount > 0) metrics.push(`Δ${next.deltaCount} (${next.lastDeltaBytes}B)`);
  if (next.questionCount > 0) metrics.push(`Q:${next.questionCount}`);
  telemetryText.textContent = metrics.join(' · ');

  showError(next.lastError);

  if (next.diagnostics?.canvasDetected) {
    showWarning('Canvas-rendered page detected — DOM text may be incomplete.');
  } else if (next.diagnostics?.virtualizedDetected) {
    showWarning('Virtualized editor detected — only visible lines are watched.');
  } else {
    showWarning(null);
  }

  if (next.paired && !wasPaired) {
    void refreshConfig();
  }
  if (next.paired || activeChatId) {
    syncFrame(next.serverUrl, activeChatId);
  }
}

pairBtn.addEventListener('click', async () => {
  const serverUrl = cleanBaseUrl(serverUrlInput.value);
  const code = pairCodeInput.value.trim();
  if (!code) {
    showError('Enter the pairing code from PocketAgent Settings → Page Watch.');
    return;
  }

  pairBtn.disabled = true;
  showError(null);
  try {
    const hasHostPerm = await ensureHostPermission(serverUrl);
    if (!hasHostPerm) {
      showWarning(
        'Host permission was not granted — the embedded side panel may not keep its login cookie. Use "Open in tab" as a fallback.',
      );
    }
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'PAIR_EXTENSION',
      serverUrl,
      code,
    } satisfies ExtensionMessage);
    if (!res?.ok) {
      showError(res?.error ?? 'Pairing failed.');
    } else {
      pairCodeInput.value = '';
      await refreshConfig();
    }
  } finally {
    pairBtn.disabled = false;
  }
});

watchBtn.addEventListener('click', async () => {
  showError(null);
  watchBtn.disabled = true;
  try {
    if (currentStatus.watchingTabId !== null) {
      await chrome.runtime.sendMessage({ type: 'STOP_WATCH' } satisfies ExtensionMessage);
    } else {
      const res = await chrome.runtime.sendMessage<{
        ok?: boolean;
        watchId?: string;
        chatId?: string;
        error?: string;
      }>({
        type: 'START_WATCH',
        ...(agentSelect.value ? { agentId: agentSelect.value } : {}),
        ...(presetSelect.value ? { preset: presetSelect.value } : {}),
      } satisfies ExtensionMessage);
      if (!res?.ok) {
        showError(res?.error ?? 'Could not start watching this tab.');
      } else if (res.chatId) {
        syncFrame(currentStatus.serverUrl, res.chatId);
      }
    }
  } finally {
    watchBtn.disabled = false;
  }
});

rebaselineBtn.addEventListener('click', async () => {
  rebaselineBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'REBASELINE_WATCH',
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    rebaselineBtn.disabled = currentStatus.watchingTabId === null;
  }
});

openTabBtn.addEventListener('click', () => {
  const url = buildTabUrl(currentStatus.serverUrl, currentStatus.chatId || explicitQueryChatId || null);
  void chrome.tabs?.create?.({ url });
});

unpairBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'UNPAIR_EXTENSION' } satisfies ExtensionMessage);
  loadedFrameUrl = '';
  frame.src = 'about:blank';
});

chrome.runtime.onMessage.addListener((raw) => {
  const msg = raw as ExtensionMessage | undefined;
  if (msg?.type === 'STATUS_UPDATED') {
    renderStatus(msg.status);
  } else if (msg?.type === 'AUDIO_ERROR') {
    showError(msg.message);
  }
});

async function init(): Promise<void> {
  extIdEl.textContent = `ext:${chrome.runtime?.id ?? 'unknown'}`;

  const params = new URLSearchParams(window.location.search);
  const queryServer = params.get('server')?.trim() ?? '';
  explicitQueryChatId = params.get('chatId')?.trim() ?? '';

  const initialStatus = await chrome.runtime
    .sendMessage<WatchStatus>({ type: 'GET_STATUS' } satisfies ExtensionMessage)
    .catch(() => null);

  if (initialStatus) {
    if (queryServer && !initialStatus.paired) {
      initialStatus.serverUrl = cleanBaseUrl(queryServer);
    }
    renderStatus(initialStatus);
    if (initialStatus.paired) {
      await refreshConfig();
    }
  } else {
    serverUrlInput.value = queryServer || DEFAULT_SERVER_URL;
    pairPanel.classList.remove('hidden');
  }

  if (queryServer && explicitQueryChatId) {
    syncFrame(queryServer, explicitQueryChatId);
  }
}

void init();
