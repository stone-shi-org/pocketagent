import type { ExtensionConfigPayload, ExtensionMessage, WatchStatus } from './messages.js';
import { ensureActiveTabWatchPermission, ensureSidePanelMicPermission } from './tab-permission.js';

/**
 * PocketAgent Browser Context: MV3 Toolbar Popup.
 *
 * Replaces the old Chrome Side Panel with a lightweight, IQB-inspired popup:
 * - 1-click Auto-pair from an active signed-in PocketAgent tab (cookie-only
 *   `POST /api/auth/page-watch/pair-code` -> pinned-Origin `pair/exchange`),
 *   plus manual pairing code fallback.
 * - Live CoderPad.io sync status, `Sync now`, `Scan all files`, and `Clear`.
 * - User-gesture Tab Audio & optional Mic capture with live question detection
 *   and 1-click "Answer in PA" (focuses open PA tab, auto-extends AI Chat pill,
 *   and answers using current open note + CoderPad context).
 */

const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const statusPill = document.getElementById('status-pill') as HTMLSpanElement;
const pairPanel = document.getElementById('pair-panel') as HTMLElement;
const connectedPanel = document.getElementById('connected-panel') as HTMLElement;
const autopairBtn = document.getElementById('autopair-btn') as HTMLButtonElement;
const serverUrlInput = document.getElementById('server-url') as HTMLInputElement;
const pairCodeInput = document.getElementById('pair-code') as HTMLInputElement;
const pairBtn = document.getElementById('pair-btn') as HTMLButtonElement;

const clipVaultSelect = document.getElementById('clip-vault-select') as HTMLSelectElement;
const clipStatusMsg = document.getElementById('clip-status-msg') as HTMLDivElement;
const btnClipPage = document.getElementById('btn-clip-page') as HTMLButtonElement;
const btnClipIngest = document.getElementById('btn-clip-ingest') as HTMLButtonElement;

const coderpadToggle = document.getElementById('coderpad-toggle') as HTMLInputElement;
const cpFileEl = document.getElementById('cp-file') as HTMLElement;
const cpCountEl = document.getElementById('cp-count') as HTMLElement;
const cpSyncEl = document.getElementById('cp-sync') as HTMLElement;
const cpScanMsg = document.getElementById('cp-scan-msg') as HTMLDivElement;
const btnSync = document.getElementById('btn-sync') as HTMLButtonElement;
const btnScan = document.getElementById('btn-scan') as HTMLButtonElement;
const btnClearCp = document.getElementById('btn-clear-cp') as HTMLButtonElement;

const openTabsToggle = document.getElementById('open-tabs-toggle') as HTMLInputElement;
const tabsCountEl = document.getElementById('tabs-count') as HTMLElement;
const tabsBridgeEl = document.getElementById('tabs-bridge') as HTMLSpanElement;
const btnAllowAllSites = document.getElementById('btn-allow-all-sites') as HTMLButtonElement;
const btnAllowThisSite = document.getElementById('btn-allow-this-site') as HTMLButtonElement;
const btnRevokeAllSites = document.getElementById('btn-revoke-all-sites') as HTMLButtonElement;
const btnRefreshTabs = document.getElementById('btn-refresh-tabs') as HTMLButtonElement;

const audioTelemetry = document.getElementById('audio-telemetry') as HTMLSpanElement;
const audioBtn = document.getElementById('audio-btn') as HTMLButtonElement;
const micBtn = document.getElementById('mic-btn') as HTMLButtonElement;
const detectQuestionsToggle = document.getElementById('detect-questions-toggle') as HTMLInputElement;
const detectMicToggle = document.getElementById('detect-mic-toggle') as HTMLInputElement;
const audioSourcesEl = document.getElementById('audio-sources') as HTMLDivElement;
const questionsWrap = document.getElementById('questions-wrap') as HTMLDivElement;
const questionsTitle = document.getElementById('questions-title') as HTMLSpanElement;
const questionsDismissed = document.getElementById('questions-dismissed') as HTMLSpanElement;
const questionsListEl = document.getElementById('questions-list') as HTMLDivElement;

const paTabLabel = document.getElementById('pa-tab-label') as HTMLSpanElement;
const focusPaBtn = document.getElementById('focus-pa-btn') as HTMLButtonElement;
const unpairBtn = document.getElementById('unpair-btn') as HTMLButtonElement;

const errorBox = document.getElementById('error-box') as HTMLDivElement;
const warnBox = document.getElementById('warn-box') as HTMLDivElement;
const serverLabel = document.getElementById('server-label') as HTMLSpanElement;
const extIdEl = document.getElementById('ext-id') as HTMLSpanElement;

let currentStatus: WatchStatus | null = null;

function cleanBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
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

function formatAge(ms: number | null): string {
  if (!ms) return 'Waiting for coderpad.io…';
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 5) return 'Just now';
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}

function describeTab(tabId: number, title: string | null, url: string | null): string {
  const cleanTitle = (title ?? '').trim();
  if (cleanTitle) return `Tab #${tabId} · ${cleanTitle.slice(0, 30)}`;
  if (url) {
    try {
      return `Tab #${tabId} · ${new URL(url).hostname}`;
    } catch {
      return `Tab #${tabId}`;
    }
  }
  return `Tab #${tabId}`;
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

function renderStatus(next: WatchStatus): void {
  const wasPaired = currentStatus?.paired ?? false;
  currentStatus = next;

  pairPanel.classList.toggle('hidden', next.paired);
  connectedPanel.classList.toggle('hidden', !next.paired);

  if (next.serverUrl && document.activeElement !== serverUrlInput) {
    serverUrlInput.value = next.serverUrl;
  }
  serverLabel.textContent = next.paired
    ? `${next.serverUrl} (${next.tokenPrefix ?? 'pax_'}…)`
    : 'Not paired';

  const audioTabs = next.audioTabs ?? [];
  const audioOn = audioTabs.length > 0;
  const micOn = next.micEnabled;
  const anyAudio = audioOn || micOn;

  if (!next.paired) {
    statusPill.textContent = 'Disconnected';
    statusPill.className = 'pill';
  } else if (anyAudio) {
    statusPill.textContent = 'REC';
    statusPill.className = 'pill rec';
  } else if (next.coderpad.lastError) {
    statusPill.textContent = 'Sync error';
    statusPill.className = 'pill err';
  } else {
    statusPill.textContent = 'Connected';
    statusPill.className = 'pill ok';
  }

  // Web Clipper card
  const clipVaults = next.clipVaults ?? [];
  const effectiveVault =
    clipVaults.find((v) => v.id === next.defaultClipVaultId) ??
    clipVaults.find((v) => v.knowledgeEnabled) ??
    clipVaults[0] ??
    null;
  clipVaultSelect.innerHTML = '';
  if (clipVaults.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No Notes vaults registered';
    clipVaultSelect.appendChild(opt);
    clipVaultSelect.disabled = true;
    btnClipPage.disabled = true;
    btnClipIngest.disabled = true;
  } else {
    clipVaultSelect.disabled = false;
    btnClipPage.disabled = false;
    btnClipIngest.disabled = false;
    for (const v of clipVaults) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.knowledgeEnabled ? `★ ${v.name}` : v.name;
      if (effectiveVault && v.id === effectiveVault.id) {
        opt.selected = true;
      }
      clipVaultSelect.appendChild(opt);
    }
  }
  if (next.lastClip) {
    const verb = next.lastClip.deduplicated ? 'Already clipped' : 'Clipped';
    clipStatusMsg.textContent = `${verb}: ${next.lastClip.title} → ${next.lastClip.vaultName}`;
    clipStatusMsg.className = 'msg';
  } else {
    clipStatusMsg.className = 'msg hidden';
  }

  // CoderPad card
  coderpadToggle.checked = next.coderpadSyncEnabled;
  cpFileEl.textContent = next.coderpad.activeFile || '—';
  const projSuffix =
    next.coderpad.projectFilesCount > next.coderpad.syncedFilesCount
      ? ` (${next.coderpad.projectFilesCount} in tree)`
      : '';
  cpCountEl.textContent = `${next.coderpad.syncedFilesCount}${projSuffix}`;
  cpSyncEl.textContent = !next.coderpadSyncEnabled
    ? 'Paused'
    : !next.coderpad.lastSyncAt && next.coderpad.lastError
      ? 'Sync failed'
      : formatAge(next.coderpad.lastSyncAt);

  // Open Tabs card
  openTabsToggle.checked = next.openTabsSyncEnabled;
  tabsCountEl.textContent = next.openTabsSyncEnabled
    ? `${next.openTabsCount} open · ${next.readableTabsCount} readable`
    : 'Paused';
  tabsBridgeEl.textContent = !next.openTabsSyncEnabled
    ? 'Paused'
    : next.commandBridgeOnline
      ? next.allSitesGranted
        ? 'Online · all sites'
        : 'Online · granted sites'
      : 'Connecting…';
  tabsBridgeEl.style.color =
    next.openTabsSyncEnabled && next.commandBridgeOnline ? '#6ee7b7' : '#94a3b8';
  btnAllowAllSites.classList.toggle('hidden', next.allSitesGranted);
  btnAllowThisSite.classList.toggle('hidden', next.allSitesGranted);
  btnRevokeAllSites.classList.toggle('hidden', !next.allSitesGranted);

  // Audio card
  audioBtn.textContent = audioOn ? 'Stop Tab Audio' : 'Capture Tab Audio';
  audioBtn.classList.toggle('recording', audioOn);
  micBtn.textContent = micOn ? 'Mic: On' : 'Mic: Off';
  micBtn.classList.toggle('recording', micOn);
  detectQuestionsToggle.checked = next.detectQuestions;
  detectMicToggle.checked = next.detectMicQuestions;
  detectMicToggle.disabled = !next.detectQuestions;

  const telemetryParts: string[] = [];
  if (next.audioUtteranceCount > 0) {
    const msPart = next.lastAudioSample ? ` ${next.lastAudioSample.endOfSpeechToTranscriptMs}ms` : '';
    telemetryParts.push(`STT:${next.audioUtteranceCount}${msPart}`);
  }
  audioTelemetry.textContent = telemetryParts.join(' · ');

  audioSourcesEl.innerHTML = '';
  audioSourcesEl.classList.toggle('hidden', !anyAudio);
  for (const t of audioTabs) {
    const pill = document.createElement('span');
    pill.className = 'source-pill';
    const label = document.createElement('span');
    label.className = 'source-pill-text';
    label.textContent = `Tab Audio: ${describeTab(t.tabId, t.title, t.url)}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'source-pill-remove';
    btn.textContent = '×';
    btn.title = 'Stop capturing this tab';
    btn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'STOP_TAB_AUDIO',
        tabId: t.tabId,
      } satisfies ExtensionMessage);
    });
    pill.appendChild(label);
    pill.appendChild(btn);
    audioSourcesEl.appendChild(pill);
  }
  if (micOn) {
    const pill = document.createElement('span');
    pill.className = 'source-pill';
    pill.textContent = 'Mic (User): ON';
    audioSourcesEl.appendChild(pill);
  }

  // Detected questions list
  const questions = next.detectedQuestions ?? [];
  questionsWrap.classList.toggle('hidden', questions.length === 0);
  questionsTitle.textContent = `Detected Questions (${questions.length})`;
  questionsDismissed.textContent =
    next.dismissedQuestionCount > 0 ? `${next.dismissedQuestionCount} dismissed` : '';
  questionsListEl.innerHTML = '';
  for (const q of questions) {
    const item = document.createElement('div');
    item.className = 'question-item';
    const textEl = document.createElement('div');
    textEl.className = 'question-text';
    textEl.textContent = q.text;
    const footer = document.createElement('div');
    footer.className = 'question-footer';
    const meta = document.createElement('span');
    meta.textContent = q.source === 'mic' ? 'Mic' : 'Tab Audio';
    const actions = document.createElement('div');
    actions.className = 'row';
    const answerBtn = document.createElement('button');
    answerBtn.type = 'button';
    answerBtn.className = 'tiny primary';
    answerBtn.textContent = 'Answer in PA';
    answerBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'ANSWER_QUESTION_IN_PA',
        questionId: q.id,
      } satisfies ExtensionMessage);
    });
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'tiny';
    dismissBtn.textContent = '×';
    dismissBtn.title = 'Dismiss question';
    dismissBtn.addEventListener('click', () => {
      void chrome.runtime.sendMessage({
        type: 'DISMISS_QUESTION',
        questionId: q.id,
      } satisfies ExtensionMessage);
    });
    actions.appendChild(answerBtn);
    actions.appendChild(dismissBtn);
    footer.appendChild(meta);
    footer.appendChild(actions);
    item.appendChild(textEl);
    item.appendChild(footer);
    questionsListEl.appendChild(item);
  }

  // PA tab strip
  if (next.paTab) {
    const kindLabel =
      next.paTab.pageKind === 'notes'
        ? 'Notes'
        : next.paTab.pageKind === 'planner'
          ? 'Pocket Agent'
          : next.paTab.pageKind === 'session'
            ? 'Session'
            : 'Open';
    paTabLabel.textContent = `PA tab detected · ${kindLabel}`;
    focusPaBtn.textContent = 'Focus PA';
  } else {
    paTabLabel.textContent = 'No PocketAgent tab open';
    focusPaBtn.textContent = 'Open PA';
  }

  showError(next.lastError || next.coderpad.lastError);
  if (anyAudio && !next.voiceEnabled) {
    showWarning('STT (live-stt) is not configured in PocketAgent Settings — audio uploads will fail.');
  } else {
    showWarning(null);
  }

  if (next.paired && !wasPaired) {
    void chrome.runtime
      .sendMessage<ExtensionConfigPayload>({ type: 'FETCH_CONFIG' } satisfies ExtensionMessage)
      .catch(() => {});
  }
}

autopairBtn.addEventListener('click', async () => {
  showError(null);
  showWarning(null);
  autopairBtn.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) {
      showError('Open your signed-in PocketAgent tab first, then click Auto-pair.');
      return;
    }
    const results = await chrome.scripting.executeScript<{
      kind: 'ok' | 'unauthorized' | 'hub_forbidden' | 'not_pa';
      origin?: string;
      code?: string;
    }>({
      target: { tabId: tab.id },
      func: async () => {
        try {
          const res = await fetch('/api/auth/page-watch/pair-code', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ label: 'Chrome Extension' }),
          });
          if (res.status === 401) return { kind: 'unauthorized' };
          if (res.status === 403) return { kind: 'hub_forbidden' };
          if (!res.ok) return { kind: 'not_pa' };
          const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
          if (body && typeof body.code === 'string') {
            return { kind: 'ok', origin: window.location.origin, code: body.code };
          }
          return { kind: 'not_pa' };
        } catch {
          return { kind: 'not_pa' };
        }
      },
    });
    const outcome = results?.[0]?.result;
    if (!outcome || outcome.kind === 'not_pa') {
      showError(
        'Active tab is not a PocketAgent backend. Switch to your PocketAgent tab or paste a pairing code from Settings → Browser Context.',
      );
      return;
    }
    if (outcome.kind === 'unauthorized') {
      showError('Sign in to PocketAgent in this tab first, then click Auto-pair.');
      return;
    }
    if (outcome.kind === 'hub_forbidden') {
      showError(
        'Open the backend host directly (not through a Hub) to Auto-pair, or paste a pairing code from that host’s Settings → Browser Context.',
      );
      return;
    }
    if (outcome.kind === 'ok' && outcome.origin && outcome.code) {
      const granted = await ensureHostPermission(outcome.origin);
      if (!granted) {
        showError(`Host permission denied for ${outcome.origin}.`);
        return;
      }
      const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
        type: 'PAIR_EXTENSION',
        serverUrl: outcome.origin,
        code: outcome.code,
        label: 'Chrome Extension',
      } satisfies ExtensionMessage);
      if (!res?.ok) {
        showError(res?.error ?? 'Pairing exchange failed. Check POCKETAGENT_EXTENSION_ID on the server.');
      }
    }
  } catch (err) {
    showError(
      `Auto-pair requires being on a PocketAgent tab (${err instanceof Error ? err.message : String(err)}).`,
    );
  } finally {
    autopairBtn.disabled = false;
  }
});

pairBtn.addEventListener('click', async () => {
  const serverUrl = cleanBaseUrl(serverUrlInput.value);
  const code = pairCodeInput.value.trim();
  if (!code) {
    showError('Enter the pairing code from PocketAgent Settings → Browser Context.');
    return;
  }
  pairBtn.disabled = true;
  showError(null);
  try {
    const granted = await ensureHostPermission(serverUrl);
    if (!granted) {
      showError(`Host permission denied for ${serverUrl}.`);
      return;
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
    }
  } finally {
    pairBtn.disabled = false;
  }
});

clipVaultSelect.addEventListener('change', () => {
  const val = clipVaultSelect.value || null;
  void chrome.runtime.sendMessage({
    type: 'SET_DEFAULT_CLIP_VAULT',
    vaultId: val,
  } satisfies ExtensionMessage);
});

async function triggerPopupClip(openAndIngest: boolean): Promise<void> {
  showError(null);
  btnClipPage.disabled = true;
  btnClipIngest.disabled = true;
  clipStatusMsg.textContent = openAndIngest ? 'Clipping & opening PocketAgent…' : 'Clipping active page…';
  clipStatusMsg.className = 'msg';
  try {
    const res = await chrome.runtime.sendMessage<{
      ok?: boolean;
      clip?: { title: string; vaultName: string; deduplicated: boolean };
      error?: string;
    }>({
      type: 'CLIP_CURRENT_PAGE',
      mode: 'page',
      vaultId: clipVaultSelect.value || null,
      openAndIngest,
    } satisfies ExtensionMessage);
    if (!res?.ok) {
      clipStatusMsg.textContent = res?.error ?? 'Could not clip this page.';
      clipStatusMsg.className = 'err';
    } else if (res.clip) {
      const verb = res.clip.deduplicated ? 'Already clipped' : 'Clipped';
      clipStatusMsg.textContent = `${verb}: ${res.clip.title} → ${res.clip.vaultName}`;
      clipStatusMsg.className = 'msg';
    }
  } catch (err) {
    clipStatusMsg.textContent = err instanceof Error ? err.message : 'Could not clip this page.';
    clipStatusMsg.className = 'err';
  } finally {
    const hasVaults = (currentStatus?.clipVaults?.length ?? 0) > 0;
    btnClipPage.disabled = !hasVaults;
    btnClipIngest.disabled = !hasVaults;
    setTimeout(() => void refreshStatus(), 250);
  }
}

btnClipPage.addEventListener('click', () => {
  void triggerPopupClip(false);
});

btnClipIngest.addEventListener('click', () => {
  void triggerPopupClip(true);
});

coderpadToggle.addEventListener('change', () => {
  void chrome.runtime.sendMessage({
    type: 'SET_CODERPAD_SYNC_ENABLED',
    enabled: coderpadToggle.checked,
  } satisfies ExtensionMessage);
});

btnSync.addEventListener('click', async () => {
  btnSync.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'CODERPAD_FORCE_SYNC_ALL' } satisfies ExtensionMessage);
    setTimeout(() => {
      void refreshStatus();
    }, 500);
  } finally {
    btnSync.disabled = false;
  }
});

btnScan.addEventListener('click', async () => {
  btnScan.disabled = true;
  btnScan.textContent = 'Scanning…';
  cpScanMsg.textContent = 'Opening unopened source/test files in CoderPad Explorer…';
  cpScanMsg.className = 'msg';
  try {
    const resp = await chrome.runtime.sendMessage<{
      ok?: boolean;
      scannedCount?: number;
      totalFiles?: number;
      error?: string;
    }>({ type: 'CODERPAD_SCAN_PROJECT_FILES_ALL' } satisfies ExtensionMessage);
    if (resp?.ok) {
      cpScanMsg.textContent = `Synced ${resp.totalFiles ?? 0} file(s) (${resp.scannedCount ?? 0} newly loaded).`;
      cpScanMsg.className = 'msg';
    } else {
      cpScanMsg.textContent = resp?.error ?? 'Scan failed.';
      cpScanMsg.className = 'err';
    }
  } catch (err) {
    cpScanMsg.textContent = err instanceof Error ? err.message : String(err);
    cpScanMsg.className = 'err';
  } finally {
    btnScan.disabled = false;
    btnScan.textContent = 'Scan all files';
    setTimeout(() => void refreshStatus(), 400);
  }
});

btnClearCp.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CODERPAD_CLEAR' } satisfies ExtensionMessage);
  cpScanMsg.className = 'msg hidden';
});

openTabsToggle.addEventListener('change', () => {
  void chrome.runtime.sendMessage({
    type: 'SET_OPEN_TABS_SYNC_ENABLED',
    enabled: openTabsToggle.checked,
  } satisfies ExtensionMessage);
});

btnAllowAllSites.addEventListener('click', async () => {
  showError(null);
  btnAllowAllSites.disabled = true;
  try {
    const granted = await chrome.permissions?.request?.({
      origins: ['https://*/*', 'http://*/*'],
    });
    if (!granted) {
      showWarning('All-websites permission was not granted. You can still use "Allow this site" per tab.');
    }
    await chrome.runtime.sendMessage({ type: 'PERMISSIONS_CHANGED' } satisfies ExtensionMessage);
  } catch (err) {
    showError(err instanceof Error ? err.message : 'Could not request website permission.');
  } finally {
    btnAllowAllSites.disabled = false;
  }
});

btnAllowThisSite.addEventListener('click', async () => {
  showError(null);
  btnAllowThisSite.disabled = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      showError('No active website tab found.');
      return;
    }
    let originPattern: string;
    try {
      const parsed = new URL(tab.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        showError('Only http:// and https:// websites can be read.');
        return;
      }
      originPattern = `${parsed.origin}/*`;
    } catch {
      showError('Active tab URL cannot be granted read access.');
      return;
    }
    const granted = await chrome.permissions?.request?.({ origins: [originPattern] });
    if (!granted) {
      showWarning(`Permission was not granted for ${originPattern}.`);
    }
    await chrome.runtime.sendMessage({ type: 'PERMISSIONS_CHANGED' } satisfies ExtensionMessage);
  } catch (err) {
    showError(err instanceof Error ? err.message : 'Could not request site permission.');
  } finally {
    btnAllowThisSite.disabled = false;
  }
});

btnRevokeAllSites.addEventListener('click', async () => {
  showError(null);
  btnRevokeAllSites.disabled = true;
  try {
    await chrome.permissions?.remove?.({ origins: ['https://*/*', 'http://*/*'] });
    await chrome.runtime.sendMessage({ type: 'PERMISSIONS_CHANGED' } satisfies ExtensionMessage);
  } catch (err) {
    showError(err instanceof Error ? err.message : 'Could not revoke all-sites permission.');
  } finally {
    btnRevokeAllSites.disabled = false;
  }
});

btnRefreshTabs.addEventListener('click', async () => {
  btnRefreshTabs.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: 'REFRESH_OPEN_TABS' } satisfies ExtensionMessage);
  } finally {
    btnRefreshTabs.disabled = false;
  }
});

audioBtn.addEventListener('click', async () => {
  showError(null);
  audioBtn.disabled = true;
  try {
    if (currentStatus && currentStatus.audioTabs.length > 0) {
      await chrome.runtime.sendMessage({ type: 'STOP_TAB_AUDIO' } satisfies ExtensionMessage);
    } else {
      const perm = await ensureActiveTabWatchPermission(chrome);
      if (!perm.ok) {
        showError(perm.error);
        return;
      }
      const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
        type: 'START_TAB_AUDIO',
        ...(perm.tabId !== undefined ? { tabId: perm.tabId } : {}),
        includeMic: currentStatus?.micEnabled ?? false,
      } satisfies ExtensionMessage);
      if (!res?.ok) {
        showError(res?.error ?? 'Could not start tab audio capture.');
      }
    }
  } finally {
    audioBtn.disabled = false;
  }
});

micBtn.addEventListener('click', async () => {
  showError(null);
  const nextEnabled = !(currentStatus?.micEnabled ?? false);
  micBtn.disabled = true;
  try {
    if (nextEnabled) {
      const perm = await ensureSidePanelMicPermission(chrome, navigator);
      if (!perm.ok) {
        if (perm.openedTab) {
          showWarning(perm.notice);
        } else {
          showError(perm.error ?? 'Microphone permission denied.');
        }
        return;
      }
    }
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'SET_MIC_ENABLED',
      enabled: nextEnabled,
    } satisfies ExtensionMessage);
    if (!res?.ok && res?.error) {
      showError(res.error);
    }
  } finally {
    micBtn.disabled = false;
  }
});

detectQuestionsToggle.addEventListener('change', () => {
  void chrome.runtime.sendMessage({
    type: 'SET_DETECT_QUESTIONS',
    enabled: detectQuestionsToggle.checked,
    includeMic: detectMicToggle.checked,
  } satisfies ExtensionMessage);
});

detectMicToggle.addEventListener('change', () => {
  void chrome.runtime.sendMessage({
    type: 'SET_DETECT_QUESTIONS',
    enabled: detectQuestionsToggle.checked,
    includeMic: detectMicToggle.checked,
  } satisfies ExtensionMessage);
});

focusPaBtn.addEventListener('click', () => {
  void chrome.runtime.sendMessage({ type: 'FOCUS_PA_TAB' } satisfies ExtensionMessage);
});

unpairBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'UNPAIR_EXTENSION' } satisfies ExtensionMessage);
});

chrome.runtime.onMessage.addListener((raw) => {
  const msg = raw as ExtensionMessage | undefined;
  if (msg?.type === 'STATUS_UPDATED') {
    renderStatus(msg.status);
  } else if (msg?.type === 'AUDIO_ERROR') {
    showError(msg.message);
  }
});

async function refreshStatus(): Promise<void> {
  const status = await chrome.runtime
    .sendMessage<WatchStatus>({ type: 'GET_STATUS' } satisfies ExtensionMessage)
    .catch(() => null);
  if (status) {
    renderStatus(status);
  } else {
    serverUrlInput.value = DEFAULT_SERVER_URL;
    pairPanel.classList.remove('hidden');
  }
}

async function init(): Promise<void> {
  extIdEl.textContent = `ext:${chrome.runtime?.id ?? 'unknown'}`;
  await refreshStatus();
  if (currentStatus?.paired) {
    await chrome.runtime.sendMessage({ type: 'FETCH_CONFIG' } satisfies ExtensionMessage).catch(() => {});
  }
}

void init();
setInterval(() => {
  if (currentStatus?.paired) {
    cpSyncEl.textContent = currentStatus.coderpadSyncEnabled
      ? formatAge(currentStatus.coderpad.lastSyncAt)
      : 'Paused';
  }
}, 3000);
