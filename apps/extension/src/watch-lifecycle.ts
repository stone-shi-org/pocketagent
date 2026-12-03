import {
  CreatePageWatchResponse,
  ExchangePageWatchPairingCodeResponse,
  PageWatchAudioUploadResponse,
  PageWatchConfigResponse,
  PostPageWatchDeltaResponse,
  type PageDelta,
} from '@pocketagent/protocol';
import type {
  ExtensionConfigPayload,
  ExtensionMessage,
  OffscreenAudioUtterancePayload,
  WatchStatus,
} from './messages.js';

/**
 * PA-215 / PA-216 (Page Watch): Pure dependency-injected lifecycle controller
 * for the MV3 service worker.
 *
 * Isolates watch + tab-audio + mic + pairing + teardown logic behind a narrow
 * `ExtensionRuntimeHost` interface so every teardown invariant (Stop Watch,
 * Tab Close, Token Revocation) has direct, deterministic unit-test coverage.
 *
 * Security & privacy invariants:
 * - Never logs page text, audio bytes, or transcript text.
 * - Captures ONLY on explicit user-gesture actions.
 * - Stopping the watch, closing the watched/captured tab, or a `401` token
 *   revocation immediately stops BOTH DOM watch AND offscreen audio capture
 *   (tab audio + mic), closes the offscreen document, and clears the badge.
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
    audioTabId: null,
    audioTabTitle: null,
    audioTabUrl: null,
    micEnabled: false,
    deltaCount: 0,
    lastDeltaBytes: 0,
    questionCount: 0,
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

  private broadcastStatus(): void {
    this.host.broadcastStatus({ ...this.status });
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
    return { ...this.status };
  }

  private async updateTabBadge(tabId: number): Promise<void> {
    const hasAudioOnTab =
      this.status.audioTabId === tabId || (this.status.micEnabled && this.status.watchingTabId === tabId);
    if (hasAudioOnTab) {
      await this.host.setBadge(tabId, 'REC', '#dc2626').catch(() => {});
    } else if (this.status.watchingTabId === tabId) {
      await this.host.setBadge(tabId, 'ON', '#16a34a').catch(() => {});
    } else {
      await this.host.setBadge(tabId, '').catch(() => {});
    }
  }

  /**
   * Immediately terminates all active capture (DOM watch + tab audio + mic +
   * offscreen document) and wipes pairing credentials after a `401` revocation
   * or explicit unpair.
   */
  private async teardownForRevocation(reason?: string): Promise<void> {
    const domTabId = this.status.watchingTabId;
    const audioTabId = this.status.audioTabId;

    // Clear token first so teardown never issues another failing API request.
    this.paxToken = null;
    this.status.paired = false;
    this.status.tokenPrefix = null;
    this.status.tokenLabel = null;
    this.status.watchId = null;
    this.status.watchingTabId = null;
    this.status.watchingUrl = null;
    this.status.watchingTitle = null;
    this.status.audioTabId = null;
    this.status.audioTabTitle = null;
    this.status.audioTabUrl = null;
    this.status.micEnabled = false;
    this.status.diagnostics = null;
    this.status.lastError = reason ?? null;

    if (domTabId !== null) {
      await this.host.sendTabMessage(domTabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
      await this.host.setBadge(domTabId, '').catch(() => {});
    }
    if (audioTabId !== null && audioTabId !== domTabId) {
      await this.host.setBadge(audioTabId, '').catch(() => {});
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
    // (DOM watch + tab audio + mic + offscreen document).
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

  async startWatch(opts: {
    tabId?: number;
    agentId?: string;
    preset?: string;
  }): Promise<{ ok: boolean; watchId?: string; chatId?: string; error?: string }> {
    await this.ensureHydrated();
    const tab = await this.host.queryActiveTab(opts.tabId);
    if (!tab?.id) return { ok: false, error: 'No active tab to watch.' };

    if (this.status.watchingTabId !== null && this.status.watchingTabId !== tab.id) {
      await this.stopWatch(this.status.watchingTabId);
    }

    let watchId: string | null = null;
    let chatId: string | null = null;
    if (this.paxToken) {
      const createRes = await this.apiFetch('/api/page-watch/watches', {
        method: 'POST',
        body: {
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.preset ? { preset: opts.preset } : {}),
          tabId: tab.id,
          ...(tab.url ? { url: tab.url } : {}),
        },
      });
      if (!createRes.ok) {
        this.status.lastError = createRes.errorMessage ?? 'Could not create watch session.';
        this.broadcastStatus();
        return { ok: false, error: this.status.lastError };
      }
      const parsed = CreatePageWatchResponse.safeParse(createRes.json);
      if (!parsed.success) {
        this.status.lastError = 'Server returned an unexpected watch response.';
        this.broadcastStatus();
        return { ok: false, error: this.status.lastError };
      }
      watchId = parsed.data.watch.id;
      chatId = parsed.data.watch.chatId;
    }

    try {
      await this.host.injectContentScript(tab.id);
    } catch (err) {
      if (watchId) {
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
    this.status.watchingTabId = tab.id;
    this.status.watchingUrl = tab.url ?? null;
    this.status.watchingTitle = tab.title ?? null;
    this.status.deltaCount = 0;
    this.status.lastDeltaBytes = 0;
    this.status.questionCount = 0;
    this.status.diagnostics = null;
    this.status.lastError = null;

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

  async rebaselineWatch(): Promise<{ ok: boolean; error?: string }> {
    if (this.status.watchingTabId === null) {
      return { ok: false, error: 'Not watching any tab.' };
    }
    await this.host.sendTabMessage(this.status.watchingTabId, { type: 'CONTENT_REBASELINE' }).catch(() => {});
    return { ok: true };
  }

  /**
   * PA-216 acceptance invariant: stopping the watch ALSO stops any active tab
   * audio + mic capture and closes the offscreen document.
   */
  async stopWatch(explicitTabId?: number): Promise<{ ok: boolean }> {
    const tabId = explicitTabId ?? this.status.watchingTabId;
    const activeWatchId = this.status.watchId;

    // Always tear down audio capture when stopping the watch.
    if (this.status.audioTabId !== null || this.status.micEnabled) {
      await this.stopTabAudio();
    }

    if (tabId !== null) {
      await this.host.sendTabMessage(tabId, { type: 'CONTENT_STOP_WATCH' }).catch(() => {});
      await this.host.setBadge(tabId, '').catch(() => {});
    }
    if (tabId === null || this.status.watchingTabId === tabId) {
      this.status.watchingTabId = null;
      this.status.watchingUrl = null;
      this.status.watchingTitle = null;
      this.status.watchId = null;
      this.status.diagnostics = null;
    }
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
      };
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
    const targetTabId = opts.tabId ?? this.status.watchingTabId ?? undefined;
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
        await this.host.closeOffscreenDocument().catch(() => {});
        const msg = res?.error ?? 'Offscreen audio start failed.';
        this.status.lastError = msg;
        this.broadcastStatus();
        return { ok: false, error: msg };
      }

      this.status.audioTabId = tab.id;
      this.status.audioTabTitle = tab.title ?? this.status.watchingTitle;
      this.status.audioTabUrl = tab.url ?? this.status.watchingUrl;
      this.status.micEnabled = res.micEnabled === true;
      this.status.audioUtteranceCount = 0;
      this.status.lastAudioSample = null;
      this.status.lastError = null;
      this.audioSeq = 0;

      await this.updateTabBadge(tab.id);
      this.broadcastStatus();
      return {
        ok: true,
        ...(this.status.watchId ? { watchId: this.status.watchId } : {}),
        ...(this.status.chatId ? { chatId: this.status.chatId } : {}),
      };
    } catch (err) {
      await this.host.closeOffscreenDocument().catch(() => {});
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
      if (this.status.audioTabId === null) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      const badgeTab = this.status.audioTabId ?? this.status.watchingTabId;
      if (badgeTab !== null) await this.updateTabBadge(badgeTab);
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
        if (this.status.audioTabId === null) {
          await this.host.closeOffscreenDocument().catch(() => {});
        }
        const message = res?.error ?? 'Failed to start microphone capture.';
        this.status.lastError = message;
        this.broadcastStatus();
        return { ok: false, micEnabled: false, error: message };
      }
      this.status.micEnabled = true;
      this.status.lastError = null;
      const badgeTab = this.status.audioTabId ?? this.status.watchingTabId;
      if (badgeTab !== null) await this.updateTabBadge(badgeTab);
      this.broadcastStatus();
      return { ok: true, micEnabled: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to enable microphone.';
      this.status.lastError = message;
      this.broadcastStatus();
      return { ok: false, micEnabled: false, error: message };
    }
  }

  async stopTabAudio(): Promise<{ ok: boolean }> {
    const prevAudioTabId = this.status.audioTabId;
    const prevWatchTabId = this.status.watchingTabId;
    await this.host.sendOffscreenMessage({ type: 'OFFSCREEN_STOP_AUDIO' }).catch(() => {});
    await this.host.closeOffscreenDocument().catch(() => {});

    this.status.audioTabId = null;
    this.status.audioTabTitle = null;
    this.status.audioTabUrl = null;
    this.status.micEnabled = false;

    if (prevAudioTabId !== null) {
      await this.updateTabBadge(prevAudioTabId);
    }
    if (prevWatchTabId !== null && prevWatchTabId !== prevAudioTabId) {
      await this.updateTabBadge(prevWatchTabId);
    }
    this.broadcastStatus();
    return { ok: true };
  }

  async handleOffscreenTrackEnded(source: 'tab-audio' | 'mic'): Promise<void> {
    if (source === 'tab-audio') {
      const prevTabId = this.status.audioTabId;
      this.status.audioTabId = null;
      this.status.audioTabTitle = null;
      this.status.audioTabUrl = null;
      if (!this.status.micEnabled) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      if (prevTabId !== null) await this.updateTabBadge(prevTabId);
    } else {
      this.status.micEnabled = false;
      if (this.status.audioTabId === null) {
        await this.host.closeOffscreenDocument().catch(() => {});
      }
      const badgeTab = this.status.audioTabId ?? this.status.watchingTabId;
      if (badgeTab !== null) await this.updateTabBadge(badgeTab);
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
    const tabId = this.status.audioTabId ?? this.status.watchingTabId ?? 0;
    const url = this.status.audioTabUrl ?? this.status.watchingUrl ?? '';
    const title = this.status.audioTabTitle ?? this.status.watchingTitle ?? undefined;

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
   * PA-216 acceptance invariant: closing the watched or audio-captured tab
   * immediately stops watch & audio capture and closes the offscreen document.
   */
  async handleTabRemoved(tabId: number): Promise<void> {
    const matchesWatch = this.status.watchingTabId === tabId;
    const matchesAudio = this.status.audioTabId === tabId;
    if (matchesWatch) {
      await this.stopWatch(tabId);
    } else if (matchesAudio) {
      await this.stopTabAudio();
    }
  }
}
