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
import { formatContentScriptInjectError, formatTabAudioCaptureError } from './tab-permission.js';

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

/**
 * Storage key for ephemeral active-watch state persisted in
 * `chrome.storage.session` (with fallback to `chrome.storage.local`) so an MV3
 * service-worker suspension/restart preserves active watches.
 *
 * Privacy invariant: stores ONLY IDs, tab URLs/titles/structural region labels
 * already shown in the side panel, counts, and flags — NEVER page text, audio
 * bytes, or speech/question text.
 */
export const WATCH_SESSION_STORAGE_KEY = 'pageWatchSessionState';

export interface PersistedWatchState {
  watchId: string | null;
  chatId: string | null;
  watchedTabs: WatchedTabSummary[];
  audioTabs: AudioTabSummary[];
  micEnabled: boolean;
  deltaCount: number;
  lastDeltaBytes: number;
  questionCount: number;
  dismissedQuestionCount: number;
  audioUtteranceCount: number;
  audioSeq: number;
}

export interface TabUpdateInfo {
  status?: 'loading' | 'complete' | 'unloaded';
  url?: string;
  title?: string;
}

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
  /**
   * Optional session storage (`chrome.storage.session`) for active watch state
   * that must survive MV3 service-worker restarts within a browser session.
   * Falls back to `storageGet`/`storageSet`/`storageRemove` when omitted.
   */
  sessionStorageGet?(keys: readonly string[]): Promise<Record<string, unknown>>;
  sessionStorageSet?(items: Record<string, unknown>): Promise<void>;
  sessionStorageRemove?(keys: readonly string[]): Promise<void>;
  broadcastStatus(status: WatchStatus): void;
  queryActiveTab(explicitTabId?: number): Promise<TabSummary | null>;
  injectContentScript(tabId: number): Promise<void>;
  sendTabMessage<T = unknown>(
    tabId: number,
    message: ExtensionMessage,
    options?: { frameId?: number },
  ): Promise<T>;
  setBadge(tabId: number, text: string, color?: string): Promise<void>;
  getTabCaptureStreamId(tabId: number): Promise<string>;
  hasOffscreenDocument?(): Promise<boolean>;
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

function isTabRegionActive(tab: WatchedTabSummary | undefined): boolean {
  if (!tab) return false;
  return tab.regionActive === true || Boolean(tab.regionLabel);
}

function sanitizeRegionSelector(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean || clean.length > 256 || /[\r\n\0]/.test(clean)) return null;
  return clean;
}

function parsePersistedWatchState(raw: unknown): PersistedWatchState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const watchId =
    typeof obj['watchId'] === 'string' && obj['watchId'].trim() ? obj['watchId'] : null;
  const chatId =
    typeof obj['chatId'] === 'string' && obj['chatId'].trim() ? obj['chatId'] : null;

  const watchedTabs: WatchedTabSummary[] = [];
  if (Array.isArray(obj['watchedTabs'])) {
    for (const item of obj['watchedTabs']) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      if (typeof t['tabId'] !== 'number' || !Number.isInteger(t['tabId'])) continue;
      const regionLabel =
        typeof t['regionLabel'] === 'string' && t['regionLabel'].trim()
          ? t['regionLabel'].trim().slice(0, 128)
          : null;
      const regionActive = t['regionActive'] === true || Boolean(regionLabel);
      const regionSelector = regionActive ? sanitizeRegionSelector(t['regionSelector']) : null;
      watchedTabs.push({
        tabId: t['tabId'],
        url: typeof t['url'] === 'string' ? t['url'] : null,
        title: typeof t['title'] === 'string' ? t['title'] : null,
        regionActive,
        regionLabel,
        regionSelector,
      });
    }
  }

  const audioTabs: AudioTabSummary[] = [];
  if (Array.isArray(obj['audioTabs'])) {
    for (const item of obj['audioTabs']) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      if (typeof t['tabId'] !== 'number' || !Number.isInteger(t['tabId'])) continue;
      audioTabs.push({
        tabId: t['tabId'],
        url: typeof t['url'] === 'string' ? t['url'] : null,
        title: typeof t['title'] === 'string' ? t['title'] : null,
      });
    }
  }

  const micEnabled = obj['micEnabled'] === true;
  if (!watchId && watchedTabs.length === 0 && audioTabs.length === 0 && !micEnabled) {
    return null;
  }

  const nonNegInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

  return {
    watchId,
    chatId,
    watchedTabs,
    audioTabs,
    micEnabled,
    deltaCount: nonNegInt(obj['deltaCount']),
    lastDeltaBytes: nonNegInt(obj['lastDeltaBytes']),
    questionCount: nonNegInt(obj['questionCount']),
    dismissedQuestionCount: nonNegInt(obj['dismissedQuestionCount']),
    audioUtteranceCount: nonNegInt(obj['audioUtteranceCount']),
    audioSeq: nonNegInt(obj['audioSeq']),
  };
}

export class PageWatchController {
  private paxToken: string | null = null;
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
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
    statusNotice: null,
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

  private sessionStorageGet(keys: readonly string[]): Promise<Record<string, unknown>> {
    return this.host.sessionStorageGet
      ? this.host.sessionStorageGet(keys)
      : this.host.storageGet(keys);
  }

  private sessionStorageSet(items: Record<string, unknown>): Promise<void> {
    return this.host.sessionStorageSet
      ? this.host.sessionStorageSet(items)
      : this.host.storageSet(items);
  }

  private sessionStorageRemove(keys: readonly string[]): Promise<void> {
    return this.host.sessionStorageRemove
      ? this.host.sessionStorageRemove(keys)
      : this.host.storageRemove(keys);
  }

  private async clearPersistedWatchState(): Promise<void> {
    await this.sessionStorageRemove([WATCH_SESSION_STORAGE_KEY]).catch(() => {});
    // Also clean up any legacy local `chatId` key written by older builds.
    await this.host.storageRemove(['chatId']).catch(() => {});
  }

  /**
   * Persists ONLY non-content watch metadata (IDs, tab summaries already shown
   * in the panel, counts, and flags) so MV3 service-worker restarts do not lose
   * active watches. Clears persisted state when no watch/source is active.
   */
  private async persistWatchState(): Promise<void> {
    const hasActiveState =
      Boolean(this.status.watchId) ||
      this.status.watchedTabs.length > 0 ||
      this.status.audioTabs.length > 0 ||
      this.status.micEnabled;
    if (!hasActiveState) {
      await this.clearPersistedWatchState();
      return;
    }

    const payload: PersistedWatchState = {
      watchId: this.status.watchId,
      chatId: this.status.chatId,
      watchedTabs: this.status.watchedTabs.map((t) => {
        const regionActive = isTabRegionActive(t);
        return {
          tabId: t.tabId,
          url: t.url,
          title: t.title,
          regionActive,
          regionLabel: regionActive ? t.regionLabel : null,
          regionSelector: regionActive ? (t.regionSelector ?? null) : null,
        };
      }),
      audioTabs: this.status.audioTabs.map((t) => ({
        tabId: t.tabId,
        url: t.url,
        title: t.title,
      })),
      micEnabled: this.status.micEnabled,
      deltaCount: this.status.deltaCount,
      lastDeltaBytes: this.status.lastDeltaBytes,
      questionCount: this.status.questionCount,
      dismissedQuestionCount: this.status.dismissedQuestionCount,
      audioUtteranceCount: this.status.audioUtteranceCount,
      audioSeq: this.audioSeq,
    };
    await this.sessionStorageSet({ [WATCH_SESSION_STORAGE_KEY]: payload }).catch(() => {});
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydratePromise) {
      // Share one in-flight hydration promise so concurrent service-worker wake
      // events (e.g. PAGE_DELTA + GET_STATUS + tabs.onUpdated) never observe
      // half-hydrated state.
      this.hydratePromise = this.hydrateInternal().finally(() => {
        this.hydrated = true;
        this.hydratePromise = null;
      });
    }
    await this.hydratePromise;
  }

  async reconcileCaptureState(): Promise<void> {
    const wasHydrated = this.hydrated;
    await this.ensureHydrated();
    if (wasHydrated) {
      await this.reconcileCaptureStateInternal();
    }
  }

  private async reconcileCaptureStateInternal(
    extraClearedBadgeTabIds?: ReadonlySet<number>,
  ): Promise<void> {
    if (extraClearedBadgeTabIds && extraClearedBadgeTabIds.size > 0) {
      for (const tabId of extraClearedBadgeTabIds) {
        await this.host.setBadge(tabId, '').catch(() => {});
      }
    }

    const hasActiveWatch = Boolean(this.status.watchId && this.paxToken);
    let stateMutated = false;
    const badgeTabsToRefresh = new Set<number>();

    // Never allow persisted watch/audio/mic flags to survive without both an active watch and token.
    if (
      !hasActiveWatch &&
      (this.status.watchedTabs.length > 0 || this.status.audioTabs.length > 0 || this.status.micEnabled)
    ) {
      for (const t of this.status.watchedTabs) badgeTabsToRefresh.add(t.tabId);
      for (const t of this.status.audioTabs) badgeTabsToRefresh.add(t.tabId);
      this.status.watchedTabs = [];
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      this.syncPrimaryTabs();
      await this.clearPersistedWatchState();
      stateMutated = true;
    }

    const expectsAudio =
      hasActiveWatch && (this.status.audioTabs.length > 0 || this.status.micEnabled);
    const hasDomWatch = hasActiveWatch && this.status.watchedTabs.length > 0;

    const hasOffscreenCheck = typeof this.host.hasOffscreenDocument === 'function';
    const offscreenExists = hasOffscreenCheck
      ? await this.host.hasOffscreenDocument!().catch(() => false)
      : null;

    if (!expectsAudio) {
      if (offscreenExists === true) {
        // Persisted state says no audio capture is active, yet an offscreen
        // document exists (e.g. orphaned across a service-worker restart).
        // Stop and close it immediately so capture never runs without an indicator.
        await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
        await this.host.closeOffscreenDocument().catch(() => {});
        stateMutated = true;
      }
    } else if (offscreenExists === false) {
      // Persisted state claims audio/mic capture is active, but the offscreen
      // document is gone. Clear stale audio state so badges and side-panel UI
      // match reality.
      for (const t of this.status.audioTabs) badgeTabsToRefresh.add(t.tabId);
      for (const t of this.status.watchedTabs) badgeTabsToRefresh.add(t.tabId);
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      if (this.status.watchedTabs.length === 0) {
        this.status.watchId = null;
        this.status.regionPickerActive = false;
        this.status.diagnostics = null;
        this.syncPrimaryTabs();
        await this.clearPersistedWatchState();
      } else {
        this.syncPrimaryTabs();
        await this.persistWatchState();
      }
      stateMutated = true;
    } else if (offscreenExists === true) {
      // Verify live offscreen capture channels when the offscreen document
      // answers OFFSCREEN_GET_STATE so unindicated sources are stopped and dead
      // channels are pruned.
      const offscreenState = await this.host
        .sendOffscreenMessage<{ ok?: boolean; activeTabIds?: number[]; micEnabled?: boolean }>({
          type: 'OFFSCREEN_GET_STATE',
        })
        .catch(() => null);

      if (
        offscreenState?.ok === true &&
        Array.isArray(offscreenState.activeTabIds) &&
        typeof offscreenState.micEnabled === 'boolean'
      ) {
        const liveTabIds = new Set<number>(offscreenState.activeTabIds);
        const persistedAudioIds = new Set<number>(this.status.audioTabs.map((t) => t.tabId));

        for (const liveTabId of liveTabIds) {
          if (!persistedAudioIds.has(liveTabId)) {
            await this.host
              .sendOffscreenMessage({ type: 'OFFSCREEN_STOP_TAB_AUDIO', tabId: liveTabId })
              .catch(() => {});
            badgeTabsToRefresh.add(liveTabId);
          }
        }
        if (offscreenState.micEnabled && !this.status.micEnabled) {
          await this.host
            .sendOffscreenMessage({ type: 'OFFSCREEN_SET_MIC', enabled: false })
            .catch(() => {});
        }

        const remainingAudioTabs = this.status.audioTabs.filter((t) => liveTabIds.has(t.tabId));
        if (remainingAudioTabs.length !== this.status.audioTabs.length) {
          for (const t of this.status.audioTabs) {
            if (!liveTabIds.has(t.tabId)) badgeTabsToRefresh.add(t.tabId);
          }
          this.status.audioTabs = remainingAudioTabs;
          stateMutated = true;
        }
        if (this.status.micEnabled && !offscreenState.micEnabled) {
          this.status.micEnabled = false;
          for (const t of this.status.watchedTabs) badgeTabsToRefresh.add(t.tabId);
          stateMutated = true;
        }

        if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
          await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
          await this.host.closeOffscreenDocument().catch(() => {});
          if (this.status.watchedTabs.length === 0) {
            this.status.watchId = null;
            this.status.regionPickerActive = false;
            this.status.diagnostics = null;
            this.syncPrimaryTabs();
            await this.clearPersistedWatchState();
          } else {
            this.syncPrimaryTabs();
            await this.persistWatchState();
          }
          stateMutated = true;
        } else if (stateMutated) {
          this.syncPrimaryTabs();
          await this.persistWatchState();
        }
      }
    }

    const stillActiveCapture =
      Boolean(this.status.watchId && this.paxToken) &&
      (this.status.watchedTabs.length > 0 ||
        this.status.audioTabs.length > 0 ||
        this.status.micEnabled);

    if (stillActiveCapture) {
      for (const t of this.status.watchedTabs) {
        badgeTabsToRefresh.add(t.tabId);
        if (isTabRegionActive(t)) {
          await this.host
            .sendTabMessage(t.tabId, { type: 'CONTENT_SET_REGION_STATE', active: true })
            .catch(() => {});
        }
      }
      for (const t of this.status.audioTabs) badgeTabsToRefresh.add(t.tabId);
    }

    for (const tabId of badgeTabsToRefresh) {
      await this.updateTabBadge(tabId);
    }

    if (stillActiveCapture || stateMutated || hasDomWatch) {
      this.syncPrimaryTabs();
      this.broadcastStatus();
    }
  }

  private async hydrateInternal(): Promise<void> {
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

    const clearedUnpairedTabIds = new Set<number>();
    try {
      const sessionStored = await this.sessionStorageGet([WATCH_SESSION_STORAGE_KEY]);
      const persisted = parsePersistedWatchState(sessionStored[WATCH_SESSION_STORAGE_KEY]);
      if (persisted && this.paxToken) {
        this.status.watchId = persisted.watchId;
        this.status.chatId = persisted.chatId;
        this.status.watchedTabs = persisted.watchedTabs;
        this.status.audioTabs = persisted.audioTabs;
        this.status.micEnabled = persisted.micEnabled;
        this.status.deltaCount = persisted.deltaCount;
        this.status.lastDeltaBytes = persisted.lastDeltaBytes;
        this.status.questionCount = persisted.questionCount;
        this.status.dismissedQuestionCount = persisted.dismissedQuestionCount;
        this.status.audioUtteranceCount = persisted.audioUtteranceCount;
        this.audioSeq = persisted.audioSeq;
        this.syncPrimaryTabs();
      } else if (persisted && !this.paxToken) {
        for (const t of persisted.watchedTabs) clearedUnpairedTabIds.add(t.tabId);
        for (const t of persisted.audioTabs) clearedUnpairedTabIds.add(t.tabId);
        await this.clearPersistedWatchState();
      }
    } catch {
      // Session storage unavailable in isolated contexts
    }

    await this.reconcileCaptureStateInternal(clearedUnpairedTabIds);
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
    this.status.chatId = null;
    this.status.watchedTabs = [];
    this.status.audioTabs = [];
    this.status.micEnabled = false;
    this.status.regionPickerActive = false;
    this.status.trackedQuestions = [];
    this.status.dismissedQuestionCount = 0;
    this.status.diagnostics = null;
    this.status.statusNotice = null;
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
    await this.clearPersistedWatchState();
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
    const createdNewWatch = !watchId;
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

    const prevState = {
      watchId: this.status.watchId,
      chatId: this.status.chatId,
      agentId: this.status.agentId,
      preset: this.status.preset,
      watchedTabs: this.status.watchedTabs.map((t) => ({ ...t })),
      regionPickerActive: this.status.regionPickerActive,
      deltaCount: this.status.deltaCount,
      lastDeltaBytes: this.status.lastDeltaBytes,
      questionCount: this.status.questionCount,
      trackedQuestions: this.status.trackedQuestions.map((q) => ({ ...q })),
      dismissedQuestionCount: this.status.dismissedQuestionCount,
      diagnostics: this.status.diagnostics,
      statusNotice: this.status.statusNotice,
    };

    // Populate watchId and watchedTabs BEFORE injecting content.js so an
    // immediate baseline PAGE_DELTA sent during executeScript is accepted
    // rather than treated as an orphan by the dropped-delta safety net.
    this.status.watchId = watchId;
    this.status.chatId = chatId;
    this.status.agentId = opts.agentId ?? this.status.agentId;
    this.status.preset = opts.preset ?? this.status.preset;
    this.status.watchedTabs = [
      {
        tabId: tab.id,
        url: tab.url ?? null,
        title: tab.title ?? null,
        regionActive: false,
        regionLabel: null,
        regionSelector: null,
      },
    ];
    this.status.regionPickerActive = false;
    this.status.deltaCount = 0;
    this.status.lastDeltaBytes = 0;
    this.status.questionCount = 0;
    this.status.trackedQuestions = [];
    this.status.dismissedQuestionCount = 0;
    this.status.diagnostics = null;
    this.status.statusNotice = null;
    this.status.lastError = null;
    this.syncPrimaryTabs();

    try {
      await this.host.injectContentScript(tab.id);
    } catch (err) {
      this.status.watchId = prevState.watchId;
      this.status.chatId = prevState.chatId;
      this.status.agentId = prevState.agentId;
      this.status.preset = prevState.preset;
      this.status.watchedTabs = prevState.watchedTabs;
      this.status.regionPickerActive = prevState.regionPickerActive;
      this.status.deltaCount = prevState.deltaCount;
      this.status.lastDeltaBytes = prevState.lastDeltaBytes;
      this.status.questionCount = prevState.questionCount;
      this.status.trackedQuestions = prevState.trackedQuestions;
      this.status.dismissedQuestionCount = prevState.dismissedQuestionCount;
      this.status.diagnostics = prevState.diagnostics;
      this.status.statusNotice = prevState.statusNotice;
      this.syncPrimaryTabs();
      if (createdNewWatch && watchId) {
        await this.apiFetch(`/api/page-watch/watches/${encodeURIComponent(watchId)}/stop`, {
          method: 'POST',
        }).catch(() => {});
      }
      await this.persistWatchState();
      const message = formatContentScriptInjectError(err, tab.url);
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }

    await this.host
      .storageSet({
        ...(this.status.agentId ? { selectedAgentId: this.status.agentId } : {}),
        ...(this.status.preset ? { selectedPreset: this.status.preset } : {}),
      })
      .catch(() => {});
    await this.persistWatchState();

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
      await this.persistWatchState();
      await this.updateTabBadge(tab.id);
      this.broadcastStatus();
      return { ok: true, tabId: tab.id };
    }

    // Register tab before injecting so immediate baseline PAGE_DELTA is accepted.
    this.status.watchedTabs.push({
      tabId: tab.id,
      url: tab.url ?? null,
      title: tab.title ?? null,
      regionActive: false,
      regionLabel: null,
      regionSelector: null,
    });
    this.syncPrimaryTabs();

    try {
      await this.host.injectContentScript(tab.id);
    } catch (err) {
      this.status.watchedTabs = this.status.watchedTabs.filter((t) => t.tabId !== tab.id);
      this.syncPrimaryTabs();
      const message = formatContentScriptInjectError(err, tab.url);
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }

    this.status.lastError = null;
    await this.persistWatchState();
    await this.updateTabBadge(tab.id);
    this.broadcastStatus();
    return { ok: true, tabId: tab.id };
  }

  /**
   * PA-217: Stop watching one tab in a multi-tab watch. If it was the last
   * active source (no DOM tabs and no audio tabs remain), stops the whole watch.
   */
  async removeTabFromWatch(tabId: number): Promise<{ ok: boolean }> {
    await this.ensureHydrated();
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

    this.syncPrimaryTabs();
    await this.persistWatchState();
    this.broadcastStatus();
    return { ok: true };
  }

  async rebaselineWatch(): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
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
      this.status.statusNotice = null;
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

  async handleRegionSelected(
    tabId: number | undefined,
    regionLabel: string,
    regionSelector?: string,
  ): Promise<void> {
    await this.ensureHydrated();
    const clean = regionLabel.trim().slice(0, 128);
    const cleanSelector = sanitizeRegionSelector(regionSelector);
    const entry =
      tabId !== undefined
        ? (this.status.watchedTabs.find((t) => t.tabId === tabId) ?? null)
        : (this.status.watchedTabs[0] ?? null);
    if (entry) {
      entry.regionActive = true;
      entry.regionLabel = clean || 'region';
      entry.regionSelector = cleanSelector;
    }
    this.status.regionPickerActive = false;
    this.status.statusNotice = null;
    await this.persistWatchState();
    if (entry) {
      // Layer (a): broadcast region-active state to all frames of this tab so
      // subframe observers stop emitting while the picked region is active.
      await this.host
        .sendTabMessage(entry.tabId, { type: 'CONTENT_SET_REGION_STATE', active: true })
        .catch(() => {});
    }
    this.broadcastStatus();
  }

  handleRegionCancelled(): void {
    this.status.regionPickerActive = false;
    this.broadcastStatus();
  }

  async clearRegion(tabId?: number): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (this.status.watchedTabs.length === 0) {
      return { ok: false, error: 'Not watching any tab.' };
    }
    let targetTabId = tabId;
    if (targetTabId === undefined) {
      const active = await this.host.queryActiveTab().catch(() => null);
      const activeWatched =
        active?.id !== undefined
          ? this.status.watchedTabs.find((t) => t.tabId === active.id)
          : undefined;
      if (activeWatched && isTabRegionActive(activeWatched)) {
        targetTabId = activeWatched.tabId;
      } else {
        const firstRegionTab = this.status.watchedTabs.find((t) => isTabRegionActive(t));
        targetTabId = firstRegionTab?.tabId ?? activeWatched?.tabId ?? this.status.watchedTabs[0]!.tabId;
      }
    }
    const entry = this.status.watchedTabs.find((t) => t.tabId === targetTabId);
    if (!entry) return { ok: false, error: 'Tab is not being watched.' };

    // Clear and persist region state BEFORE broadcasting CONTENT_CLEAR_REGION so
    // restored subframe baseline deltas are not dropped by Layer (b).
    entry.regionActive = false;
    entry.regionLabel = null;
    entry.regionSelector = null;
    this.status.regionPickerActive = false;
    this.status.statusNotice = null;
    if (this.status.diagnostics?.regionLabel) {
      this.status.diagnostics = { ...this.status.diagnostics, regionLabel: undefined };
    }
    await this.persistWatchState();
    await this.host.sendTabMessage(targetTabId, { type: 'CONTENT_CLEAR_REGION' }).catch(() => {});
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
        })
        .catch(() => {});
      await this.persistWatchState();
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
    await this.persistWatchState();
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
      await this.persistWatchState();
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
    await this.ensureHydrated();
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

    // Always tear down audio capture when stopping the watch (including any stray offscreen doc).
    if (
      this.status.audioTabs.length > 0 ||
      this.status.micEnabled ||
      (typeof this.host.hasOffscreenDocument === 'function' &&
        (await this.host.hasOffscreenDocument().catch(() => false)))
    ) {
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
    this.status.micEnabled = false;
    this.status.watchId = null;
    this.status.regionPickerActive = false;
    this.status.diagnostics = null;
    this.status.statusNotice = null;
    this.syncPrimaryTabs();
    await this.clearPersistedWatchState();

    if (activeWatchId && this.paxToken) {
      await this.apiFetch(`/api/page-watch/watches/${encodeURIComponent(activeWatchId)}/stop`, {
        method: 'POST',
      }).catch(() => {});
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async forwardPageDelta(
    delta: PageDelta,
    senderTabId?: number,
    senderFrameId?: number,
  ): Promise<{ ok: boolean; dropped?: boolean }> {
    await this.ensureHydrated();
    const targetTabId = senderTabId ?? (delta.tabId > 0 ? delta.tabId : undefined);
    const watched =
      targetTabId !== undefined
        ? this.status.watchedTabs.find((t) => t.tabId === targetTabId)
        : undefined;

    if (!this.status.watchId || !this.paxToken || (targetTabId !== undefined && !watched)) {
      // Safety net: an orphaned content script (e.g. from a stopped/revoked watch
      // or a tab no longer being watched) must be instructed to stop observing
      // and have its badge cleared rather than silently reporting ok:true.
      if (targetTabId !== undefined) {
        await this.host.sendTabMessage(targetTabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
        await this.updateTabBadge(targetTabId);
      }
      return { ok: false };
    }

    const isSubframe = typeof senderFrameId === 'number' && senderFrameId > 0;
    if (isSubframe && watched && isTabRegionActive(watched)) {
      // Layer (b) defense-in-depth: drop subframe deltas while a region-limited
      // watch is active on this tab, and re-broadcast suppression so any subframe
      // that missed the initial message stops observing immediately.
      await this.host
        .sendTabMessage(watched.tabId, { type: 'CONTENT_SET_REGION_STATE', active: true })
        .catch(() => {});
      return { ok: false, dropped: true };
    }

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
    if (watched && !isSubframe) {
      if (delta.url) watched.url = delta.url;
      if (delta.title) watched.title = delta.title;
      if (delta.diagnostics?.regionLabel) {
        watched.regionActive = true;
        watched.regionLabel = delta.diagnostics.regionLabel.slice(0, 128);
      }
    }
    await this.persistWatchState();
    this.broadcastStatus();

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
      if (parsed.data.dispatchedCount > 0) {
        await this.persistWatchState();
      }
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

    // Acquire the tabCapture streamId BEFORE creating a server watch so an
    // activeTab rejection fails fast without stranding a new watch session,
    // and while Chrome's invocation context is fresh.
    let streamId: string;
    try {
      streamId = await this.host.getTabCaptureStreamId(tab.id);
    } catch (err) {
      const message = formatTabAudioCaptureError(err, tab.url);
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
    }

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
      await this.host.ensureOffscreenDocument();
      const res = await this.host.sendOffscreenMessage<{
        ok?: boolean;
        micEnabled?: boolean;
        error?: string;
      }>({
        type: 'OFFSCREEN_START_AUDIO',
        streamId,
        tabId: tab.id,
        includeMic: opts.includeMic ?? this.status.micEnabled,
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
      await this.persistWatchState();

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
      const message = formatTabAudioCaptureError(err, tab.url);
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
      await this.persistWatchState();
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
      await this.persistWatchState();
      this.broadcastStatus();
      return { ok: true, micEnabled: true };
    } catch (err) {
      if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      const message = err instanceof Error ? err.message : 'Failed to enable microphone.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, micEnabled: false, error: message };
    }
  }

  async stopTabAudio(explicitTabId?: number): Promise<{ ok: boolean }> {
    await this.ensureHydrated();
    if (explicitTabId !== undefined) {
      const remaining = this.status.audioTabs.filter((t) => t.tabId !== explicitTabId);
      this.status.audioTabs = remaining;
      if (remaining.length > 0 || this.status.micEnabled) {
        await this.host
          .sendOffscreenMessage({ type: 'OFFSCREEN_STOP_TAB_AUDIO', tabId: explicitTabId })
          .catch(() => {});
        this.syncPrimaryTabs();
        await this.persistWatchState();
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
    await this.persistWatchState();

    for (const tabId of new Set<number>([...prevAudioTabIds, ...prevDomTabIds])) {
      await this.updateTabBadge(tabId);
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async handleOffscreenTrackEnded(source: 'tab-audio' | 'mic', tabId?: number): Promise<void> {
    await this.ensureHydrated();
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
    await this.persistWatchState();
    this.broadcastStatus();
  }

  /**
   * Handles one endpointed utterance from the offscreen document and uploads it
   * to `POST /api/page-watch/:id/audio` using the paired `pax_` bearer token.
   */
  async handleAudioUtterance(
    utterance: OffscreenAudioUtterancePayload,
  ): Promise<{ ok: boolean; stopCapture?: boolean }> {
    await this.ensureHydrated();
    const watchId = this.status.watchId;
    if (!watchId || !this.paxToken) {
      // Safety net: an orphaned offscreen document (e.g. after a service-worker
      // restart when no watch is active or the token was cleared) must be told
      // to stop all tab/mic capture, closed, and have the source tab's badge
      // cleared so capture never runs without an active watch and indicator.
      const staleBadgeTabs = new Set<number>(this.status.audioTabs.map((t) => t.tabId));
      if (utterance.tabId !== undefined) {
        staleBadgeTabs.add(utterance.tabId);
      }
      const stateChanged = this.status.audioTabs.length > 0 || this.status.micEnabled;
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      this.syncPrimaryTabs();

      await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
      await this.host.closeOffscreenDocument().catch(() => {});
      for (const tabId of staleBadgeTabs) {
        await this.host.setBadge(tabId, '').catch(() => {});
      }
      if (stateChanged) {
        await this.persistWatchState();
        this.broadcastStatus();
      }
      return { ok: false, stopCapture: true };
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
    await this.persistWatchState();
    this.broadcastStatus();
    return { ok: true };
  }

  /**
   * PA-215: Re-injects the content script and re-baselines when a watched tab
   * navigates (`status === 'complete'` or a URL change). Preserves the
   * user-gesture invariant by acting ONLY on tabs the user already added.
   * If re-injection fails (e.g. permission to the new origin was lost or the
   * tab navigated to a restricted URL), removes the tab from the watch and
   * clears its badge so the indicator matches reality.
   */
  async handleTabUpdated(
    tabId: number,
    changeInfo: TabUpdateInfo,
    tab?: TabSummary,
  ): Promise<{ action: 'ignored' | 'metadata' | 'reinjected' | 'removed' }> {
    await this.ensureHydrated();
    const watched = this.status.watchedTabs.find((t) => t.tabId === tabId);
    const audioTab = this.status.audioTabs.find((t) => t.tabId === tabId);
    if (!watched && !audioTab) {
      return { action: 'ignored' };
    }

    const nextUrl = changeInfo.url ?? tab?.url;
    const nextTitle = changeInfo.title ?? tab?.title;
    let metadataChanged = false;
    if (watched) {
      if (typeof nextUrl === 'string' && nextUrl !== watched.url) {
        watched.url = nextUrl;
        metadataChanged = true;
      }
      if (typeof nextTitle === 'string' && nextTitle !== watched.title) {
        watched.title = nextTitle;
        metadataChanged = true;
      }
    }
    if (audioTab) {
      if (typeof nextUrl === 'string' && nextUrl !== audioTab.url) {
        audioTab.url = nextUrl;
        metadataChanged = true;
      }
      if (typeof nextTitle === 'string' && nextTitle !== audioTab.title) {
        audioTab.title = nextTitle;
        metadataChanged = true;
      }
    }

    const shouldReinject =
      Boolean(watched) &&
      (changeInfo.status === 'complete' ||
        (typeof changeInfo.url === 'string' && changeInfo.status !== 'loading'));

    if (!shouldReinject) {
      if (audioTab && changeInfo.status === 'complete') {
        // Chrome resets per-tab action badges on cross-document navigation.
        await this.updateTabBadge(tabId);
      }
      if (metadataChanged) {
        this.syncPrimaryTabs();
        await this.persistWatchState();
        this.broadcastStatus();
      }
      return { action: metadataChanged ? 'metadata' : 'ignored' };
    }

    const watchIdBeforeInject = this.status.watchId;
    const hadActiveRegion = Boolean(watched && isTabRegionActive(watched));
    const savedRegionSelector = watched?.regionSelector ?? null;
    const savedRegionLabel = watched?.regionLabel ?? null;
    try {
      await this.host.injectContentScript(tabId);
    } catch (err) {
      const stillWatched = this.status.watchedTabs.some((t) => t.tabId === tabId);
      if (!stillWatched) {
        await this.updateTabBadge(tabId);
        return { action: 'removed' };
      }
      this.status.watchedTabs = this.status.watchedTabs.filter((t) => t.tabId !== tabId);
      const reason = err instanceof Error ? err.message : 'Cannot watch navigated page.';
      this.status.lastError = `Tab #${tabId} could not be re-watched after navigation (${reason}) — removed from watch.`;
      await this.updateTabBadge(tabId);

      if (this.status.watchedTabs.length === 0 && this.status.audioTabs.length === 0) {
        await this.stopWatch();
      } else {
        this.syncPrimaryTabs();
        await this.persistWatchState();
        this.broadcastStatus();
      }
      return { action: 'removed' };
    }

    // Guard against the watch being stopped or tab removed while injection was in flight.
    const stillActive =
      this.status.watchId === watchIdBeforeInject &&
      this.status.watchedTabs.some((t) => t.tabId === tabId);
    if (!stillActive) {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
      await this.updateTabBadge(tabId);
      return { action: 'ignored' };
    }

    if (hadActiveRegion) {
      // PA-217: Never silently widen a region-limited watch to the whole page
      // after navigation. Re-resolve the structural selector in the top frame;
      // if it still matches uniquely, keep subframes suppressed; otherwise clear
      // the region, restore subframes cleanly, and surface a visible notice.
      let reapplied = false;
      let resolvedLabel = savedRegionLabel;
      if (savedRegionSelector) {
        const applyRes = await this.host
          .sendTabMessage<{ ok?: boolean; applied?: boolean; regionLabel?: string } | undefined>(
            tabId,
            {
              type: 'CONTENT_APPLY_REGION',
              selector: savedRegionSelector,
              regionLabel: savedRegionLabel ?? savedRegionSelector,
            },
            { frameId: 0 },
          )
          .catch(() => null);
        if (applyRes?.applied === true) {
          reapplied = true;
          if (typeof applyRes.regionLabel === 'string' && applyRes.regionLabel.trim()) {
            resolvedLabel = applyRes.regionLabel.trim().slice(0, 128);
          }
        }
      }

      const stillActiveAfterApply =
        this.status.watchId === watchIdBeforeInject &&
        this.status.watchedTabs.some((t) => t.tabId === tabId);
      if (!stillActiveAfterApply) {
        await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
        await this.updateTabBadge(tabId);
        return { action: 'ignored' };
      }

      const currentWatched = this.status.watchedTabs.find((t) => t.tabId === tabId);
      if (reapplied && currentWatched) {
        currentWatched.regionActive = true;
        currentWatched.regionLabel = resolvedLabel ?? savedRegionSelector ?? 'region';
        currentWatched.regionSelector = savedRegionSelector;
        await this.host
          .sendTabMessage(tabId, { type: 'CONTENT_SET_REGION_STATE', active: true })
          .catch(() => {});
      } else {
        if (currentWatched) {
          currentWatched.regionActive = false;
          currentWatched.regionLabel = null;
          currentWatched.regionSelector = null;
        }
        if (this.status.diagnostics?.regionLabel) {
          this.status.diagnostics = { ...this.status.diagnostics, regionLabel: undefined };
        }
        const labelPart = savedRegionLabel ? ` "${savedRegionLabel}"` : '';
        this.status.statusNotice = `Picked region${labelPart} was not found on Tab #${tabId} after navigation — cleared region and resumed full-page watch.`;
        await this.persistWatchState();
        await this.host.sendTabMessage(tabId, { type: 'CONTENT_CLEAR_REGION' }).catch(() => {});
      }
    } else {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_REBASELINE' }).catch(() => {});
    }
    // Chrome resets per-tab action badges on cross-document navigation; restore ON/REC.
    await this.updateTabBadge(tabId);
    this.syncPrimaryTabs();
    await this.persistWatchState();
    this.broadcastStatus();
    return { action: 'reinjected' };
  }

  /**
   * PA-216 / PA-217 acceptance invariant: closing a watched or audio-captured
   * tab removes that source immediately; when the last tab closes, stops the
   * entire watch & audio/mic capture and closes the offscreen document.
   */
  async handleTabRemoved(tabId: number): Promise<void> {
    await this.ensureHydrated();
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
      await this.persistWatchState();
      this.broadcastStatus();
    }
  }
}
