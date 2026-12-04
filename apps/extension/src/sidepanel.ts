import type { ExtensionConfigPayload, ExtensionMessage, WatchStatus } from './messages.js';
import { ensureActiveTabWatchPermission } from './tab-permission.js';

/**
 * PA-214 / PA-215 / PA-216 / PA-217 (Page Watch): Side panel UI hosting
 * `<iframe src="<server>/embed/...">`.
 *
 * - Pairs via a short one-time code minted in Settings -> Page Watch (stored as
 *   a `pax_` token in `chrome.storage.local`).
 * - Requests runtime `host_permissions` (`chrome.permissions.request`) for any
 *   non-localhost PocketAgent server URL inside the user gesture so
 *   `SameSite=Strict` cookies work inside the `/embed/` iframe (PA-214 finding).
 * - Starts/stops multi-tab DOM watching, per-tab Region Picker, multi-tab Audio
 *   capture (`chrome.tabCapture`), optional Mic capture, and manual "Answer
 *   Selection" strictly from user gestures.
 * - Lists every live watched tab & audio source inside a visible, non-stealthy
 *   capture indicator, plus a Pinned/Active Questions strip with Pin & Dismiss
 *   controls (dismissed questions are never re-extracted).
 */

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const pairPanel = document.getElementById('pair-panel') as HTMLElement;
const watchPanel = document.getElementById('watch-panel') as HTMLElement;
const serverUrlInput = document.getElementById('server-url') as HTMLInputElement;
const pairCodeInput = document.getElementById('pair-code') as HTMLInputElement;
const pairBtn = document.getElementById('pair-btn') as HTMLButtonElement;
const agentSelect = document.getElementById('agent-select') as HTMLSelectElement;
const presetSelect = document.getElementById('preset-select') as HTMLSelectElement;
const refreshConfigBtn = document.getElementById('refresh-config-btn') as HTMLButtonElement;
const watchBtn = document.getElementById('watch-btn') as HTMLButtonElement;
const addTabBtn = document.getElementById('add-tab-btn') as HTMLButtonElement;
const audioBtn = document.getElementById('audio-btn') as HTMLButtonElement;
const micBtn = document.getElementById('mic-btn') as HTMLButtonElement;
const regionBtn = document.getElementById('region-btn') as HTMLButtonElement;
const clearRegionBtn = document.getElementById('clear-region-btn') as HTMLButtonElement;
const answerSelectionBtn = document.getElementById('answer-selection-btn') as HTMLButtonElement;
const rebaselineBtn = document.getElementById('rebaseline-btn') as HTMLButtonElement;
const openTabBtn = document.getElementById('open-tab-btn') as HTMLButtonElement;
const unpairBtn = document.getElementById('unpair-btn') as HTMLButtonElement;
const captureIndicator = document.getElementById('capture-indicator') as HTMLDivElement;
const captureLabel = document.getElementById('capture-label') as HTMLSpanElement;
const liveSourcesEl = document.getElementById('live-sources') as HTMLDivElement;
const questionsPanel = document.getElementById('questions-panel') as HTMLElement;
const questionsTitle = document.getElementById('questions-title') as HTMLSpanElement;
const questionsDismissed = document.getElementById('questions-dismissed') as HTMLSpanElement;
const questionsListEl = document.getElementById('questions-list') as HTMLDivElement;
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
  voiceEnabled: false,
  watchId: null,
  chatId: null,
  agentId: null,
  preset: null,
  watchingTabId: null,
  watchingUrl: null,
  watchingTitle: null,
  watchedTabs: [],
  audioTabId: null,
  audioTabTitle: null,
  audioTabUrl: null,
  audioTabs: [],
  micEnabled: false,
  regionPickerActive: false,
  deltaCount: 0,
  lastDeltaBytes: 0,
  questionCount: 0,
  trackedQuestions: [],
  dismissedQuestionCount: 0,
  audioUtteranceCount: 0,
  lastAudioSample: null,
  diagnostics: null,
  statusNotice: null,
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

function describeTab(tabId: number | null, title: string | null, url: string | null): string {
  if (tabId === null) return 'none';
  const cleanTitle = (title ?? '').trim();
  if (cleanTitle) return `Tab #${tabId} · ${cleanTitle.slice(0, 32)}`;
  if (url) {
    try {
      return `Tab #${tabId} · ${new URL(url).hostname}`;
    } catch {
      return `Tab #${tabId}`;
    }
  }
  return `Tab #${tabId}`;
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

/**
 * Chrome MV3 offscreen documents cannot display a microphone permission prompt;
 * priming `getUserMedia({ audio: true })` here inside the visible side panel's
 * click gesture grants the extension origin permission, then immediately
 * releases the temporary stream so the offscreen document owns capture.
 */
async function ensureMicPermissionInGesture(): Promise<{ ok: boolean; error?: string }> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return { ok: false, error: 'Microphone capture is unavailable in this browser context.' };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    for (const track of stream.getTracks()) track.stop();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Microphone permission was denied.',
    };
  }
}

async function refreshConfig(): Promise<void> {
  if (!currentStatus.paired) return;
  const prevPreset = presetSelect.value || currentStatus.preset;
  const prevAgent = agentSelect.value || currentStatus.agentId;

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
  if (prevAgent && [...agentSelect.options].some((o) => o.value === prevAgent)) {
    agentSelect.value = prevAgent;
  }

  presetSelect.innerHTML = '';
  for (const preset of res.presets ?? []) {
    const opt = document.createElement('option');
    opt.value = preset.slug;
    opt.textContent = preset.name;
    opt.title = preset.description;
    presetSelect.appendChild(opt);
  }
  if (prevPreset && [...presetSelect.options].some((o) => o.value === prevPreset)) {
    presetSelect.value = prevPreset;
  }
}

function renderCaptureIndicator(next: WatchStatus): void {
  const watchedTabs = next.watchedTabs ?? [];
  const audioTabs = next.audioTabs ?? [];
  const watching = watchedTabs.length > 0;
  const tabAudioOn = audioTabs.length > 0;
  const micOn = next.micEnabled;
  const anyCapture = watching || tabAudioOn || micOn;
  const anyAudio = tabAudioOn || micOn;

  captureIndicator.classList.toggle('hidden', !anyCapture);
  captureIndicator.classList.toggle('capturing-audio', anyAudio);
  if (!anyCapture) return;

  if (anyAudio) {
    captureLabel.textContent = 'LIVE CAPTURE ACTIVE (REC)';
  } else if (watchedTabs.length > 1) {
    captureLabel.textContent = `WATCHING ${watchedTabs.length} TABS (DOM)`;
  } else {
    captureLabel.textContent = 'WATCHING TAB (DOM)';
  }
  liveSourcesEl.innerHTML = '';

  for (const tab of watchedTabs) {
    const pill = document.createElement('span');
    pill.className = 'source-pill';
    pill.setAttribute('data-source-tab-id', String(tab.tabId));

    const labelSpan = document.createElement('span');
    labelSpan.className = 'source-pill-text';
    const base = `DOM: ${describeTab(tab.tabId, tab.title, tab.url)}`;
    const regionBadge = tab.regionLabel ?? (tab.regionActive ? 'region' : null);
    labelSpan.textContent = regionBadge ? `${base} [${regionBadge}]` : base;
    pill.appendChild(labelSpan);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'source-pill-remove';
    removeBtn.title = `Stop watching Tab #${tab.tabId}`;
    removeBtn.setAttribute('aria-label', `Remove Tab #${tab.tabId}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'REMOVE_TAB_FROM_WATCH',
        tabId: tab.tabId,
      } satisfies ExtensionMessage);
    });
    pill.appendChild(removeBtn);
    liveSourcesEl.appendChild(pill);
  }

  for (const audioTab of audioTabs) {
    const pill = document.createElement('span');
    pill.className = 'source-pill';
    pill.setAttribute('data-audio-tab-id', String(audioTab.tabId));

    const labelSpan = document.createElement('span');
    labelSpan.className = 'source-pill-text';
    labelSpan.textContent = `Tab Audio (Other): ${describeTab(audioTab.tabId, audioTab.title, audioTab.url)}`;
    pill.appendChild(labelSpan);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'source-pill-remove';
    removeBtn.title = `Stop audio capture on Tab #${audioTab.tabId}`;
    removeBtn.setAttribute('aria-label', `Stop Tab Audio #${audioTab.tabId}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'STOP_TAB_AUDIO',
        tabId: audioTab.tabId,
      } satisfies ExtensionMessage);
    });
    pill.appendChild(removeBtn);
    liveSourcesEl.appendChild(pill);
  }

  const micPill = document.createElement('span');
  micPill.className = 'source-pill';
  micPill.textContent = micOn ? 'Mic (You): ON' : 'Mic: OFF';
  liveSourcesEl.appendChild(micPill);
}

function renderQuestions(next: WatchStatus): void {
  const items = next.trackedQuestions ?? [];
  const dismissedCount = next.dismissedQuestionCount ?? 0;
  const visible = items.length > 0 || dismissedCount > 0;
  questionsPanel.classList.toggle('hidden', !visible);
  if (!visible) return;

  const pinnedCount = items.filter((q) => q.pinned).length;
  questionsTitle.textContent =
    pinnedCount > 0
      ? `Questions (${items.length} · ${pinnedCount} pinned)`
      : `Questions (${items.length})`;
  questionsDismissed.textContent = dismissedCount > 0 ? `${dismissedCount} dismissed` : '';

  questionsListEl.innerHTML = '';
  for (const q of items) {
    const row = document.createElement('div');
    row.className = q.pinned ? 'question-item pinned' : 'question-item';
    row.setAttribute('data-question-id', q.id);
    row.setAttribute('data-question-pinned', q.pinned ? 'true' : 'false');

    const textWrap = document.createElement('div');
    textWrap.className = 'question-text-wrap';

    const textEl = document.createElement('div');
    textEl.className = 'question-text';
    // Strictly plain text (untrusted page/speech text must never be parsed as HTML).
    textEl.textContent = q.text;
    textWrap.appendChild(textEl);

    const metaParts: string[] = [];
    if (q.pinned) metaParts.push('Pinned');
    if (q.source === 'manual') metaParts.push('Manual');
    if (q.tabLabel) metaParts.push(q.tabLabel);
    if (metaParts.length > 0) {
      const metaEl = document.createElement('div');
      metaEl.className = 'question-meta';
      metaEl.textContent = metaParts.join(' · ');
      textWrap.appendChild(metaEl);
    }

    const actions = document.createElement('div');
    actions.className = 'question-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = q.pinned ? 'tiny primary' : 'tiny';
    pinBtn.textContent = q.pinned ? 'Unpin' : 'Pin';
    pinBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'PIN_QUESTION',
        questionId: q.id,
        pinned: !q.pinned,
      } satisfies ExtensionMessage);
    });
    actions.appendChild(pinBtn);

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'tiny';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'DISMISS_QUESTION',
        questionId: q.id,
      } satisfies ExtensionMessage);
    });
    actions.appendChild(dismissBtn);

    row.appendChild(textWrap);
    row.appendChild(actions);
    questionsListEl.appendChild(row);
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

  const watchedTabs = next.watchedTabs ?? [];
  const audioTabs = next.audioTabs ?? [];
  const watching = watchedTabs.length > 0 || next.watchingTabId !== null;
  const tabAudioOn = audioTabs.length > 0 || next.audioTabId !== null;
  const micOn = next.micEnabled;
  const hasAnyRegion = watchedTabs.some((t) => Boolean(t.regionActive || t.regionLabel));

  watchBtn.textContent = watching ? 'Stop Watch' : 'Watch Tab';
  watchBtn.classList.toggle('active', watching);
  watchBtn.classList.toggle('primary', !watching);

  addTabBtn.disabled = !watching && !tabAudioOn;

  audioBtn.textContent = tabAudioOn ? 'Stop Audio' : 'Tab Audio';
  audioBtn.classList.toggle('recording', tabAudioOn);

  micBtn.textContent = micOn ? 'Mic: On' : 'Mic: Off';
  micBtn.classList.toggle('recording', micOn);
  micBtn.disabled = !watching && !tabAudioOn && !micOn;

  regionBtn.disabled = !watching;
  regionBtn.textContent = next.regionPickerActive ? 'Picking…' : 'Pick Region';
  regionBtn.classList.toggle('primary', next.regionPickerActive);
  clearRegionBtn.classList.toggle('hidden', !hasAnyRegion);

  answerSelectionBtn.disabled = !next.paired;
  rebaselineBtn.disabled = !watching;
  agentSelect.disabled = watching || tabAudioOn;
  presetSelect.disabled = watching || tabAudioOn;
  refreshConfigBtn.disabled = watching || tabAudioOn;

  const activeChatId = next.chatId || explicitQueryChatId || null;
  openTabBtn.disabled = !next.serverUrl;

  renderCaptureIndicator(next);
  renderQuestions(next);

  const parts: string[] = [];
  if (tabAudioOn) {
    parts.push(
      audioTabs.length > 1
        ? `Audio ${audioTabs.length} tabs${micOn ? ' + Mic' : ''}`
        : `Audio tab #${next.audioTabId}${micOn ? ' + Mic' : ''}`,
    );
  } else if (watching) {
    parts.push(
      watchedTabs.length > 1
        ? `Watching ${watchedTabs.length} tabs${micOn ? ' + Mic' : ''}`
        : `Watching tab #${next.watchingTabId}${micOn ? ' + Mic' : ''}`,
    );
  } else if (next.paired) {
    parts.push(`Paired (${next.tokenPrefix ?? 'pax_'}…)`);
  } else {
    parts.push('Not paired');
  }
  statusText.textContent = parts.join(' · ');

  const metrics: string[] = [];
  if (next.deltaCount > 0) metrics.push(`Δ${next.deltaCount} (${next.lastDeltaBytes}B)`);
  if (next.audioUtteranceCount > 0) {
    const sample = next.lastAudioSample;
    const msPart = sample ? ` ${sample.endOfSpeechToTranscriptMs}ms` : '';
    metrics.push(`STT:${next.audioUtteranceCount}${msPart}`);
  }
  if (next.questionCount > 0) metrics.push(`Q:${next.questionCount}`);
  telemetryText.textContent = metrics.join(' · ');

  showError(next.lastError);

  if (next.statusNotice) {
    showWarning(next.statusNotice);
  } else if (next.diagnostics?.canvasDetected) {
    showWarning('Canvas-rendered page detected — use Tab Audio for spoken content.');
  } else if (next.diagnostics?.virtualizedDetected) {
    showWarning('Virtualized editor detected — only visible lines are watched.');
  } else if ((tabAudioOn || micOn) && !next.voiceEnabled) {
    showWarning('live-stt is not configured in PocketAgent Settings — speech uploads will fail until set.');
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
        'Host permission was not granted — the embedded side panel may not keep its login cookie. Use "Open tab" as a fallback.',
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

refreshConfigBtn.addEventListener('click', async () => {
  refreshConfigBtn.disabled = true;
  try {
    await refreshConfig();
  } finally {
    refreshConfigBtn.disabled = currentStatus.watchingTabId !== null || currentStatus.audioTabId !== null;
  }
});

watchBtn.addEventListener('click', async () => {
  showError(null);
  watchBtn.disabled = true;
  try {
    if (currentStatus.watchingTabId !== null || currentStatus.watchedTabs.length > 0) {
      await chrome.runtime.sendMessage({ type: 'STOP_WATCH' } satisfies ExtensionMessage);
    } else {
      const perm = await ensureActiveTabWatchPermission(chrome);
      if (!perm.ok) {
        showError(perm.error);
        return;
      }
      const res = await chrome.runtime.sendMessage<{
        ok?: boolean;
        watchId?: string;
        chatId?: string;
        error?: string;
      }>({
        type: 'START_WATCH',
        ...(perm.tabId !== undefined ? { tabId: perm.tabId } : {}),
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

addTabBtn.addEventListener('click', async () => {
  showError(null);
  addTabBtn.disabled = true;
  try {
    const perm = await ensureActiveTabWatchPermission(chrome);
    if (!perm.ok) {
      showError(perm.error);
      return;
    }
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'ADD_TAB_TO_WATCH',
      ...(perm.tabId !== undefined ? { tabId: perm.tabId } : {}),
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    addTabBtn.disabled = currentStatus.watchedTabs.length === 0 && currentStatus.audioTabs.length === 0;
  }
});

audioBtn.addEventListener('click', async () => {
  showError(null);
  audioBtn.disabled = true;
  try {
    if (currentStatus.audioTabId !== null || currentStatus.audioTabs.length > 0) {
      await chrome.runtime.sendMessage({ type: 'STOP_TAB_AUDIO' } satisfies ExtensionMessage);
    } else {
      const perm = await ensureActiveTabWatchPermission(chrome);
      if (!perm.ok) {
        showError(perm.error);
        return;
      }
      const res = await chrome.runtime.sendMessage<{
        ok?: boolean;
        watchId?: string;
        chatId?: string;
        error?: string;
      }>({
        type: 'START_TAB_AUDIO',
        ...(perm.tabId !== undefined ? { tabId: perm.tabId } : {}),
        includeMic: currentStatus.micEnabled,
        ...(agentSelect.value ? { agentId: agentSelect.value } : {}),
        ...(presetSelect.value ? { preset: presetSelect.value } : {}),
      } satisfies ExtensionMessage);
      if (!res?.ok) {
        showError(res?.error ?? 'Could not start tab audio capture.');
      } else if (res.chatId) {
        syncFrame(currentStatus.serverUrl, res.chatId);
      }
    }
  } finally {
    audioBtn.disabled = false;
  }
});

micBtn.addEventListener('click', async () => {
  showError(null);
  const nextEnabled = !currentStatus.micEnabled;
  micBtn.disabled = true;
  try {
    if (nextEnabled) {
      const perm = await ensureMicPermissionInGesture();
      if (!perm.ok) {
        showError(perm.error ?? 'Microphone permission denied.');
        return;
      }
    }
    const res = await chrome.runtime.sendMessage<{
      ok?: boolean;
      micEnabled?: boolean;
      error?: string;
    }>({
      type: 'SET_MIC_ENABLED',
      enabled: nextEnabled,
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    micBtn.disabled =
      currentStatus.watchingTabId === null &&
      currentStatus.audioTabId === null &&
      !currentStatus.micEnabled;
  }
});

regionBtn.addEventListener('click', async () => {
  showError(null);
  regionBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'START_REGION_PICKER',
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    regionBtn.disabled = currentStatus.watchedTabs.length === 0;
  }
});

clearRegionBtn.addEventListener('click', async () => {
  showError(null);
  clearRegionBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'CLEAR_REGION',
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    clearRegionBtn.disabled = false;
  }
});

answerSelectionBtn.addEventListener('click', async () => {
  showError(null);
  answerSelectionBtn.disabled = true;
  try {
    const perm = await ensureActiveTabWatchPermission(chrome);
    if (!perm.ok) {
      showError(perm.error);
      return;
    }
    const res = await chrome.runtime.sendMessage<{
      ok?: boolean;
      chatId?: string;
      error?: string;
    }>({
      type: 'ANSWER_SELECTION',
      ...(perm.tabId !== undefined ? { tabId: perm.tabId } : {}),
      ...(agentSelect.value ? { agentId: agentSelect.value } : {}),
      ...(presetSelect.value ? { preset: presetSelect.value } : {}),
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    } else if (res?.chatId) {
      syncFrame(currentStatus.serverUrl, res.chatId);
    }
  } finally {
    answerSelectionBtn.disabled = !currentStatus.paired;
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
    rebaselineBtn.disabled = currentStatus.watchingTabId === null && currentStatus.watchedTabs.length === 0;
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
      if (initialStatus.watchId) {
        await chrome.runtime.sendMessage({ type: 'REFRESH_QUESTIONS' } satisfies ExtensionMessage).catch(() => {});
      }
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
