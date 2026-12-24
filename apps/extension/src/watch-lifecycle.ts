import {
  BrowserClipResponse,
  BrowserContextAudioUploadResponse,
  BrowserContextConfigResponse,
  BrowserContextQuestionListResponse,
  BrowserTabsSyncResponse,
  CoderPadSyncResponse,
  ExchangePageWatchPairingCodeResponse,
  ExtensionCommandEvent,
  MAX_TAB_READ_CHARS,
  type BrowserClipMode,
  type BrowserClipVaultSummary,
  type BrowserTabReadResultPayload,
  type CoderPadSyncPayload,
  type DetectedBrowserQuestion,
  type OpenBrowserTabSummary,
} from '@pocketagent/protocol';
import type {
  AudioTabSummary,
  DetectedPaTabInfo,
  ExtensionConfigPayload,
  ExtensionLastClipInfo,
  ExtensionMessage,
  OffscreenAudioUtterancePayload,
  WatchStatus,
} from './messages.js';
import { formatTabAudioCaptureError } from './tab-permission.js';

/**
 * Browser Context & Audio Bridge: pure dependency-injected lifecycle controller
 * for the MV3 service worker.
 *
 * Manages:
 * - Pairing (`POST /api/page-watch/pair/exchange`) and `pax_` bearer token
 * - Live CoderPad.io incremental snapshot syncing (`POST /api/page-watch/coderpad/sync`)
 * - Multi-tab audio + optional mic capture via `chrome.tabCapture` + offscreen
 *   document (`POST /api/page-watch/audio`) with question detection
 * - Open PocketAgent tab detection (`detectPaTab` / `focusPaTab` / `answerQuestionInPa`)
 * - Immediate teardown of ALL capture on Stop, last Tab Close, Unpair, or 401 Revocation
 * - Never logs code, page text, audio bytes, or speech transcripts.
 */

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';
export const WATCH_SESSION_STORAGE_KEY = 'pageWatchSessionState';

export interface PersistedAudioState {
  audioTabs: AudioTabSummary[];
  micEnabled: boolean;
  audioUtteranceCount: number;
  audioSeq: number;
}

export interface TabUpdateInfo {
  status?: 'loading' | 'complete' | 'unloaded';
  url?: string;
  title?: string;
  audible?: boolean;
}

const STORAGE_KEYS = [
  'serverUrl',
  'paxToken',
  'tokenPrefix',
  'tokenLabel',
  'coderpadSyncEnabled',
  'openTabsSyncEnabled',
  'detectQuestions',
  'detectMicQuestions',
  'defaultClipVaultId',
] as const;

export interface TabSummary {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  audible?: boolean;
  windowId?: number;
}

export interface ExtensionRuntimeHost {
  fetch: typeof fetch;
  now?: () => number;
  storageGet(keys: readonly string[]): Promise<Record<string, unknown>>;
  storageSet(items: Record<string, unknown>): Promise<void>;
  storageRemove(keys: readonly string[]): Promise<void>;
  sessionStorageGet?(keys: readonly string[]): Promise<Record<string, unknown>>;
  sessionStorageSet?(items: Record<string, unknown>): Promise<void>;
  sessionStorageRemove?(keys: readonly string[]): Promise<void>;
  broadcastStatus(status: WatchStatus): void;
  queryActiveTab(explicitTabId?: number): Promise<TabSummary | null>;
  queryTabs?(filter: { url?: string | string[] }): Promise<TabSummary[]>;
  hasOriginPermission?(originPattern: string): Promise<boolean>;
  readTabContent?(
    tabId: number,
    maxChars: number,
  ): Promise<Omit<BrowserTabReadResultPayload, 'requestId'>>;
  focusTab?(tabId: number, windowId?: number): Promise<void>;
  updateTabUrl?(tabId: number, url: string, windowId?: number): Promise<void>;
  openTab?(url: string): Promise<void>;
  onClipContextChanged?(vaultName: string | null): void;
  sendTabMessage<T = unknown>(
    tabId: number,
    message: ExtensionMessage,
    options?: { frameId?: number },
  ): Promise<T>;
  setBadge(tabId: number | undefined, text: string, color?: string): Promise<void>;
  getTabCaptureStreamId(tabId: number): Promise<string>;
  hasOffscreenDocument?(): Promise<boolean>;
  ensureOffscreenDocument(): Promise<void>;
  closeOffscreenDocument(): Promise<void>;
  sendOffscreenMessage<T = unknown>(message: ExtensionMessage): Promise<T>;
}

export function classifyPaPageKind(url: string): DetectedPaTabInfo['pageKind'] {
  try {
    const u = new URL(url);
    const hash = u.hash || '';
    if (/(^|#\/)(?:h\/[^/]+\/)?notes(\/|$)/i.test(hash)) return 'notes';
    if (/(^|#\/)(?:h\/[^/]+\/)?planner(\/|$)/i.test(hash)) return 'planner';
    if (/(^|#\/)(?:h\/[^/]+\/)?(s|session)(\/|$)/i.test(hash)) return 'session';
    return 'other';
  } catch {
    return 'other';
  }
}

function parsePersistedAudioState(raw: unknown): PersistedAudioState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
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
  if (audioTabs.length === 0 && !micEnabled) return null;
  const nonNegInt = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  return {
    audioTabs,
    micEnabled,
    audioUtteranceCount: nonNegInt(obj['audioUtteranceCount']),
    audioSeq: nonNegInt(obj['audioSeq']),
  };
}

export class PageWatchController {
  private paxToken: string | null = null;
  private hydrated = false;
  private hydratePromise: Promise<void> | null = null;
  private audioSeq = 0;
  private tabSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTabSyncFingerprint = '';
  private readonly tabLastActiveAt = new Map<number, number>();
  private commandStreamAbort: AbortController | null = null;
  private commandStreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private commandStreamReconnectAttempt = 0;
  private commandStreamActive = false;
  private clipBadgeResetTimers = new Map<number, ReturnType<typeof setTimeout>>();

  private readonly status: WatchStatus = {
    paired: false,
    serverUrl: DEFAULT_SERVER_URL,
    tokenPrefix: null,
    tokenLabel: null,
    voiceEnabled: false,
    coderpadSyncEnabled: true,
    coderpad: {
      lastSyncAt: null,
      lastError: null,
      padUrl: null,
      activeFile: null,
      syncedFilesCount: 0,
      projectFilesCount: 0,
      totalSyncs: 0,
    },
    openTabsSyncEnabled: true,
    openTabsCount: 0,
    readableTabsCount: 0,
    allSitesGranted: false,
    commandBridgeOnline: false,
    audioTabId: null,
    audioTabTitle: null,
    audioTabUrl: null,
    audioTabs: [],
    micEnabled: false,
    detectQuestions: true,
    detectMicQuestions: false,
    detectedQuestions: [],
    dismissedQuestionCount: 0,
    audioUtteranceCount: 0,
    lastAudioSample: null,
    clipVaults: [],
    defaultClipVaultId: null,
    lastClip: null,
    paTab: null,
    lastError: null,
  };

  constructor(private readonly host: ExtensionRuntimeHost) {}

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }

  private normalizeServerUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '') || DEFAULT_SERVER_URL;
  }

  private syncPrimaryAudioTab(): void {
    const firstAudio = this.status.audioTabs[0];
    this.status.audioTabId = firstAudio ? firstAudio.tabId : null;
    this.status.audioTabTitle = firstAudio ? firstAudio.title : null;
    this.status.audioTabUrl = firstAudio ? firstAudio.url : null;
  }

  private snapshotStatus(): WatchStatus {
    return {
      ...this.status,
      coderpad: { ...this.status.coderpad },
      audioTabs: this.status.audioTabs.map((t) => ({ ...t })),
      detectedQuestions: this.status.detectedQuestions.map((q) => ({ ...q })),
      clipVaults: this.status.clipVaults.map((v) => ({ ...v })),
      lastClip: this.status.lastClip ? { ...this.status.lastClip } : null,
      paTab: this.status.paTab ? { ...this.status.paTab } : null,
    };
  }

  private resolveEffectiveClipVault(explicitVaultId?: string | null): BrowserClipVaultSummary | null {
    const vaults = this.status.clipVaults;
    if (vaults.length === 0) return null;
    if (explicitVaultId) {
      const exact = vaults.find((v) => v.id === explicitVaultId);
      if (exact) return exact;
    }
    if (this.status.defaultClipVaultId) {
      const saved = vaults.find((v) => v.id === this.status.defaultClipVaultId);
      if (saved) return saved;
    }
    return vaults.find((v) => v.knowledgeEnabled) ?? vaults[0] ?? null;
  }

  private notifyClipContextChanged(): void {
    const effective = this.resolveEffectiveClipVault();
    this.host.onClipContextChanged?.(effective ? effective.name : null);
  }

  private broadcastStatus(): void {
    this.syncPrimaryAudioTab();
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

  private async clearPersistedAudioState(): Promise<void> {
    await this.sessionStorageRemove([WATCH_SESSION_STORAGE_KEY]).catch(() => {});
  }

  private async persistAudioState(): Promise<void> {
    if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
      await this.clearPersistedAudioState();
      return;
    }
    const payload: PersistedAudioState = {
      audioTabs: this.status.audioTabs.map((t) => ({
        tabId: t.tabId,
        url: t.url,
        title: t.title,
      })),
      micEnabled: this.status.micEnabled,
      audioUtteranceCount: this.status.audioUtteranceCount,
      audioSeq: this.audioSeq,
    };
    await this.sessionStorageSet({ [WATCH_SESSION_STORAGE_KEY]: payload }).catch(() => {});
  }

  async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    if (!this.hydratePromise) {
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

  private async updateGlobalAndTabBadges(extraTabIds?: Iterable<number>): Promise<void> {
    const anyAudio = this.status.audioTabs.length > 0 || this.status.micEnabled;
    if (anyAudio) {
      await this.host.setBadge(undefined, 'REC', '#dc2626').catch(() => {});
    } else if (this.status.paired && this.status.coderpadSyncEnabled) {
      await this.host.setBadge(undefined, 'ON', '#10b981').catch(() => {});
    } else {
      await this.host.setBadge(undefined, '').catch(() => {});
    }

    const tabsToUpdate = new Set<number>(this.status.audioTabs.map((t) => t.tabId));
    if (extraTabIds) {
      for (const id of extraTabIds) tabsToUpdate.add(id);
    }
    for (const tabId of tabsToUpdate) {
      const isAudio = this.status.audioTabs.some((t) => t.tabId === tabId);
      if (isAudio) {
        await this.host.setBadge(tabId, 'REC', '#dc2626').catch(() => {});
      } else {
        await this.host.setBadge(tabId, '').catch(() => {});
      }
    }
  }

  private async notifyCoderPadTabs(): Promise<void> {
    if (!this.host.queryTabs) return;
    const tabs = await this.host.queryTabs({ url: 'https://app.coderpad.io/*' }).catch(() => []);
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        await this.host
          .sendTabMessage(tab.id, {
            type: 'CODERPAD_PAIRING_UPDATED',
            paired: this.status.paired,
            syncEnabled: this.status.coderpadSyncEnabled,
            questionCount: this.status.detectedQuestions.length,
          })
          .catch(() => {});
      }
    }
  }

  private async notifyCoderPadQuestionCount(): Promise<void> {
    if (!this.host.queryTabs) return;
    const tabs = await this.host.queryTabs({ url: 'https://app.coderpad.io/*' }).catch(() => []);
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        await this.host
          .sendTabMessage(tab.id, {
            type: 'CODERPAD_QUESTIONS_UPDATED',
            questionCount: this.status.detectedQuestions.length,
          })
          .catch(() => {});
      }
    }
  }

  private async reconcileCaptureStateInternal(
    extraClearedBadgeTabIds?: ReadonlySet<number>,
  ): Promise<void> {
    const staleTabs = new Set<number>(extraClearedBadgeTabIds ?? []);
    let stateMutated = false;

    if (!this.paxToken && (this.status.audioTabs.length > 0 || this.status.micEnabled)) {
      for (const t of this.status.audioTabs) staleTabs.add(t.tabId);
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      this.syncPrimaryAudioTab();
      await this.clearPersistedAudioState();
      stateMutated = true;
    }

    const expectsAudio = Boolean(this.paxToken) && (this.status.audioTabs.length > 0 || this.status.micEnabled);
    const hasOffscreenCheck = typeof this.host.hasOffscreenDocument === 'function';
    const offscreenExists = hasOffscreenCheck
      ? await this.host.hasOffscreenDocument!().catch(() => false)
      : null;

    if (!expectsAudio) {
      if (offscreenExists === true) {
        await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
        await this.host.closeOffscreenDocument().catch(() => {});
        stateMutated = true;
      }
    } else if (offscreenExists === false) {
      for (const t of this.status.audioTabs) staleTabs.add(t.tabId);
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      this.syncPrimaryAudioTab();
      await this.clearPersistedAudioState();
      stateMutated = true;
    } else if (offscreenExists === true) {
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
        const persistedIds = new Set<number>(this.status.audioTabs.map((t) => t.tabId));

        for (const liveId of liveTabIds) {
          if (!persistedIds.has(liveId)) {
            await this.host
              .sendOffscreenMessage({ type: 'OFFSCREEN_STOP_TAB_AUDIO', tabId: liveId })
              .catch(() => {});
            staleTabs.add(liveId);
          }
        }
        if (offscreenState.micEnabled && !this.status.micEnabled) {
          await this.host
            .sendOffscreenMessage({ type: 'OFFSCREEN_SET_MIC', enabled: false })
            .catch(() => {});
        }
        const remaining = this.status.audioTabs.filter((t) => liveTabIds.has(t.tabId));
        if (remaining.length !== this.status.audioTabs.length) {
          for (const t of this.status.audioTabs) {
            if (!liveTabIds.has(t.tabId)) staleTabs.add(t.tabId);
          }
          this.status.audioTabs = remaining;
          stateMutated = true;
        }
        if (this.status.micEnabled && !offscreenState.micEnabled) {
          this.status.micEnabled = false;
          stateMutated = true;
        }
        if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
          await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
          await this.host.closeOffscreenDocument().catch(() => {});
          await this.clearPersistedAudioState();
          stateMutated = true;
        } else if (stateMutated) {
          await this.persistAudioState();
        }
      }
    }

    await this.updateGlobalAndTabBadges(staleTabs);
    if (stateMutated || expectsAudio) {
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
      if (typeof stored['coderpadSyncEnabled'] === 'boolean') {
        this.status.coderpadSyncEnabled = stored['coderpadSyncEnabled'];
      }
      if (typeof stored['openTabsSyncEnabled'] === 'boolean') {
        this.status.openTabsSyncEnabled = stored['openTabsSyncEnabled'];
      }
      if (typeof stored['detectQuestions'] === 'boolean') {
        this.status.detectQuestions = stored['detectQuestions'];
      }
      if (typeof stored['detectMicQuestions'] === 'boolean') {
        this.status.detectMicQuestions = stored['detectMicQuestions'];
      }
      if (typeof stored['defaultClipVaultId'] === 'string' && stored['defaultClipVaultId'].trim()) {
        this.status.defaultClipVaultId = stored['defaultClipVaultId'].trim();
      }
    } catch {
      // Storage unavailable
    }

    const clearedUnpairedTabs = new Set<number>();
    try {
      const sessionStored = await this.sessionStorageGet([WATCH_SESSION_STORAGE_KEY]);
      const persisted = parsePersistedAudioState(sessionStored[WATCH_SESSION_STORAGE_KEY]);
      if (persisted && this.paxToken) {
        this.status.audioTabs = persisted.audioTabs;
        this.status.micEnabled = persisted.micEnabled;
        this.status.audioUtteranceCount = persisted.audioUtteranceCount;
        this.audioSeq = persisted.audioSeq;
        this.syncPrimaryAudioTab();
      } else if (persisted && !this.paxToken) {
        for (const t of persisted.audioTabs) clearedUnpairedTabs.add(t.tabId);
        await this.clearPersistedAudioState();
      }
    } catch {
      // Session storage unavailable
    }

    await this.reconcileCaptureStateInternal(clearedUnpairedTabs);
    if (this.paxToken && this.status.paired) {
      void this.fetchConfig().catch(() => {});
    }
    if (this.paxToken && this.status.paired && this.status.openTabsSyncEnabled) {
      this.ensureCommandStream();
      void this.syncOpenTabs(true).catch(() => {});
    }
  }

  async detectPaTab(): Promise<DetectedPaTabInfo | null> {
    if (!this.host.queryTabs || !this.status.serverUrl) return null;
    let originPattern: string;
    try {
      originPattern = `${new URL(this.status.serverUrl).origin}/*`;
    } catch {
      return null;
    }
    const tabs = await this.host.queryTabs({ url: originPattern }).catch(() => []);
    const candidates: Array<{
      tabId: number;
      url: string;
      title: string;
      pageKind: DetectedPaTabInfo['pageKind'];
      active: boolean;
      windowId: number | undefined;
    }> = [];
    for (const t of tabs) {
      if (typeof t.id !== 'number' || typeof t.url !== 'string') continue;
      candidates.push({
        tabId: t.id,
        url: t.url,
        title: t.title || 'PocketAgent',
        pageKind: classifyPaPageKind(t.url),
        active: Boolean(t.active),
        windowId: t.windowId,
      });
    }
    if (candidates.length === 0) {
      this.status.paTab = null;
      return null;
    }
    // Prefer an open Notes tab, then Planner chat, then active tab, then first tab.
    candidates.sort((a, b) => {
      const rank = (k: DetectedPaTabInfo['pageKind']): number =>
        k === 'notes' ? 0 : k === 'planner' ? 1 : k === 'session' ? 2 : 3;
      const dr = rank(a.pageKind) - rank(b.pageKind);
      if (dr !== 0) return dr;
      if (a.active !== b.active) return a.active ? -1 : 1;
      return 0;
    });
    const best = candidates[0]!;
    this.status.paTab = {
      tabId: best.tabId,
      url: best.url,
      title: best.title,
      pageKind: best.pageKind,
    };
    return this.status.paTab;
  }

  async focusPaTab(): Promise<{ ok: boolean; tabId?: number }> {
    await this.ensureHydrated();
    const detected = await this.detectPaTab();
    if (detected && this.host.focusTab) {
      const tabs = this.host.queryTabs
        ? await this.host.queryTabs({ url: `${new URL(this.status.serverUrl).origin}/*` }).catch(() => [])
        : [];
      const match = tabs.find((t) => t.id === detected.tabId);
      await this.host.focusTab(detected.tabId, match?.windowId).catch(() => {});
      return { ok: true, tabId: detected.tabId };
    }
    if (this.host.openTab && this.status.serverUrl) {
      await this.host.openTab(`${this.status.serverUrl}/`).catch(() => {});
      return { ok: true };
    }
    return { ok: false };
  }

  async getStatus(): Promise<WatchStatus> {
    await this.ensureHydrated();
    await this.detectPaTab().catch(() => null);
    this.syncPrimaryAudioTab();
    return this.snapshotStatus();
  }

  private async teardownForRevocation(reason?: string): Promise<void> {
    this.stopCommandStream();
    if (this.tabSyncTimer) {
      clearTimeout(this.tabSyncTimer);
      this.tabSyncTimer = null;
    }
    this.lastTabSyncFingerprint = '';
    const audioTabIds = this.status.audioTabs.map((t) => t.tabId);
    this.paxToken = null;
    this.status.paired = false;
    this.status.tokenPrefix = null;
    this.status.tokenLabel = null;
    this.status.openTabsCount = 0;
    this.status.readableTabsCount = 0;
    this.status.commandBridgeOnline = false;
    this.status.audioTabs = [];
    this.status.micEnabled = false;
    this.status.detectedQuestions = [];
    this.status.dismissedQuestionCount = 0;
    this.status.clipVaults = [];
    this.status.lastClip = null;
    this.status.coderpad = {
      lastSyncAt: null,
      lastError: null,
      padUrl: null,
      activeFile: null,
      syncedFilesCount: 0,
      projectFilesCount: 0,
      totalSyncs: 0,
    };
    this.status.lastError = reason ?? null;
    this.syncPrimaryAudioTab();

    await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
    await this.host.closeOffscreenDocument().catch(() => {});
    await this.host.storageRemove(['paxToken', 'tokenPrefix', 'tokenLabel']).catch(() => {});
    await this.clearPersistedAudioState();
    await this.updateGlobalAndTabBadges(audioTabIds);
    await this.notifyCoderPadTabs();
    this.notifyClipContextChanged();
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

    await this.updateGlobalAndTabBadges();
    await this.notifyCoderPadTabs();
    await this.detectPaTab().catch(() => null);
    void this.fetchConfig().catch(() => {});
    if (this.status.openTabsSyncEnabled) {
      this.ensureCommandStream();
      void this.syncOpenTabs(true).catch(() => {});
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async unpairExtension(): Promise<{ ok: true }> {
    await this.stopTabAudio();
    await this.teardownForRevocation();
    return { ok: true };
  }

  async fetchConfig(): Promise<ExtensionConfigPayload> {
    const res = await this.apiFetch('/api/page-watch/config', { method: 'GET' });
    if (!res.ok) {
      return { ok: false, error: res.errorMessage ?? 'Could not load Browser Context configuration.' };
    }
    const parsed = BrowserContextConfigResponse.safeParse(res.json);
    if (!parsed.success) {
      return { ok: false, error: 'Invalid configuration payload from server.' };
    }
    this.status.voiceEnabled = parsed.data.voiceEnabled;
    if (parsed.data.coderpad) {
      this.status.coderpad = {
        lastSyncAt: parsed.data.coderpad.updatedAt,
        lastError: null,
        padUrl: parsed.data.coderpad.padUrl,
        activeFile: parsed.data.coderpad.activeFile,
        syncedFilesCount: parsed.data.coderpad.filesCount,
        projectFilesCount: parsed.data.coderpad.projectFilesCount,
        totalSyncs: parsed.data.coderpad.totalSyncs,
      };
    }
    this.status.detectedQuestions = parsed.data.questions;
    this.status.clipVaults = parsed.data.vaults ?? [];
    if (
      this.status.defaultClipVaultId &&
      this.status.clipVaults.length > 0 &&
      !this.status.clipVaults.some((v) => v.id === this.status.defaultClipVaultId)
    ) {
      this.status.defaultClipVaultId = null;
      await this.host.storageRemove(['defaultClipVaultId']).catch(() => {});
    }
    this.notifyClipContextChanged();
    await this.notifyCoderPadQuestionCount();
    this.broadcastStatus();
    return {
      ok: true,
      voiceEnabled: parsed.data.voiceEnabled,
      coderpad: parsed.data.coderpad,
      questions: parsed.data.questions,
      vaults: this.status.clipVaults,
    };
  }

  async setDefaultClipVault(
    vaultId: string | null,
  ): Promise<{ ok: true; defaultClipVaultId: string | null }> {
    await this.ensureHydrated();
    const cleaned = vaultId && vaultId.trim() ? vaultId.trim() : null;
    this.status.defaultClipVaultId = cleaned;
    if (cleaned) {
      await this.host.storageSet({ defaultClipVaultId: cleaned }).catch(() => {});
    } else {
      await this.host.storageRemove(['defaultClipVaultId']).catch(() => {});
    }
    this.notifyClipContextChanged();
    this.broadcastStatus();
    return { ok: true, defaultClipVaultId: this.status.defaultClipVaultId };
  }

  private async flashClipBadge(
    tabId: number | undefined,
    text: string,
    color: string,
  ): Promise<void> {
    await this.host.setBadge(tabId, text, color).catch(() => {});
    if (tabId === undefined) return;
    const prev = this.clipBadgeResetTimers.get(tabId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.clipBadgeResetTimers.delete(tabId);
      const isRecordingTab = this.status.audioTabs.some((t) => t.tabId === tabId);
      if (isRecordingTab) {
        void this.host.setBadge(tabId, 'REC', '#dc2626').catch(() => {});
      } else {
        void this.host.setBadge(tabId, '').catch(() => {});
      }
    }, 3_000);
    this.clipBadgeResetTimers.set(tabId, timer);
  }

  private async openClippedNoteInPa(
    vaultId: string,
    notePath: string,
    ingest: boolean,
  ): Promise<void> {
    const base = this.normalizeServerUrl(this.status.serverUrl);
    if (!base) return;
    const suffix = ingest ? '?ingest=1' : '';
    const hash = `#/notes/${encodeURIComponent(vaultId)}/${encodeURIComponent(notePath)}${suffix}`;
    const detected = await this.detectPaTab().catch(() => null);
    if (detected && this.host.updateTabUrl) {
      let targetUrl = `${base}/${hash}`;
      try {
        const parsed = new URL(detected.url);
        const hostPrefix = /^#\/h\/([^/?]+)(?=\/|$)/.exec(parsed.hash || '');
        if (hostPrefix?.[1]) {
          targetUrl = `${parsed.origin}/#/h/${encodeURIComponent(decodeURIComponent(hostPrefix[1]))}/${hash.slice(2)}`;
        } else {
          targetUrl = `${parsed.origin}/${hash}`;
        }
      } catch {
        // Fall back to base URL.
      }
      const tabs = this.host.queryTabs
        ? await this.host.queryTabs({ url: `${new URL(base).origin}/*` }).catch(() => [])
        : [];
      const match = tabs.find((t) => t.id === detected.tabId);
      await this.host.updateTabUrl(detected.tabId, targetUrl, match?.windowId).catch(() => {});
      return;
    }
    if (this.host.openTab) {
      await this.host.openTab(`${base}/${hash}`).catch(() => {});
    }
  }

  async clipFromBrowser(opts: {
    mode?: BrowserClipMode;
    tabId?: number;
    pageUrl?: string;
    linkUrl?: string;
    selectionText?: string;
    vaultId?: string | null;
    openAndIngest?: boolean;
  }): Promise<{
    ok: boolean;
    clip?: ExtensionLastClipInfo;
    error?: string;
  }> {
    await this.ensureHydrated();
    const mode: BrowserClipMode = opts.mode ?? 'page';
    const activeTab =
      opts.tabId !== undefined
        ? await this.host.queryActiveTab(opts.tabId).catch(() => null)
        : await this.host.queryActiveTab().catch(() => null);
    const targetTabId = opts.tabId ?? activeTab?.id;

    if (!this.paxToken || !this.status.paired) {
      const error = 'Extension is not paired with PocketAgent.';
      this.status.lastError = error;
      await this.flashClipBadge(targetTabId, 'PAIR', '#d97706');
      this.broadcastStatus();
      return { ok: false, error };
    }

    const rawUrl = ((mode === 'link' ? opts.linkUrl : opts.pageUrl || activeTab?.url) ?? '').trim();
    if (!rawUrl || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) {
      const error = 'Only http:// and https:// pages or links can be clipped.';
      this.status.lastError = error;
      await this.flashClipBadge(targetTabId, 'ERR', '#dc2626');
      this.broadcastStatus();
      return { ok: false, error };
    }

    const isPdfOrArxiv = (() => {
      try {
        const u = new URL(rawUrl);
        return (
          u.hostname === 'arxiv.org' ||
          u.hostname === 'www.arxiv.org' ||
          u.hostname === 'export.arxiv.org' ||
          u.pathname.toLowerCase().endsWith('.pdf')
        );
      } catch {
        return false;
      }
    })();

    let extractedTitle = activeTab?.title?.trim() || undefined;
    let extractedContent: string | undefined;
    let extractedSelection = opts.selectionText?.trim() || undefined;
    let extractedSiteName: string | undefined;
    let extractedByline: string | undefined;

    if (
      mode !== 'link' &&
      !isPdfOrArxiv &&
      targetTabId !== undefined &&
      this.host.readTabContent
    ) {
      const readRes = await this.host
        .readTabContent(targetTabId, MAX_TAB_READ_CHARS)
        .catch(() => null);
      if (readRes?.ok) {
        if (readRes.title?.trim()) extractedTitle = readRes.title.trim();
        if (readRes.siteName?.trim()) extractedSiteName = readRes.siteName.trim();
        if (readRes.byline?.trim()) extractedByline = readRes.byline.trim();
        if (mode === 'selection') {
          if (!extractedSelection && readRes.selection?.trim()) {
            extractedSelection = readRes.selection.trim();
          }
        } else if (readRes.content?.trim()) {
          extractedContent = readRes.content.trim();
        }
      }
    }

    if (mode === 'selection' && !extractedSelection) {
      const error = 'No selected text found on this page.';
      this.status.lastError = error;
      await this.flashClipBadge(targetTabId, 'ERR', '#dc2626');
      this.broadcastStatus();
      return { ok: false, error };
    }

    const effectiveVault = this.resolveEffectiveClipVault(opts.vaultId);
    const targetVaultId = opts.vaultId?.trim() || effectiveVault?.id || undefined;

    const payload: Record<string, unknown> = {
      url: rawUrl,
      mode,
      ...(targetVaultId ? { vaultId: targetVaultId } : {}),
      ...(extractedTitle ? { title: extractedTitle } : {}),
      ...(extractedContent ? { content: extractedContent } : {}),
      ...(extractedSelection ? { selection: extractedSelection } : {}),
      ...(extractedSiteName ? { siteName: extractedSiteName } : {}),
      ...(extractedByline ? { byline: extractedByline } : {}),
    };

    const res = await this.apiFetch('/api/page-watch/clip', {
      method: 'POST',
      body: payload,
    });
    if (!res.ok) {
      const error = res.errorMessage ?? 'Could not clip page to PocketAgent vault.';
      this.status.lastError = error;
      await this.flashClipBadge(targetTabId, 'ERR', '#dc2626');
      this.broadcastStatus();
      return { ok: false, error };
    }

    const parsed = BrowserClipResponse.safeParse(res.json);
    if (!parsed.success) {
      const error = 'Server returned an unexpected clip response.';
      this.status.lastError = error;
      await this.flashClipBadge(targetTabId, 'ERR', '#dc2626');
      this.broadcastStatus();
      return { ok: false, error };
    }

    const clip: ExtensionLastClipInfo = {
      vaultId: parsed.data.vaultId,
      vaultName: parsed.data.vaultName,
      path: parsed.data.path,
      title: parsed.data.title,
      deduplicated: parsed.data.deduplicated,
      wordCount: parsed.data.wordCount,
      clippedAt: this.now(),
    };
    this.status.lastClip = clip;
    this.status.lastError = null;
    await this.flashClipBadge(
      targetTabId,
      clip.deduplicated ? 'DUP' : 'OK',
      clip.deduplicated ? '#2563eb' : '#16a34a',
    );
    this.broadcastStatus();

    if (opts.openAndIngest) {
      await this.openClippedNoteInPa(clip.vaultId, clip.path, true);
    }

    return { ok: true, clip };
  }

  // ---- CoderPad sync -------------------------------------------------------

  async setCoderPadSyncEnabled(enabled: boolean): Promise<{ ok: true; enabled: boolean }> {
    await this.ensureHydrated();
    this.status.coderpadSyncEnabled = enabled;
    await this.host.storageSet({ coderpadSyncEnabled: enabled }).catch(() => {});
    await this.updateGlobalAndTabBadges();
    await this.notifyCoderPadTabs();
    this.broadcastStatus();
    return { ok: true, enabled };
  }

  async syncCoderPadSnapshot(payload: CoderPadSyncPayload): Promise<{
    ok: boolean;
    unpaired?: boolean;
    needsFullSync?: boolean;
    error?: string;
  }> {
    await this.ensureHydrated();
    if (!this.paxToken || !this.status.paired) {
      return { ok: false, unpaired: true };
    }
    if (!this.status.coderpadSyncEnabled) {
      return { ok: false, error: 'CoderPad sync is paused.' };
    }

    const res = await this.apiFetch('/api/page-watch/coderpad/sync', {
      method: 'POST',
      body: payload,
    });
    if (!res.ok) {
      if (!this.status.paired) {
        return { ok: false, unpaired: true, error: res.errorMessage };
      }
      const errMsg =
        res.status === 404
          ? 'Server returned 404 for CoderPad sync — update and restart your PocketAgent server to the latest build.'
          : (res.errorMessage ?? 'CoderPad sync failed.');
      this.status.coderpad.lastError = errMsg;
      this.broadcastStatus();
      return { ok: false, error: errMsg };
    }

    const parsed = CoderPadSyncResponse.safeParse(res.json);
    if (!parsed.success) {
      this.status.coderpad.lastError = 'Server returned an unexpected CoderPad sync response.';
      this.broadcastStatus();
      return { ok: false, error: this.status.coderpad.lastError };
    }

    this.status.coderpad = {
      lastSyncAt: parsed.data.lastSyncAt,
      lastError: null,
      padUrl: payload.pad_url ?? this.status.coderpad.padUrl,
      activeFile: parsed.data.activeFile ?? payload.active_file ?? this.status.coderpad.activeFile,
      syncedFilesCount: parsed.data.syncedFilesCount,
      projectFilesCount: parsed.data.projectFilesCount,
      totalSyncs: parsed.data.totalSyncs,
    };
    this.broadcastStatus();
    return {
      ok: true,
      ...(parsed.data.needsFullSync ? { needsFullSync: true } : {}),
    };
  }

  async clearCoderPadSnapshots(): Promise<{ ok: boolean; error?: string }> {
    const res = await this.apiFetch('/api/page-watch/coderpad', { method: 'DELETE' });
    if (!res.ok && res.status !== 204) {
      return { ok: false, error: res.errorMessage ?? 'Could not clear CoderPad snapshot.' };
    }
    this.status.coderpad = {
      lastSyncAt: null,
      lastError: null,
      padUrl: null,
      activeFile: null,
      syncedFilesCount: 0,
      projectFilesCount: 0,
      totalSyncs: 0,
    };
    this.broadcastStatus();
    return { ok: true };
  }

  async forceSyncCoderPadTabs(): Promise<{ ok: boolean; tabCount: number }> {
    await this.ensureHydrated();
    if (!this.host.queryTabs) return { ok: true, tabCount: 0 };
    const tabs = await this.host.queryTabs({ url: 'https://app.coderpad.io/*' }).catch(() => []);
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        await this.host.sendTabMessage(tab.id, { type: 'CODERPAD_FORCE_SYNC' }).catch(() => {});
      }
    }
    return { ok: true, tabCount: tabs.length };
  }

  async scanCoderPadProjectFiles(): Promise<{
    ok: boolean;
    scannedCount?: number;
    totalFiles?: number;
    error?: string;
  }> {
    await this.ensureHydrated();
    if (!this.host.queryTabs) {
      return { ok: false, error: 'Tab querying unavailable.' };
    }
    const tabs = await this.host.queryTabs({ url: 'https://app.coderpad.io/*' }).catch(() => []);
    if (tabs.length === 0) {
      return { ok: false, error: 'No open coderpad.io tab found.' };
    }
    let scannedCount = 0;
    let totalFiles = 0;
    let anyOk = false;
    let lastErr: string | null = null;
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        const resp = await this.host.sendTabMessage<{
          ok?: boolean;
          scannedCount?: number;
          totalFiles?: number;
          error?: string;
        }>(tab.id, { type: 'CODERPAD_SCAN_PROJECT_FILES' });
        if (resp?.ok) {
          anyOk = true;
          scannedCount += resp.scannedCount ?? 0;
          totalFiles = Math.max(totalFiles, resp.totalFiles ?? 0);
        } else if (resp?.error) {
          lastErr = resp.error;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }
    if (anyOk) {
      return { ok: true, scannedCount, totalFiles };
    }
    return {
      ok: false,
      error: lastErr || 'Could not scan CoderPad tab (refresh the pad tab once and retry).',
    };
  }

  // ---- Audio capture & question detection ----------------------------------

  async setDetectQuestions(
    enabled: boolean,
    includeMic?: boolean,
  ): Promise<{ ok: true; detectQuestions: boolean; detectMicQuestions: boolean }> {
    await this.ensureHydrated();
    this.status.detectQuestions = enabled;
    if (includeMic !== undefined) {
      this.status.detectMicQuestions = includeMic;
    }
    await this.host
      .storageSet({
        detectQuestions: this.status.detectQuestions,
        detectMicQuestions: this.status.detectMicQuestions,
      })
      .catch(() => {});
    this.broadcastStatus();
    return {
      ok: true,
      detectQuestions: this.status.detectQuestions,
      detectMicQuestions: this.status.detectMicQuestions,
    };
  }

  async refreshQuestions(): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.paxToken) return { ok: true };
    const res = await this.apiFetch('/api/page-watch/questions', { method: 'GET' });
    if (!res.ok) return { ok: false, error: res.errorMessage };
    const parsed = BrowserContextQuestionListResponse.safeParse(res.json);
    if (!parsed.success) return { ok: false, error: 'Invalid questions payload.' };
    this.status.detectedQuestions = parsed.data.questions;
    this.status.dismissedQuestionCount = parsed.data.dismissedCount;
    await this.notifyCoderPadQuestionCount();
    this.broadcastStatus();
    return { ok: true };
  }

  async dismissQuestion(questionId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.paxToken) return { ok: false, error: 'Extension is not paired.' };
    const res = await this.apiFetch(
      `/api/page-watch/questions/${encodeURIComponent(questionId)}/dismiss`,
      { method: 'POST', body: {} },
    );
    if (!res.ok && res.status !== 404) {
      return { ok: false, error: res.errorMessage ?? 'Could not dismiss question.' };
    }
    this.status.detectedQuestions = this.status.detectedQuestions.filter((q) => q.id !== questionId);
    this.status.dismissedQuestionCount++;
    await this.notifyCoderPadQuestionCount();
    this.broadcastStatus();
    return { ok: true };
  }

  async answerQuestionInPa(questionId: string): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.paxToken) return { ok: false, error: 'Extension is not paired.' };
    await this.focusPaTab();
    const res = await this.apiFetch(
      `/api/page-watch/questions/${encodeURIComponent(questionId)}/focus-answer`,
      { method: 'POST', body: {} },
    );
    if (!res.ok) {
      return { ok: false, error: res.errorMessage ?? 'Could not send question to PocketAgent.' };
    }
    return { ok: true };
  }

  private mergeDetectedQuestions(incoming: readonly DetectedBrowserQuestion[]): void {
    if (incoming.length === 0) return;
    const byId = new Map<string, DetectedBrowserQuestion>();
    for (const q of this.status.detectedQuestions) byId.set(q.id, q);
    for (const q of incoming) byId.set(q.id, q);
    this.status.detectedQuestions = [...byId.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 20);
  }

  async startTabAudio(opts: {
    tabId?: number;
    includeMic?: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    await this.ensureHydrated();
    if (!this.paxToken) {
      return { ok: false, error: 'Pair the extension with PocketAgent first.' };
    }
    const tab = await this.host.queryActiveTab(opts.tabId);
    if (!tab?.id) return { ok: false, error: 'No active tab for audio capture.' };

    let streamId: string;
    try {
      streamId = await this.host.getTabCaptureStreamId(tab.id);
    } catch (err) {
      const message = formatTabAudioCaptureError(err, tab.url);
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, error: message };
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
      this.syncPrimaryAudioTab();
      await this.persistAudioState();
      await this.updateGlobalAndTabBadges([tab.id]);
      this.broadcastStatus();
      return { ok: true };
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
      await this.persistAudioState();
      await this.updateGlobalAndTabBadges();
      this.broadcastStatus();
      return { ok: true, micEnabled: false };
    }

    if (!this.paxToken) {
      return { ok: false, micEnabled: false, error: 'Pair the extension with PocketAgent first.' };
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
      await this.persistAudioState();
      await this.updateGlobalAndTabBadges();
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
        this.syncPrimaryAudioTab();
        await this.persistAudioState();
        await this.updateGlobalAndTabBadges([explicitTabId]);
        this.broadcastStatus();
        return { ok: true };
      }
    }

    const prevAudioTabIds = this.status.audioTabs.map((t) => t.tabId);
    await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
    await this.host.closeOffscreenDocument().catch(() => {});
    this.status.audioTabs = [];
    this.status.micEnabled = false;
    this.syncPrimaryAudioTab();
    await this.clearPersistedAudioState();
    await this.updateGlobalAndTabBadges(prevAudioTabIds);
    this.broadcastStatus();
    return { ok: true };
  }

  async handleOffscreenTrackEnded(source: 'tab-audio' | 'mic', tabId?: number): Promise<void> {
    await this.ensureHydrated();
    const clearedTabs: number[] = [];
    if (source === 'tab-audio') {
      const removedIds =
        tabId !== undefined
          ? this.status.audioTabs.filter((t) => t.tabId === tabId).map((t) => t.tabId)
          : this.status.audioTabs.map((t) => t.tabId);
      clearedTabs.push(...removedIds);
      this.status.audioTabs =
        tabId !== undefined ? this.status.audioTabs.filter((t) => t.tabId !== tabId) : [];
      if (this.status.audioTabs.length === 0 && !this.status.micEnabled) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      this.syncPrimaryAudioTab();
    } else {
      this.status.micEnabled = false;
      if (this.status.audioTabs.length === 0) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
    }
    await this.persistAudioState();
    await this.updateGlobalAndTabBadges(clearedTabs);
    this.broadcastStatus();
  }

  async handleAudioUtterance(
    utterance: OffscreenAudioUtterancePayload,
  ): Promise<{ ok: boolean; stopCapture?: boolean }> {
    await this.ensureHydrated();
    if (!this.paxToken) {
      const staleTabs = new Set<number>(this.status.audioTabs.map((t) => t.tabId));
      if (utterance.tabId !== undefined) staleTabs.add(utterance.tabId);
      this.status.audioTabs = [];
      this.status.micEnabled = false;
      this.syncPrimaryAudioTab();
      await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
      await this.host.closeOffscreenDocument().catch(() => {});
      await this.clearPersistedAudioState();
      await this.updateGlobalAndTabBadges(staleTabs);
      this.broadcastStatus();
      return { ok: false, stopCapture: true };
    }

    const seq = this.audioSeq++;
    const audioTab =
      (utterance.tabId !== undefined
        ? this.status.audioTabs.find((t) => t.tabId === utterance.tabId)
        : null) ??
      this.status.audioTabs[0] ??
      null;
    const tabId = utterance.tabId ?? audioTab?.tabId ?? 0;
    const url = audioTab?.url ?? '';
    const title = audioTab?.title ?? undefined;
    const detectQuestions =
      this.status.detectQuestions &&
      (utterance.source === 'tab-audio' || this.status.detectMicQuestions);

    const res = await this.apiFetch('/api/page-watch/audio', {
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
        detectQuestions,
      },
    });

    const endOfSpeechToTranscriptMs = Math.max(0, Math.round(this.now() - utterance.speechEndedAtMs));

    if (!res.ok) {
      if (this.status.paired) {
        this.status.lastError = res.errorMessage ?? 'Audio transcription failed.';
        this.broadcastStatus();
      }
      return { ok: false };
    }

    const parsed = BrowserContextAudioUploadResponse.safeParse(res.json);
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
    if (parsed.data.detectedQuestions.length > 0) {
      this.mergeDetectedQuestions(parsed.data.detectedQuestions);
      await this.notifyCoderPadQuestionCount();
    }
    this.status.lastError = null;
    await this.persistAudioState();
    this.broadcastStatus();
    return { ok: true };
  }

  async handleTabActivated(tabId: number): Promise<void> {
    await this.ensureHydrated();
    this.tabLastActiveAt.set(tabId, this.now());
    if (this.paxToken && this.status.paired && this.status.openTabsSyncEnabled) {
      this.ensureCommandStream();
      this.scheduleOpenTabsSync(250);
    }
  }

  async handleTabCreated(tab?: TabSummary): Promise<void> {
    await this.ensureHydrated();
    if (tab?.id !== undefined) {
      this.tabLastActiveAt.set(tab.id, this.now());
    }
    if (this.paxToken && this.status.paired && this.status.openTabsSyncEnabled) {
      this.ensureCommandStream();
      this.scheduleOpenTabsSync(400);
    }
  }

  async handleTabUpdated(
    tabId: number,
    changeInfo: TabUpdateInfo,
    tab?: TabSummary,
  ): Promise<void> {
    await this.ensureHydrated();
    if (
      this.paxToken &&
      this.status.paired &&
      this.status.openTabsSyncEnabled &&
      (changeInfo.status === 'complete' ||
        changeInfo.url !== undefined ||
        changeInfo.title !== undefined ||
        changeInfo.audible !== undefined)
    ) {
      this.ensureCommandStream();
      this.scheduleOpenTabsSync(450);
    }

    const audioTab = this.status.audioTabs.find((t) => t.tabId === tabId);
    if (!audioTab) return;

    const nextUrl = changeInfo.url ?? tab?.url;
    const nextTitle = changeInfo.title ?? tab?.title;
    let changed = false;
    if (typeof nextUrl === 'string' && nextUrl !== audioTab.url) {
      audioTab.url = nextUrl;
      changed = true;
    }
    if (typeof nextTitle === 'string' && nextTitle !== audioTab.title) {
      audioTab.title = nextTitle;
      changed = true;
    }
    if (changeInfo.status === 'complete') {
      await this.updateGlobalAndTabBadges([tabId]);
    }
    if (changed) {
      this.syncPrimaryAudioTab();
      await this.persistAudioState();
      this.broadcastStatus();
    }
  }

  async handleTabRemoved(tabId: number): Promise<void> {
    await this.ensureHydrated();
    this.tabLastActiveAt.delete(tabId);
    if (this.paxToken && this.status.paired && this.status.openTabsSyncEnabled) {
      this.scheduleOpenTabsSync(300);
    }
    const matchesAudio = this.status.audioTabs.some((t) => t.tabId === tabId);
    if (!matchesAudio) return;
    await this.stopTabAudio(tabId);
  }

  // ---- Open browser tabs directory & on-demand read command bridge ----------

  async setOpenTabsSyncEnabled(enabled: boolean): Promise<{ ok: true; enabled: boolean }> {
    await this.ensureHydrated();
    this.status.openTabsSyncEnabled = enabled;
    await this.host.storageSet({ openTabsSyncEnabled: enabled }).catch(() => {});
    if (enabled && this.paxToken && this.status.paired) {
      this.ensureCommandStream();
      await this.syncOpenTabs(true);
    } else {
      this.stopCommandStream();
      this.status.openTabsCount = 0;
      this.status.readableTabsCount = 0;
      this.lastTabSyncFingerprint = '';
      if (this.paxToken && this.status.paired) {
        await this.apiFetch('/api/page-watch/tabs/sync', {
          method: 'POST',
          body: { tabs: [], allSitesGranted: this.status.allSitesGranted },
        }).catch(() => {});
      }
    }
    this.broadcastStatus();
    return { ok: true, enabled };
  }

  scheduleOpenTabsSync(delayMs = 400): void {
    if (!this.paxToken || !this.status.paired || !this.status.openTabsSyncEnabled) return;
    if (this.tabSyncTimer) clearTimeout(this.tabSyncTimer);
    this.tabSyncTimer = setTimeout(() => {
      this.tabSyncTimer = null;
      void this.syncOpenTabs(false).catch(() => {});
    }, delayMs);
  }

  async syncOpenTabs(force = false): Promise<{ ok: boolean; tabCount: number; readableCount: number }> {
    await this.ensureHydrated();
    if (!this.paxToken || !this.status.paired || !this.status.openTabsSyncEnabled) {
      return { ok: false, tabCount: 0, readableCount: 0 };
    }
    if (!this.host.queryTabs) {
      return { ok: false, tabCount: 0, readableCount: 0 };
    }

    const allSitesGranted = this.host.hasOriginPermission
      ? await this.host.hasOriginPermission('https://*/*').catch(() => false)
      : false;
    this.status.allSitesGranted = allSitesGranted;

    let serverOrigin: string | null = null;
    try {
      serverOrigin = new URL(this.status.serverUrl).origin;
    } catch {
      serverOrigin = null;
    }

    const rawTabs = await this.host.queryTabs({}).catch(() => [] as TabSummary[]);
    const now = this.now();
    const summaries: OpenBrowserTabSummary[] = [];

    for (const tab of rawTabs) {
      if (typeof tab.id !== 'number' || typeof tab.url !== 'string') continue;
      let parsed: URL;
      try {
        parsed = new URL(tab.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      // Exclude PocketAgent's own tabs so the tab list stays focused on external pages.
      if (serverOrigin && parsed.origin === serverOrigin) continue;

      const host = parsed.hostname.toLowerCase();
      const kind = host === 'app.coderpad.io' ? 'coderpad' : 'web';
      let readable = kind === 'coderpad' || allSitesGranted;
      if (!readable && this.host.hasOriginPermission) {
        readable = await this.host.hasOriginPermission(`${parsed.origin}/*`).catch(() => false);
      }
      if (tab.active) {
        this.tabLastActiveAt.set(tab.id, now);
      }
      const cleanUrl = `${parsed.origin}${parsed.pathname}`.slice(0, 2048);
      summaries.push({
        tabId: tab.id,
        ...(typeof tab.windowId === 'number' ? { windowId: tab.windowId } : {}),
        title: (tab.title ?? host).trim().slice(0, 300) || host,
        url: cleanUrl,
        active: Boolean(tab.active),
        audible: Boolean(tab.audible),
        kind,
        readable,
        lastActiveAt: this.tabLastActiveAt.get(tab.id) ?? now,
      });
      if (summaries.length >= 150) break;
    }

    const readableCount = summaries.filter((t) => t.readable).length;
    this.status.openTabsCount = summaries.length;
    this.status.readableTabsCount = readableCount;

    const fingerprint = JSON.stringify({
      allSitesGranted,
      tabs: summaries.map((t) => [t.tabId, t.title, t.url, t.active, t.audible, t.kind, t.readable]),
    });
    if (!force && fingerprint === this.lastTabSyncFingerprint) {
      return { ok: true, tabCount: summaries.length, readableCount };
    }

    const res = await this.apiFetch('/api/page-watch/tabs/sync', {
      method: 'POST',
      body: { tabs: summaries, allSitesGranted, syncedAt: now },
    });
    if (!res.ok) {
      this.broadcastStatus();
      return { ok: false, tabCount: summaries.length, readableCount };
    }
    const parsed = BrowserTabsSyncResponse.safeParse(res.json);
    if (parsed.success) {
      this.lastTabSyncFingerprint = fingerprint;
      this.status.openTabsCount = parsed.data.tabCount;
      this.status.readableTabsCount = parsed.data.readableCount;
    }
    this.broadcastStatus();
    return { ok: true, tabCount: this.status.openTabsCount, readableCount: this.status.readableTabsCount };
  }

  async handleKeepaliveAlarm(): Promise<void> {
    await this.ensureHydrated();
    if (!this.paxToken || !this.status.paired || !this.status.openTabsSyncEnabled) return;
    this.ensureCommandStream();
    await this.syncOpenTabs(false);
  }

  ensureCommandStream(): void {
    if (!this.paxToken || !this.status.paired || !this.status.openTabsSyncEnabled) return;
    if (!this.host.readTabContent) return;
    if (this.commandStreamActive) return;

    if (this.commandStreamReconnectTimer) {
      clearTimeout(this.commandStreamReconnectTimer);
      this.commandStreamReconnectTimer = null;
    }
    this.commandStreamActive = true;
    const ac = new AbortController();
    this.commandStreamAbort = ac;
    void this.runCommandStreamLoop(ac);
  }

  stopCommandStream(): void {
    this.commandStreamActive = false;
    if (this.commandStreamReconnectTimer) {
      clearTimeout(this.commandStreamReconnectTimer);
      this.commandStreamReconnectTimer = null;
    }
    if (this.commandStreamAbort) {
      this.commandStreamAbort.abort();
      this.commandStreamAbort = null;
    }
    if (this.status.commandBridgeOnline) {
      this.status.commandBridgeOnline = false;
      this.broadcastStatus();
    }
  }

  private scheduleCommandStreamReconnect(delayMs: number): void {
    if (!this.paxToken || !this.status.paired || !this.status.openTabsSyncEnabled) return;
    if (this.commandStreamReconnectTimer) clearTimeout(this.commandStreamReconnectTimer);
    this.commandStreamReconnectTimer = setTimeout(() => {
      this.commandStreamReconnectTimer = null;
      this.ensureCommandStream();
    }, delayMs);
  }

  private async runCommandStreamLoop(ac: AbortController): Promise<void> {
    const token = this.paxToken;
    if (!token) {
      this.commandStreamActive = false;
      return;
    }
    const url = `${this.normalizeServerUrl(this.status.serverUrl)}/api/page-watch/commands`;
    let immediateReconnect = false;
    let shouldReconnect = true;

    try {
      const res = await this.host.fetch(url, {
        method: 'GET',
        mode: 'cors',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'text/event-stream',
        },
        signal: ac.signal,
      });

      if (res.status === 401) {
        shouldReconnect = false;
        await this.teardownForRevocation(
          'Extension token was revoked or rejected — capture stopped. Pair again in Settings.',
        );
        return;
      }

      const contentType = res.headers.get('content-type') || '';
      if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
        if (res.status === 404 || !contentType.includes('text/event-stream')) {
          shouldReconnect = false;
        }
        return;
      }

      this.commandStreamReconnectAttempt = 0;
      if (!this.status.commandBridgeOnline) {
        this.status.commandBridgeOnline = true;
        this.broadcastStatus();
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let boundary = buf.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buf.slice(0, boundary).trim();
          buf = buf.slice(boundary + 2);
          if (frame && !frame.startsWith(':')) {
            const dataLine = frame
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim())
              .join('\n');
            if (dataLine) {
              try {
                const parsed = ExtensionCommandEvent.safeParse(JSON.parse(dataLine));
                if (parsed.success) {
                  if (parsed.data.kind === 'reconnect') {
                    immediateReconnect = true;
                  } else if (parsed.data.kind === 'refresh_tabs') {
                    void this.syncOpenTabs(true).catch(() => {});
                  } else if (parsed.data.kind === 'read_tab') {
                    void this.executeReadTabCommand(
                      parsed.data.requestId,
                      parsed.data.tabId,
                      parsed.data.maxChars,
                    );
                  }
                }
              } catch {
                // Ignore malformed SSE frames.
              }
            }
          }
          boundary = buf.indexOf('\n\n');
        }
      }
    } catch {
      // Aborted or transient network disconnect — handled below.
    } finally {
      if (this.commandStreamAbort === ac) {
        this.commandStreamAbort = null;
      }
      this.commandStreamActive = false;
      if (!immediateReconnect && this.status.commandBridgeOnline) {
        this.status.commandBridgeOnline = false;
        this.broadcastStatus();
      }
      if (
        shouldReconnect &&
        !ac.signal.aborted &&
        this.paxToken &&
        this.status.paired &&
        this.status.openTabsSyncEnabled
      ) {
        if (immediateReconnect) {
          this.scheduleCommandStreamReconnect(50);
        } else {
          const backoff = [1_000, 2_000, 4_000, 8_000, 15_000];
          const delay =
            backoff[Math.min(this.commandStreamReconnectAttempt, backoff.length - 1)] ?? 15_000;
          this.commandStreamReconnectAttempt += 1;
          this.scheduleCommandStreamReconnect(delay);
        }
      }
    }
  }

  private async executeReadTabCommand(
    requestId: string,
    tabId: number,
    maxChars: number,
  ): Promise<void> {
    let payload: BrowserTabReadResultPayload;
    if (!this.host.readTabContent) {
      payload = {
        requestId,
        tabId,
        ok: false,
        error: 'Tab reading is unavailable in this extension host.',
      };
    } else {
      try {
        const extracted = await this.host.readTabContent(tabId, maxChars);
        payload = {
          requestId,
          ...extracted,
          tabId,
        };
      } catch (err) {
        payload = {
          requestId,
          tabId,
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Could not read this tab (grant website permission in the PocketAgent extension popup).',
        };
      }
    }

    await this.apiFetch('/api/page-watch/tabs/read-result', {
      method: 'POST',
      body: payload,
    }).catch(() => {});
  }
}
