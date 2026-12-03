import {
  CreatePageWatchResponse,
  ExchangePageWatchPairingCodeResponse,
  ManualPageWatchQuestionResponse,
  PageWatchAudioUploadResponse,
  PageWatchConfigResponse,
  PageWatchQuestionActionResponse,
  PageWatchQuestionListResponse,
  PostPageWatchDeltaResponse,
  type PageDelta,
  type PageWatchTrackedQuestion,
} from '@pocketagent/protocol';
import type {
  AudioTabSummary,
  ExtensionConfigPayload,
  ExtensionMessage,
  OffscreenAudioUtterancePayload,
  WatchedTabSummary,
  WatchStatus,
} from './messages.js';

/**
 * PA-215 / PA-216 / PA-217 (Page Watch): Pure dependency-injected lifecycle
 * controller for the MV3 service worker.
 *
 * Isolates multi-tab DOM watch + multi-tab audio + mic + region picker +
 * manual "Answer this" + pin/dismiss + pairing + teardown logic behind a narrow
 * `ExtensionRuntimeHost` interface so every invariant has deterministic unit
 * test coverage.
 *
 * Security & privacy invariants:
 * - Never logs page text, audio bytes, or transcript text.
 * - Captures ONLY on explicit user-gesture actions (each additional tab is also
 *   added explicitly by user gesture).
 * - Stopping the watch, closing the last watched/captured tab, or a `401` token
 *   revocation immediately stops ALL DOM watches AND offscreen audio capture
 *   (tab audio + mic), closes the offscreen document, and clears all badges.
 */

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';

const STORAGE_KEYS = [
  'serverUrl',
  'paxToken',
  'tokenPrefix',
  'tokenLabel',
  'selectedAgentId',
  'selectedPreset',
] as const;

export interface TabSummary {
  id?: number;
  url?: string;
  title?: string;
}

export interface ExtensionRuntimeHost {
  fetch: typeof fetch;
  now?: () => number;
  storageGet(keys: readonly string[]): Promise<Record<string, unknown>>;
  storageSet(items: Record<string, unknown>): Promise<void>;
  storageRemove(keys: readonly string[]): Promise<void>;
  broadcastStatus(status: WatchStatus): void;
  queryActiveTab(explicitTabId?: number): Promise<TabSummary | null>;
  injectContentScript(tabId: number): Promise<void>;
  sendTabMessage(tabId: number, message: ExtensionMessage): Promise<void>;
  setBadge(tabId: number, text: string, color?: string): Promise<void>;
  getTabCaptureStreamId(tabId: number): Promise<string>;
  ensureOffscreenDocument(): Promise<void>;
  closeOffscreenDocument(): Promise<void>;
  sendOffscreenMessage<T = unknown>(message: ExtensionMessage): Promise<T>;
  /** PA-217: Optional helper to read `window.getSelection()` from the active tab on explicit user gesture. */
  readTabSelection?(tabId: number): Promise<string | null>;
}

function sortTrackedQuestions(items: readonly PageWatchTrackedQuestion[]): PageWatchTrackedQuestion[] {
  return [...items]
    .filter((q) => !q.dismissed)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
}

export class PageWatchController {
  private paxToken: string | null = null;
  private hydrated = false;
  private audioSeq = 0;

  private readonly status: WatchStatus = {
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
    lastError: null,
  };

  constructor(private readonly host: ExtensionRuntimeHost) {}

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }

  private normalizeServerUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
  }

  private syncPrimaryTabs(): void {
    const firstDom: WatchedTabSummary | undefined = this.status.watchedTabs[0];
    this.status.watchingTabId = firstDom ? firstDom.tabId : null;
    this.status.watchingUrl = firstDom ? firstDom.url : null;
    this.status.watchingTitle = firstDom ? firstDom.title : null;

    const firstAudio: AudioTabSummary | undefined = this.status.audioTabs[0];
    this.status.audioTabId = firstAudio ? firstAudio.tabId : null;
    this.status.audioTabTitle = firstAudio ? firstAudio.title : null;
    this.status.audioTabUrl = firstAudio ? firstAudio.url : null;
  }

  private snapshotStatus(): WatchStatus {
    return {
      ...this.status,
      watchedTabs: this.status.watchedTabs.map((t) => ({ ...t })),
      audioTabs: this.status.audioTabs.map((t) => ({ ...t })),
      trackedQuestions: this.status.trackedQuestions.map((q) => ({ ...q })),
    };
  }

  private broadcastStatus(): void {
    this.syncPrimaryTabs();
    this.host.broadcastStatus(this.snapshotStatus());
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      const stored = await this.host.storageGet(STORAGE_KEYS);
      if (typeof stored['serverUrl'] === 'string' && stored['serverUrl'].trim()) {
        this.status.serverUrl = this.normalizeServerUrl(stored['serverUrl']);
      }
      if (typeof stored['paxToken'] === 'string' && stored['paxToken'].startsWith('pax_')) {
        this.paxToken = stored['paxToken'];
        this.status.paired = true;
        this.status.tokenPrefix =
          typeof stored['tokenPrefix'] === 'string' ? stored['tokenPrefix'] : this.paxToken.slice(0, 12);
        this.status.tokenLabel = typeof stored['tokenLabel'] === 'string' ? stored['tokenLabel'] : null;
      }
      if (typeof stored['selectedAgentId'] === 'string' && stored['selectedAgentId']) {
        this.status.agentId = stored['selectedAgentId'];
      }
      if (typeof stored['selectedPreset'] === 'string' && stored['selectedPreset']) {
        this.status.preset = stored['selectedPreset'];
      }
    } catch {
      // Storage unavailable in isolated contexts
    }
  }

  async getStatus(): Promise<WatchStatus> {
    await this.ensureHydrated();
    this.syncPrimaryTabs();
    return this.snapshotStatus();
  }

  private async updateTabBadge(tabId: number): Promise<void> {
    const isDomWatched = this.status.watchedTabs.some((t) => t.tabId === tabId);
    const isAudioTab = this.status.audioTabs.some((t) => t.tabId === tabId);
    const hasAudioOnTab = isAudioTab || (this.status.micEnabled && isDomWatched);
    if (hasAudioOnTab) {
      await this.host.setBadge(tabId, 'REC', '#dc2626').catch(() => {});
    } else if (isDomWatched) {
      await this.host.setBadge(tabId, 'ON', '#16a34a').catch(() => {});
    } else {
      await this.host.setBadge(tabId, '').catch(() => {});
    }
  }

  /**
   * Immediately terminates all active capture (all DOM watched tabs + all tab
   * audio + mic + offscreen document) and wipes pairing credentials after a
   * `401` revocation or explicit unpair.
   */
  private async teardownForRevocation(reason?: string): Promise<void> {
    const domTabIds = this.status.watchedTabs.map((t) => t.tabId);
    const audioTabIds = this.status.audioTabs.map((t) => t.tabId);
    const allBadgeTabIds = new Set<number>([...domTabIds, ...audioTabIds]);

    // Clear token first so teardown never issues another failing API request.
    this.paxToken = null;
    this.status.paired = false;
    this.status.tokenPrefix = null;
    this.status.tokenLabel = null;
    this.status.watchId = null;
    this.status.watchedTabs = [];
    this.status.audioTabs = [];
    this.status.micEnabled = false;
    this.status.regionPickerActive = false;
    this.status.trackedQuestions = [];
    this.status.dismissedQuestionCount = 0;
    this.status.diagnostics = null;
    this.status.lastError = reason ?? null;
    this.syncPrimaryTabs();

    for (const tabId of domTabIds) {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
    }
    for (const tabId of allBadgeTabIds) {
      await this.host.setBadge(tabId, '').catch(() => {});
    }

    await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
    await this.host.closeOffscreenDocument().catch(() => {});
    await this.host.storageRemove(['paxToken', 'tokenPrefix', 'tokenLabel']).catch(() => {});
    this.broadcastStatus();
  }

  async apiFetch(
    path: string,
    init: { method?: string; body?: unknown; requireAuth?: boolean } = {},
  ): Promise<{ status: number; ok: boolean; json: unknown; errorMessage?: string }> {
    await this.ensureHydrated();
    const requireAuth = init.requireAuth !== false;
    if (requireAuth && !this.paxToken) {
      return { status: 401, ok: false, json: null, errorMessage: 'Extension is not paired.' };
    }

    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (requireAuth && this.paxToken) headers['authorization'] = `Bearer ${this.paxToken}`;

    const url = `${this.normalizeServerUrl(this.status.serverUrl)}${path}`;
    let res: Response;
    try {
      res = await this.host.fetch(url, {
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

    // PA-216 acceptance invariant: revoking the token immediately ends capture
    // (all DOM watches + tab audio + mic + offscreen document).
    if (res.status === 401 && requireAuth) {
      await this.teardownForRevocation(
        'Extension token was revoked or rejected — capture stopped. Pair again in Settings.',
      );
    }

    const errorMessage =
      !res.ok && json && typeof json === 'object' && 'error' in json
        ? String((json as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`)
        : !res.ok
          ? `HTTP ${res.status}`
          : undefined;

    return { status: res.status, ok: res.ok, json, errorMessage };
  }

  async pairExtension(
    serverUrl: string,
    code: string,
    label?: string,
  ): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    this.status.serverUrl = this.normalizeServerUrl(serverUrl);
    this.status.lastError = null;
    await this.host.storageSet({ serverUrl: this.status.serverUrl }).catch(() => {});

    const res = await this.apiFetch('/api/page-watch/pair/exchange', {
      method: 'POST',
      requireAuth: false,
      body: {
        code: code.trim(),
        ...(label?.trim() ? { label: label.trim() } : {}),
      },
    });
    if (!res.ok) {
      this.status.lastError = res.errorMessage ?? 'Pairing failed.';
      this.broadcastStatus();
      return { ok: false, error: this.status.lastError };
    }

    const parsed = ExchangePageWatchPairingCodeResponse.safeParse(res.json);
    if (!parsed.success) {
      this.status.lastError = 'Server returned an unexpected pairing response.';
      this.broadcastStatus();
      return { ok: false, error: this.status.lastError };
    }

    this.paxToken = parsed.data.token;
    this.status.paired = true;
    this.status.tokenPrefix = parsed.data.client.tokenPrefix;
    this.status.tokenLabel = parsed.data.client.label;
    this.status.lastError = null;

    await this.host
      .storageSet({
        serverUrl: this.status.serverUrl,
        paxToken: this.paxToken,
        tokenPrefix: this.status.tokenPrefix,
        tokenLabel: this.status.tokenLabel,
      })
      .catch(() => {});

    this.broadcastStatus();
    return { ok: true };
  }

  async unpairExtension(): Promise<{ ok: true }> {
    await this.stopWatch();
    await this.teardownForRevocation();
    return { ok: true };
  }

  async fetchConfig(): Promise<ExtensionConfigPayload> {
    const res = await this.apiFetch('/api/page-watch/config', { method: 'GET' });
    if (!res.ok) {
      return { ok: false, error: res.errorMessage ?? 'Could not load Page Watch configuration.' };
    }
    const parsed = PageWatchConfigResponse.safeParse(res.json);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid configuration payload from server.' };
    }
    this.status.voiceEnabled = parsed.data.voiceEnabled;
    this.broadcastStatus();
    return {
      ok: true,
      agents: parsed.data.agents,
      presets: parsed.data.presets,
      voiceEnabled: parsed.data.voiceEnabled,
    };
  }

  /** Helper to create a server-side watch session (and its Pocket Agent chat). */
  private async createServerWatch(opts: {
    agentId?: string;
    preset?: string;
    tabId?: number;
    url?: string;
  }): Promise<{ ok: true; watchId: string | null; chatId: string | null } | { ok: false; error: string }> {
    if (!this.paxToken) {
      return { ok: true, watchId: null, chatId: null };
    }
    const createRes = await this.apiFetch('/api/page-watch/watches', {
      method: 'POST',
      body: {
        ...(opts.agentId ? { agentId: opts.agentId } : {}),
        ...(opts.preset ? { preset: opts.preset } : {}),
        ...(typeof opts.tabId === 'number' ? { tabId: opts.tabId } : {}),
        ...(opts.url ? { url: opts.url } : {}),
      },
    });
    if (!createRes.ok) {
      const error = createRes.errorMessage ?? 'Could not create watch session.';
      this.status.lastError = error;
      this.broadcastStatus();
      return { ok: false, error };
    }
    const parsed = CreatePageWatchResponse.safeParse(createRes.json);
    if (!parsed.success) {
      const error = 'Server returned an unexpected watch response.';
      this.status.lastError = error;
      this.broadcastStatus();
      return { ok: false, error };
    }
    return { ok: true, watchId: parsed.data.watch.id, chatId: parsed.data.watch.chatId };
  }

  async startWatch(opts: {
    tabId?: number;
    agentId?: string;
    preset?: string;
  }): Promise<{ ok: boolean; watchId?: string; chatId?: string; error?: string }> {
    await this.ensureHydrated();
    const tab = await this.host.queryActiveTab(opts.tabId);
    if (!tab?.id) return { ok: false, error: 'No active tab to watch.' };

    if (this.status.watchedTabs.length > 0 && !this.status.watchedTabs.some((t) => t.tabId === tab.id)) {
      await this.stopWatch();
    }

    let watchId = this.status.watchId;
    let chatId = this.status.chatId;
    if (!watchId) {
      const created = await this.createServerWatch({
        agentId: opts.agentId,
        preset: opts.preset,
        tabId: tab.id,
        url: tab.url,
      });
      if (!created.ok) return created;
      watchId = created.watchId;
      chatId = created.chatId;
    }

    try {
      await this.host.injectContentScript(tab.id);
    } catch (err) {
      if (watchId && this.status.watchedTabs.length === 0) {
        await this.apiFetch(`/api/page-watch/watches/${encodeURIComponent(watchId)}/stop`, {
          method: 'POST',
        }).catch(() => {});
      }
      const message = err instanceof Error ? err.message : 'Failed to inject content script.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }

    this.status.watchId = watchId;
    this.status.chatId = chatId;
    this.status.agentId = opts.agentId ?? this.status.agentId;
    this.status.preset = opts.preset ?? this.status.preset;
    this.status.watchedTabs = [
      {
        tabId: tab.id,
        url: tab.url ?? null,
        title: tab.title ?? null,
        regionLabel: null,
      },
    ];
    this.status.regionPickerActive = false;
    this.status.deltaCount = 0;
    this.status.lastDeltaBytes = 0;
    this.status.questionCount = 0;
    this.status.trackedQuestions = [];
    this.status.dismissedQuestionCount = 0;
    this.status.diagnostics = null;
    this.status.lastError = null;
    this.syncPrimaryTabs();

    await this.host
      .storageSet({
        ...(this.status.agentId ? { selectedAgentId: this.status.agentId } : {}),
        ...(this.status.preset ? { selectedPreset: this.status.preset } : {}),
        ...(chatId ? { chatId } : {}),
      })
      .catch(() => {});

    await this.updateTabBadge(tab.id);
    this.broadcastStatus();
    return { ok: true, ...(watchId ? { watchId } : {}), ...(chatId ? { chatId } : {}) };
  }

  /**
   * PA-217: Add an additional browser tab into the currently active watch
   * (must be triggered by an explicit user gesture / activeTab).
   */
  async addTabToWatch(opts: {
    tabId?: number;
  } = {}): Promise<{ ok: boolean; tabId?: number; error?: string }> {
    await this.ensureHydrated();
    if (!this.status.watchId && this.status.watchedTabs.length === 0) {
      const started = await this.startWatch({
        tabId: opts.tabId,
        agentId: this.status.agentId ?? undefined,
        preset: this.status.preset ?? undefined,
      });
      if (!started.ok) return { ok: false, error: started.error };
      return { ok: true, ...(this.status.watchingTabId !== null ? { tabId: this.status.watchingTabId } : {}) };
    }

    const tab = await this.host.queryActiveTab(opts.tabId);
    if (!tab?.id) return { ok: false, error: 'No active tab to add to this watch.' };

    const existing = this.status.watchedTabs.find((t) => t.tabId === tab.id);
    if (existing) {
      existing.url = tab.url ?? existing.url;
      existing.title = tab.title ?? existing.title;
      await this.updateTabBadge(tab.id);
      this.broadcastStatus();
      return { ok: true, tabId: tab.id };
    }

    try {
      await this.host.injectContentScript(tab.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to inject content script into tab.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }

    this.status.watchedTabs.push({
      tabId: tab.id,
      url: tab.url ?? null,
      title: tab.title ?? null,
      regionLabel: null,
    });
    this.status.lastError = null;
    this.syncPrimaryTabs();
    await this.updateTabBadge(tab.id);
    this.broadcastStatus();
    return { ok: true, tabId: tab.id };
  }

  /**
   * PA-217: Stop watching one tab in a multi-tab watch. If it was the last
   * active source (no DOM tabs and no audio tabs remain), stops the whole watch.
   */
  async removeTabFromWatch(tabId: number): Promise<{ ok: boolean }> {
    const wasDom = this.status.watchedTabs.some((t) => t.tabId === tabId);
    if (wasDom) {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
      this.status.watchedTabs = this.status.watchedTabs.filter((t) => t.tabId !== tabId);
    }

    const wasAudio = this.status.audioTabs.some((t) => t.tabId === tabId);
    if (wasAudio) {
      await this.stopTabAudio(tabId);
    }

    await this.updateTabBadge(tabId);

    if (this.status.watchedTabs.length === 0 && this.status.audioTabs.length === 0) {
      return this.stopWatch();
    }

    this.broadcastStatus();
    return { ok: true };
  }

  async rebaselineWatch(): Promise<{ ok: boolean; error?: string }> {
    if (this.status.watchedTabs.length === 0) {
      return { ok: false, error: 'Not watching any tab.' };
    }
    for (const tab of this.status.watchedTabs) {
      await this.host.sendTabMessage(tab.tabId, { type: 'CONTENT_REBASELINE' }).catch(() => {});
    }
    return { ok: true };
  }

  /**
   * PA-217: Start interactive click-to-pick region selection on a watched tab.
   */
  async startRegionPicker(tabId?: number): Promise<{ ok: boolean; tabId?: number; error?: string }> {
    await this.ensureHydrated();
    if (this.status.watchedTabs.length === 0) {
      return { ok: false, error: 'Start watching a tab before picking a region.' };
    }

    let targetTabId = tabId;
    if (targetTabId === undefined) {
      const active = await this.host.queryActiveTab().catch(() => null);
      if (active?.id !== undefined && this.status.watchedTabs.some((t) => t.tabId === active.id)) {
        targetTabId = active.id;
      } else {
        targetTabId = this.status.watchedTabs[0]!.tabId;
      }
    }

    if (!this.status.watchedTabs.some((t) => t.tabId === targetTabId)) {
      return { ok: false, error: 'Current tab is not being watched — click Add Tab first.' };
    }

    try {
      await this.host.sendTabMessage(targetTabId, { type: 'CONTENT_START_REGION_PICKER' });
      this.status.regionPickerActive = true;
      this.status.lastError = null;
      this.broadcastStatus();
      return { ok: true, tabId: targetTabId };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not activate region picker on tab.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }
  }

  handleRegionSelected(tabId: number | undefined, regionLabel: string): void {
    const clean = regionLabel.trim().slice(0, 128);
    const entry =
      (tabId !== undefined ? this.status.watchedTabs.find((t) => t.tabId === tabId) : null) ??
      this.status.watchedTabs[0] ??
      null;
    if (entry) {
      entry.regionLabel = clean || null;
    }
    this.status.regionPickerActive = false;
    this.broadcastStatus();
  }

  handleRegionCancelled(): void {
    this.status.regionPickerActive = false;
    this.broadcastStatus();
  }

  async clearRegion(tabId?: number): Promise<{ ok: boolean; error?: string }> {
    if (this.status.watchedTabs.length === 0) {
      return { ok: false, error: 'Not watching any tab.' };
    }
    let targetTabId = tabId;
    if (targetTabId === undefined) {
      const active = await this.host.queryActiveTab().catch(() => null);
      if (active?.id !== undefined && this.status.watchedTabs.some((t) => t.tabId === active.id)) {
        targetTabId = active.id;
      } else {
        targetTabId = this.status.watchedTabs[0]!.tabId;
      }
    }
    const entry = this.status.watchedTabs.find((t) => t.tabId === targetTabId);
    if (!entry) return { ok: false, error: 'Tab is not being watched.' };

    await this.host.sendTabMessage(targetTabId, { type: 'CONTENT_CLEAR_REGION' }).catch(() => {});
    entry.regionLabel = null;
    this.status.regionPickerActive = false;
    this.broadcastStatus();
    return { ok: true };
  }

  /**
   * PA-217: "Answer this" manual question from selected text (context menu or
   * side panel button), bypassing Stage-1 extraction.
   */
  async answerSelection(opts: {
    text?: string;
    tabId?: number;
    url?: string;
    title?: string;
    agentId?: string;
    preset?: string;
  }): Promise<{ ok: boolean; watchId?: string; chatId?: string; question?: PageWatchTrackedQuestion; error?: string }> {
    await this.ensureHydrated();
    if (!this.paxToken) {
      return { ok: false, error: 'Pair the extension first in Settings → Page Watch.' };
    }

    const tab = await this.host.queryActiveTab(opts.tabId).catch(() => null);
    const resolvedTabId = opts.tabId ?? tab?.id;
    const resolvedUrl = opts.url ?? tab?.url;
    const resolvedTitle = opts.title ?? tab?.title;

    let selectedText = (opts.text ?? '').trim();
    if (!selectedText && resolvedTabId !== undefined && this.host.readTabSelection) {
      const fromTab = await this.host.readTabSelection(resolvedTabId).catch(() => null);
      selectedText = (fromTab ?? '').trim();
    }
    if (!selectedText) {
      const error = 'Highlight some text on the page first, then click Answer Selection.';
      this.status.lastError = error;
      this.broadcastStatus();
      return { ok: false, error };
    }

    // Ensure a watch session + Pocket Agent chat exists (without turning on
    // continuous DOM observation unless the user clicks Watch Tab).
    if (!this.status.watchId) {
      const created = await this.createServerWatch({
        agentId: opts.agentId ?? this.status.agentId ?? undefined,
        preset: opts.preset ?? this.status.preset ?? undefined,
        tabId: resolvedTabId,
        url: resolvedUrl,
      });
      if (!created.ok) return { ok: false, error: created.error };
      this.status.watchId = created.watchId;
      this.status.chatId = created.chatId;
      this.status.agentId = opts.agentId ?? this.status.agentId;
      this.status.preset = opts.preset ?? this.status.preset;
      await this.host
        .storageSet({
          ...(this.status.agentId ? { selectedAgentId: this.status.agentId } : {}),
          ...(this.status.preset ? { selectedPreset: this.status.preset } : {}),
          ...(created.chatId ? { chatId: created.chatId } : {}),
        })
        .catch(() => {});
    }

    const watchId = this.status.watchId;
    if (!watchId) return { ok: false, error: 'Could not resolve active watch session.' };

    const res = await this.apiFetch(
      `/api/page-watch/watches/${encodeURIComponent(watchId)}/questions/manual`,
      {
        method: 'POST',
        body: {
          text: selectedText.slice(0, 4000),
          ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
          ...(resolvedUrl ? { url: resolvedUrl } : {}),
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
        },
      },
    );
    if (!res.ok) {
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Could not submit manual question.';
        this.broadcastStatus();
      }
      return { ok: false, error: res.errorMessage ?? 'Could not submit manual question.' };
    }

    const parsed = ManualPageWatchQuestionResponse.safeParse(res.json);
    if (!parsed.success) {
      return { ok: false, error: 'Server returned an unexpected manual question response.' };
    }

    this.status.questionCount++;
    this.mergeTrackedQuestions([parsed.data.question]);
    this.status.lastError = null;
    this.broadcastStatus();
    return {
      ok: true,
      watchId,
      chatId: parsed.data.chatId,
      question: parsed.data.question,
    };
  }

  /** PA-217: Fetch current pinned/active questions for the active watch. */
  async refreshQuestions(): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.status.watchId || !this.paxToken) {
      return { ok: true };
    }
    const res = await this.apiFetch(
      `/api/page-watch/watches/${encodeURIComponent(this.status.watchId)}/questions`,
      { method: 'GET' },
    );
    if (!res.ok) {
      return { ok: false, error: res.errorMessage };
    }
    const parsed = PageWatchQuestionListResponse.safeParse(res.json);
    if (!parsed.success) return { ok: false, error: 'Invalid questions payload.' };

    this.status.trackedQuestions = sortTrackedQuestions(parsed.data.questions);
    this.status.dismissedQuestionCount = parsed.data.dismissedCount;
    this.broadcastStatus();
    return { ok: true };
  }

  /** PA-217: Pin or unpin a question in the side panel. */
  async pinQuestion(questionId: string, pinned: boolean): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.status.watchId || !this.paxToken) {
      return { ok: false, error: 'No active watch session.' };
    }
    const res = await this.apiFetch(
      `/api/page-watch/watches/${encodeURIComponent(this.status.watchId)}/questions/${encodeURIComponent(questionId)}/pin`,
      { method: 'POST', body: { pinned } },
    );
    if (!res.ok) {
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Could not update pin state.';
        this.broadcastStatus();
      }
      return { ok: false, error: res.errorMessage ?? 'Could not update pin state.' };
    }
    const parsed = PageWatchQuestionActionResponse.safeParse(res.json);
    if (parsed.success) {
      const target = this.status.trackedQuestions.find((q) => q.id === questionId);
      if (target) {
        target.pinned = parsed.data.pinned;
        target.state = parsed.data.state;
        target.updatedAt = this.now();
      }
      this.status.trackedQuestions = sortTrackedQuestions(this.status.trackedQuestions);
      this.status.lastError = null;
      this.broadcastStatus();
    }
    return { ok: true };
  }

  /** PA-217: Dismiss a question in the side panel so it is never re-extracted. */
  async dismissQuestion(questionId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.status.watchId || !this.paxToken) {
      return { ok: false, error: 'No active watch session.' };
    }
    const res = await this.apiFetch(
      `/api/page-watch/watches/${encodeURIComponent(this.status.watchId)}/questions/${encodeURIComponent(questionId)}/dismiss`,
      { method: 'POST', body: {} },
    );
    if (!res.ok) {
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Could not dismiss question.';
        this.broadcastStatus();
      }
      return { ok: false, error: res.errorMessage ?? 'Could not dismiss question.' };
    }
    const parsed = PageWatchQuestionActionResponse.safeParse(res.json);
    if (parsed.success) {
      const existed = this.status.trackedQuestions.some((q) => q.id === questionId);
      this.status.trackedQuestions = this.status.trackedQuestions.filter((q) => q.id !== questionId);
      if (existed) this.status.dismissedQuestionCount++;
      this.status.lastError = null;
      this.broadcastStatus();
    }
    return { ok: true };
  }

  private mergeTrackedQuestions(incoming: readonly PageWatchTrackedQuestion[]): void {
    const byId = new Map<string, PageWatchTrackedQuestion>();
    for (const q of this.status.trackedQuestions) byId.set(q.id, q);
    for (const q of incoming) {
      if (!q.dismissed) byId.set(q.id, q);
    }
    this.status.trackedQuestions = sortTrackedQuestions([...byId.values()]);
  }

  /**
   * PA-216 / PA-217 acceptance invariant: stopping the watch stops ALL watched
   * tabs, ALL active tab audio + mic capture, and closes the offscreen document.
   */
  async stopWatch(explicitTabId?: number): Promise<{ ok: boolean }> {
    if (
      explicitTabId !== undefined &&
      (this.status.watchedTabs.length > 1 || this.status.audioTabs.length > 1)
    ) {
      return this.removeTabFromWatch(explicitTabId);
    }

    const activeWatchId = this.status.watchId;
    const domTabIds = this.status.watchedTabs.map((t) => t.tabId);
    const audioTabIds = this.status.audioTabs.map((t) => t.tabId);
    const allBadgeTabs = new Set<number>([
      ...domTabIds,
      ...audioTabIds,
      ...(explicitTabId !== undefined ? [explicitTabId] : []),
    ]);

    // Always tear down audio capture when stopping the watch.
    if (this.status.audioTabs.length > 0 || this.status.micEnabled) {
      await this.stopTabAudio();
    }

    for (const tabId of domTabIds) {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
    }
    for (const tabId of allBadgeTabs) {
      await this.host.setBadge(tabId, '').catch(() => {});
    }

    this.status.watchedTabs = [];
    this.status.audioTabs = [];
    this.status.watchId = null;
    this.status.regionPickerActive = false;
    this.status.diagnostics = null;
    this.syncPrimaryTabs();

    if (activeWatchId && this.paxToken) {
      await this.apiFetch(`/api/page-watch/watches/${encodeURIComponent(activeWatchId)}/stop`, {
        method: 'POST',
      }).catch(() => {});
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async forwardPageDelta(delta: PageDelta): Promise<{ ok: boolean }> {
    this.status.deltaCount++;
    this.status.lastDeltaBytes = delta.diagnostics?.deltaBytes ?? 0;
    if (delta.diagnostics) {
      this.status.diagnostics = {
        canvasDetected: delta.diagnostics.canvasDetected,
        virtualizedDetected: delta.diagnostics.virtualizedDetected,
        redactedCount: delta.diagnostics.redactedCount,
        regionLabel: delta.diagnostics.regionLabel,
      };
    }
    const watched = this.status.watchedTabs.find((t) => t.tabId === delta.tabId);
    if (watched) {
      if (delta.url) watched.url = delta.url;
      if (delta.title) watched.title = delta.title;
      if (delta.diagnostics?.regionLabel !== undefined) {
        watched.regionLabel = delta.diagnostics.regionLabel ?? null;
      }
    }
    this.broadcastStatus();

    if (!this.status.watchId || !this.paxToken) {
      return { ok: true };
    }

    const res = await this.apiFetch(
      `/api/page-watch/watches/${encodeURIComponent(this.status.watchId)}/deltas`,
      { method: 'POST', body: delta },
    );
    if (!res.ok) {
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Failed to send page delta.';
        this.broadcastStatus();
      }
      return { ok: false };
    }

    const parsed = PostPageWatchDeltaResponse.safeParse(res.json);
    if (parsed.success) {
      this.status.questionCount += parsed.data.dispatchedCount;
      if (parsed.data.trackedQuestions && parsed.data.trackedQuestions.length > 0) {
        this.mergeTrackedQuestions(parsed.data.trackedQuestions);
      }
      this.status.lastError = null;
      this.broadcastStatus();
    }
    return { ok: true };
  }

  async startTabAudio(opts: {
    tabId?: number;
    includeMic?: boolean;
    agentId?: string;
    preset?: string;
  }): Promise<{ ok: boolean; watchId?: string; chatId?: string; error?: string }> {
    await this.ensureHydrated();
    const targetTabId = opts.tabId ?? undefined;
    const tab = await this.host.queryActiveTab(targetTabId);
    if (!tab?.id) return { ok: false, error: 'No active tab for audio capture.' };

    // Ensure there is an active watch session (and Pocket Agent chat) to receive
    // speech transcripts. If not watching yet, create the watch inside this user gesture.
    if (!this.status.watchId) {
      const started = await this.startWatch({
        tabId: tab.id,
        agentId: opts.agentId ?? this.status.agentId ?? undefined,
        preset: opts.preset ?? this.status.preset ?? undefined,
      });
      if (!started.ok) {
        return { ok: false, error: started.error ?? 'Could not start watch for tab audio.' };
      }
    }

    try {
      const streamId = await this.host.getTabCaptureStreamId(tab.id);
      await this.host.ensureOffscreenDocument();
      const res = await this.host.sendOffscreenMessage<{
        ok?: boolean;
        micEnabled?: boolean;
        error?: string;
      }>({
        type: 'OFFSCREEN_START_AUDIO',
        streamId,
        tabId: tab.id,
        includeMic: opts.includeMic === true,
      });
      if (!res?.ok) {
        if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
          await this.host.closeOffscreenDocument().catch(() => {});
        }
        const msg = res?.error ?? 'Offscreen audio start failed.';
        this.status.lastError = msg;
        this.broadcastStatus();
        return { ok: false, error: msg };
      }

      const existing = this.status.audioTabs.find((t) => t.tabId === tab.id);
      if (existing) {
        existing.title = tab.title ?? existing.title;
        existing.url = tab.url ?? existing.url;
      } else {
        this.status.audioTabs.push({
          tabId: tab.id,
          title: tab.title ?? null,
          url: tab.url ?? null,
        });
      }
      this.status.micEnabled = res.micEnabled === true || this.status.micEnabled;
      this.status.lastError = null;
      this.syncPrimaryTabs();

      await this.updateTabBadge(tab.id);
      this.broadcastStatus();
      return {
        ok: true,
        ...(this.status.watchId ? { watchId: this.status.watchId } : {}),
        ...(this.status.chatId ? { chatId: this.status.chatId } : {}),
      };
    } catch (err) {
      if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      const message = err instanceof Error ? err.message : 'Failed to start tab audio capture.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }
  }

  async setMicEnabled(enabled: boolean): Promise<{ ok: boolean; micEnabled: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!enabled) {
      await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_SET_MIC', enabled: false }).catch(() => {});
      this.status.micEnabled = false;
      if (this.status.audioTabs.length === 0) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      for (const tab of this.status.watchedTabs) {
        await this.updateTabBadge(tab.tabId);
      }
      this.broadcastStatus();
      return { ok: true, micEnabled: false };
    }

    if (!this.status.watchId) {
      return { ok: false, micEnabled: false, error: 'Start Watch Tab or Tab Audio before enabling Mic.' };
    }

    try {
      await this.host.ensureOffscreenDocument();
      const res = await this.host.sendOffscreenMessage<{
        ok?: boolean;
        micEnabled?: boolean;
        error?: string;
      }>({
        type: 'OFFSCREEN_SET_MIC',
        enabled: true,
      });
      if (!res?.ok) {
        if (this.status.audioTabs.length === 0) {
          await this.host.closeOffscreenDocument().catch(() => {});
        }
        const message = res?.error ?? 'Failed to start microphone capture.';
        this.status.lastError = message;
        this.broadcastStatus();
        return { ok: false, micEnabled: false, error: message };
      }
      this.status.micEnabled = true;
      this.status.lastError = null;
      for (const tab of this.status.watchedTabs) {
        await this.updateTabBadge(tab.tabId);
      }
      this.broadcastStatus();
      return { ok: true, micEnabled: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to enable microphone.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, micEnabled: false, error: message };
    }
  }

  async stopTabAudio(explicitTabId?: number): Promise<{ ok: boolean }> {
    if (explicitTabId !== undefined) {
      const remaining = this.status.audioTabs.filter((t) => t.tabId !== explicitTabId);
      this.status.audioTabs = remaining;
      if (remaining.length > 0 || this.status.micEnabled) {
        await this.host
          .sendOffscreenMessage({ type: 'OFFSCREEN_STOP_TAB_AUDIO', tabId: explicitTabId })
          .catch(() => {});
        this.syncPrimaryTabs();
        await this.updateTabBadge(explicitTabId);
        this.broadcastStatus();
        return { ok: true };
      }
    }

    const prevAudioTabIds = this.status.audioTabs.map((t) => t.tabId);
    const prevDomTabIds = this.status.watchedTabs.map((t) => t.tabId);
    await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
    await this.host.closeOffscreenDocument().catch(() => {});

    this.status.audioTabs = [];
    this.status.micEnabled = false;
    this.syncPrimaryTabs();

    for (const tabId of new Set<number>([...prevAudioTabIds, ...prevDomTabIds])) {
      await this.updateTabBadge(tabId);
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async handleOffscreenTrackEnded(source: 'tab-audio' | 'mic', tabId?: number): Promise<void> {
    if (source === 'tab-audio') {
      const removedIds =
        tabId !== undefined
          ? this.status.audioTabs.filter((t) => t.tabId === tabId).map((t) => t.tabId)
          : this.status.audioTabs.map((t) => t.tabId);
      this.status.audioTabs =
        tabId !== undefined ? this.status.audioTabs.filter((t) => t.tabId !== tabId) : [];
      if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      this.syncPrimaryTabs();
      for (const id of removedIds) await this.updateTabBadge(id);
    } else {
      this.status.micEnabled = false;
      if (this.status.audioTabs.length === 0) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      for (const tab of this.status.watchedTabs) {
        await this.updateTabBadge(tab.tabId);
      }
    }
    this.broadcastStatus();
  }

  /**
   * Handles one endpointed utterance from the offscreen document and uploads it
   * to `POST /api/page-watch/:id/audio` using the paired `pax_` bearer token.
   */
  async handleAudioUtterance(utterance: OffscreenAudioUtterancePayload): Promise<{ ok: boolean }> {
    await this.ensureHydrated();
    const watchId = this.status.watchId;
    if (!watchId || !this.paxToken) {
      return { ok: false };
    }

    const seq = this.audioSeq++;
    const audioTab =
      (utterance.tabId !== undefined
        ? this.status.audioTabs.find((t) => t.tabId === utterance.tabId) ??
          this.status.watchedTabs.find((t) => t.tabId === utterance.tabId)
        : null) ??
      this.status.audioTabs[0] ??
      this.status.watchedTabs[0] ??
      null;
    const tabId = utterance.tabId ?? audioTab?.tabId ?? 0;
    const url = audioTab?.url ?? '';
    const title = audioTab?.title ?? undefined;

    const res = await this.apiFetch(`/api/page-watch/${encodeURIComponent(watchId)}/audio`, {
      method: 'POST',
      body: {
        audio: {
          data: utterance.audioBase64,
          durationMs: utterance.durationMs,
        },
        source: utterance.source,
        speaker: utterance.speaker,
        tabId,
        url,
        ...(title ? { title } : {}),
        seq,
        capturedAt: this.now(),
        voicedMs: utterance.voicedMs,
      },
    });

    const endOfSpeechToTranscriptMs = Math.max(0, Math.round(this.now() - utterance.speechEndedAtMs));

    if (!res.ok) {
      // Note: if 401, `apiFetch` already called `teardownForRevocation()`.
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Audio transcription failed.';
        this.broadcastStatus();
      }
      return { ok: false };
    }

    const parsed = PageWatchAudioUploadResponse.safeParse(res.json);
    if (!parsed.success) {
      this.status.lastError = 'Server returned an unexpected audio transcription response.';
      this.broadcastStatus();
      return { ok: false };
    }

    this.status.audioUtteranceCount++;
    this.status.lastAudioSample = {
      utteranceSeq: seq,
      source: parsed.data.source,
      speaker: parsed.data.speaker,
      voicedMs: Math.round(utterance.voicedMs),
      durationMs: Math.round(utterance.durationMs),
      pcmBytes: utterance.pcmBytes,
      verdict: parsed.data.verdict,
      reason: parsed.data.reason,
      endOfSpeechToTranscriptMs,
    };
    if (parsed.data.delta?.dispatchedCount) {
      this.status.questionCount += parsed.data.delta.dispatchedCount;
    }
    this.status.lastError = null;
    this.broadcastStatus();
    return { ok: true };
  }

  /**
   * PA-216 / PA-217 acceptance invariant: closing a watched or audio-captured
   * tab removes that source immediately; when the last tab closes, stops the
   * entire watch & audio/mic capture and closes the offscreen document.
   */
  async handleTabRemoved(tabId: number): Promise<void> {
    const matchesDom = this.status.watchedTabs.some((t) => t.tabId === tabId);
    const matchesAudio = this.status.audioTabs.some((t) => t.tabId === tabId);
    if (!matchesDom && !matchesAudio) return;

    if (matchesDom) {
      this.status.watchedTabs = this.status.watchedTabs.filter((t) => t.tabId !== tabId);
    }
    if (matchesAudio) {
      await this.stopTabAudio(tabId);
    }
    if (this.status.watchedTabs.length === 0 && this.status.audioTabs.length === 0) {
      await this.stopWatch();
    } else {
      this.broadcastStatus();
    }
  }
}
