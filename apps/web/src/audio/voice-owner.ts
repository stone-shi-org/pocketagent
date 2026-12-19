/**
 * PA-191 / PA-263: Coordinates live-listen mic capture and TTS playback
 * ownership across mounted panes — both within a single window and across
 * same-origin browser windows (e.g. main app + Notes breakout window) — sharing
 * the same session or Pocket Agent chat.
 *
 * Rules:
 * 1. An inactive embedded side-panel pane (`embedded && !active`) never owns
 *    voice/TTS so collapsing the vault panel, entering Zen, or switching away
 *    from the vault tab silences it locally.
 * 2. A standalone full-page desktop tab (`!embedded`) keeps owning voice/TTS
 *    even when you switch to another desktop tab mid-reply — preserving exact
 *    pre-PA-191 full-page behaviour whenever no other copy is active.
 * 3. If two copies of the same chat are mounted simultaneously (within one
 *    window or across the main window and a breakout window), strictly one copy
 *    owns voice/TTS at a time:
 *    - An active pane in the focused, visible window wins.
 *    - Next, an active pane in a visible window (preferring the window the user
 *      most recently interacted with, then non-embedded on a tie).
 *    - Next, an eligible full-page tab in a focused/visible window.
 *    - Any final cross-window tie breaks deterministically by entry id so every
 *      window converges on the exact same single owner.
 */

export interface VoiceOwnerState {
  active: boolean;
  embedded: boolean;
  /**
   * PA-318: When `true`, this entry claims exclusive voice/microphone priority
   * across ALL keys (e.g. hands-free Notes dictation pausing any active
   * `AgentPane` / `PlannerChatPane` live-listen session). Cleared on release,
   * update to `exclusive: false`, or `preemptExclusive()`.
   */
  exclusive?: boolean;
}

export interface VoiceOwnerWindowState {
  visible: boolean;
  focused: boolean;
  lastActiveAt: number;
}

export interface VoiceOwnerEntry extends VoiceOwnerState {
  id: string;
  /** Optional cross-window provenance (defaults to single local window when omitted). */
  windowId?: string;
  windowVisible?: boolean;
  windowFocused?: boolean;
  windowLastActiveAt?: number;
}

export interface VoiceOwnerHandle {
  update: (next: VoiceOwnerState) => void;
  ownsVoice: () => boolean;
  release: () => void;
}

export interface VoiceSyncEntrySnapshot {
  key: string;
  id: string;
  active: boolean;
  embedded: boolean;
  exclusive?: boolean;
  exclusiveSeq?: number;
}

export type VoiceSyncMessage =
  | {
      type: 'state';
      windowId: string;
      windowState: VoiceOwnerWindowState;
      entries: VoiceSyncEntrySnapshot[];
      requestPeers?: boolean;
    }
  | {
      type: 'preempt';
      windowId: string;
      seq: number;
    }
  | {
      type: 'bye';
      windowId: string;
    };

export interface VoiceSyncTransport {
  post: (message: VoiceSyncMessage) => void;
  subscribe: (listener: (message: VoiceSyncMessage) => void) => () => void;
  close?: () => void;
}

export interface VoiceOwnershipRegistryOptions {
  /**
   * `'browser'` lazily connects a same-origin `BroadcastChannel` and
   * focus/visibility listeners whenever at least one local pane is registered.
   * Default (`'none'`) stays purely in-memory for isolated unit tests.
   */
  sync?: 'none' | 'browser';
  /** Optional custom transport (primarily for deterministic cross-window tests). */
  transport?: VoiceSyncTransport | null;
  /** Optional deterministic window id for tests. */
  windowId?: string;
  /** Optional initial window focus/visibility snapshot for tests. */
  initialWindowState?: Partial<VoiceOwnerWindowState>;
  /** Optional clock override for tests. */
  now?: () => number;
  /** Heartbeat interval (ms) while local entries are mounted. Default 3000. */
  heartbeatMs?: number;
  /** Peer expiry TTL (ms) so a crashed window never strands ownership. Default 8000. */
  peerTtlMs?: number;
}

const VOICE_SYNC_CHANNEL_NAME = 'pocketagent:voice-owners:v1';
const DEFAULT_HEARTBEAT_MS = 3_000;
const DEFAULT_PEER_TTL_MS = 8_000;

function entryPriorityTier(e: VoiceOwnerEntry): number {
  const visible = e.windowVisible ?? true;
  const focused = e.windowFocused ?? true;
  if (e.active && visible && focused) return 5;
  if (e.active && visible) return 4;
  if (visible && focused) return 3;
  if (visible) return 2;
  if (e.active) return 1;
  return 0;
}

function compareVoiceOwnerEntries(a: VoiceOwnerEntry, b: VoiceOwnerEntry): number {
  const tierDiff = entryPriorityTier(b) - entryPriorityTier(a);
  if (tierDiff !== 0) return tierDiff;

  const activityDiff = (b.windowLastActiveAt ?? 0) - (a.windowLastActiveAt ?? 0);
  if (activityDiff !== 0) return activityDiff;

  const embeddedDiff = (a.embedded ? 1 : 0) - (b.embedded ? 1 : 0);
  if (embeddedDiff !== 0) return embeddedDiff;

  if (a.windowId !== b.windowId) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  return 0;
}

export function resolveVoiceOwnerId(entries: readonly VoiceOwnerEntry[]): string | null {
  const eligible = entries.filter((e) => !(e.embedded && !e.active));
  if (eligible.length === 0) return null;

  let best = eligible[0]!;
  for (let i = 1; i < eligible.length; i++) {
    const candidate = eligible[i]!;
    if (compareVoiceOwnerEntries(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best.id;
}

function createBrowserBroadcastTransport(): VoiceSyncTransport | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    const channel = new BroadcastChannel(VOICE_SYNC_CHANNEL_NAME);
    return {
      post: (message) => {
        try {
          channel.postMessage(message);
        } catch {
          /* channel already closed */
        }
      },
      subscribe: (listener) => {
        const onMessage = (event: MessageEvent): void => {
          const data = event.data as VoiceSyncMessage | null | undefined;
          if (!data || typeof data !== 'object') return;
          if (data.type !== 'state' && data.type !== 'bye' && data.type !== 'preempt') return;
          if (typeof data.windowId !== 'string' || !data.windowId) return;
          listener(data);
        };
        channel.addEventListener('message', onMessage);
        return () => channel.removeEventListener('message', onMessage);
      },
      close: () => {
        try {
          channel.close();
        } catch {
          /* ignore */
        }
      },
    };
  } catch {
    return null;
  }
}

function defaultWindowId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* fall back */
  }
  return `win_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function readBrowserWindowState(now: number): VoiceOwnerWindowState {
  const visible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  let focused = visible;
  try {
    if (typeof document !== 'undefined' && typeof document.hasFocus === 'function') {
      focused = document.hasFocus();
    }
  } catch {
    /* ignore */
  }
  return { visible, focused, lastActiveAt: now };
}

interface InternalEntry extends VoiceOwnerState {
  id: string;
  exclusive: boolean;
  exclusiveSeq: number;
  onChange: () => void;
}

interface RemoteWindowRecord {
  windowState: VoiceOwnerWindowState;
  entries: VoiceSyncEntrySnapshot[];
  seenAt: number;
}

export class VoiceOwnershipRegistry {
  private readonly groups = new Map<string, InternalEntry[]>();
  private readonly remoteWindows = new Map<string, RemoteWindowRecord>();
  private readonly windowId: string;
  private readonly syncMode: 'none' | 'browser';
  private readonly customTransport: VoiceSyncTransport | null;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private readonly peerTtlMs: number;
  private readonly windowState: VoiceOwnerWindowState;
  private maxSeenActivityAt = 0;
  private exclusiveEpoch = 0;
  private lastPreemptSeq = 0;
  private seq = 0;

  private activeTransport: VoiceSyncTransport | null = null;
  private unsubscribeTransport: (() => void) | null = null;
  private detachBrowserListeners: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private expiryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: VoiceOwnershipRegistryOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.windowId = options.windowId ?? defaultWindowId();
    this.syncMode = options.sync ?? 'none';
    this.customTransport = options.transport ?? null;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.peerTtlMs = options.peerTtlMs ?? DEFAULT_PEER_TTL_MS;

    const initial = options.initialWindowState;
    if (this.syncMode === 'browser' && !initial) {
      this.windowState = readBrowserWindowState(0);
    } else {
      this.windowState = {
        visible: initial?.visible ?? true,
        focused: initial?.focused ?? true,
        lastActiveAt: initial?.lastActiveAt ?? 0,
      };
    }
    this.maxSeenActivityAt = this.windowState.lastActiveAt;
  }

  /**
   * Explicitly updates this window's focus/visibility state (used both by
   * browser event listeners and deterministic cross-window tests).
   */
  setWindowState(patch: Partial<Pick<VoiceOwnerWindowState, 'visible' | 'focused'>>): void {
    const prevVisible = this.windowState.visible;
    const prevFocused = this.windowState.focused;
    if (patch.visible !== undefined) this.windowState.visible = patch.visible;
    if (patch.focused !== undefined) this.windowState.focused = patch.focused;
    const becameActive =
      (this.windowState.focused && !prevFocused) || (this.windowState.visible && !prevVisible);
    if (becameActive) {
      this.touchActivity();
    }
    if (
      this.windowState.visible !== prevVisible ||
      this.windowState.focused !== prevFocused ||
      becameActive
    ) {
      this.broadcastState(false);
      this.notifyAllKeys();
    }
  }

  /**
   * Records a user interaction inside this window, claiming focus/recency so
   * clicking or typing into a chat pane immediately transfers voice ownership
   * to the window the person is actually using.
   */
  noteUserInteraction(): void {
    const needsOwnership = this.hasUnownedActiveLocalEntry();
    if (this.windowState.focused && this.windowState.visible && !needsOwnership) return;
    this.windowState.visible = true;
    this.windowState.focused = true;
    this.touchActivity();
    this.broadcastState(false);
    this.notifyAllKeys();
  }

  /** Drops remote windows whose heartbeats have expired and notifies affected keys. */
  pruneExpiredPeers(): void {
    if (this.remoteWindows.size === 0) return;
    const cutoff = this.now() - this.peerTtlMs;
    const affectedKeys = new Set<string>();
    let hadExclusive = false;
    for (const [peerId, record] of this.remoteWindows) {
      if (record.seenAt < cutoff) {
        for (const e of record.entries) {
          affectedKeys.add(e.key);
          if (e.exclusive) hadExclusive = true;
        }
        this.remoteWindows.delete(peerId);
      }
    }
    if (hadExclusive) {
      this.notifyAllKeys();
      return;
    }
    for (const key of affectedKeys) {
      this.notifyAll(key);
    }
  }

  /**
   * PA-318: Preempts any active exclusive voice claim (e.g. when a user starts
   * live-listen or Gemini Live in `AgentPane` / `PlannerChatPane`, yielding an
   * active Notes dictation session in this window or a peer window).
   */
  preemptExclusive(): void {
    const nextSeq = Math.max(this.lastPreemptSeq, this.exclusiveEpoch) + 1;
    this.lastPreemptSeq = nextSeq;
    this.exclusiveEpoch = nextSeq;
    if (this.activeTransport) {
      this.activeTransport.post({
        type: 'preempt',
        windowId: this.windowId,
        seq: nextSeq,
      });
    }
    this.notifyAllKeys();
  }

  register(key: string, initial: VoiceOwnerState, onChange: () => void): VoiceOwnerHandle {
    const wasEmpty = this.totalLocalEntryCount() === 0;
    const id = `${this.windowId}:vo_${++this.seq}`;
    const isExclusive = Boolean(initial.exclusive);
    const exclusiveSeq = isExclusive ? this.nextExclusiveSeq() : 0;
    const entry: InternalEntry = {
      id,
      active: initial.active,
      embedded: initial.embedded,
      exclusive: isExclusive,
      exclusiveSeq,
      onChange,
    };
    let list = this.groups.get(key);
    if (!list) {
      list = [];
      this.groups.set(key, list);
    }
    list.push(entry);

    if (wasEmpty) {
      this.attachSync();
    }
    if (initial.active && this.windowState.visible && this.hasCrossWindowSync()) {
      this.touchActivity();
    }
    this.broadcastState(wasEmpty);
    if (isExclusive) {
      this.notifyAllKeysExcept(id);
    } else {
      this.notifyPeers(key, id);
    }

    let released = false;
    return {
      update: (next) => {
        if (released) return;
        const nextExclusive = next.exclusive !== undefined ? Boolean(next.exclusive) : entry.exclusive;
        if (
          entry.active === next.active &&
          entry.embedded === next.embedded &&
          entry.exclusive === nextExclusive
        ) {
          return;
        }
        const wasExclusive = entry.exclusive;
        const becameActive = next.active && !entry.active;
        entry.active = next.active;
        entry.embedded = next.embedded;
        entry.exclusive = nextExclusive;
        if (nextExclusive && (!wasExclusive || becameActive || entry.exclusiveSeq <= this.lastPreemptSeq)) {
          entry.exclusiveSeq = this.nextExclusiveSeq();
        } else if (!nextExclusive) {
          entry.exclusiveSeq = 0;
        }
        if (becameActive && this.windowState.visible && this.hasCrossWindowSync()) {
          this.touchActivity();
        }
        this.broadcastState(false);
        if (wasExclusive || nextExclusive) {
          this.notifyAllKeys();
        } else {
          this.notifyAll(key);
        }
      },
      ownsVoice: () => {
        if (released) return false;
        const exclusiveWinner = this.activeExclusiveOwnerId();
        if (exclusiveWinner !== null) {
          return exclusiveWinner === id;
        }
        if (entry.exclusive && entry.exclusiveSeq <= this.lastPreemptSeq) {
          return false;
        }
        const combined = this.combinedEntriesForKey(key);
        if (combined.length === 0) return false;
        return resolveVoiceOwnerId(combined) === id;
      },
      release: () => {
        if (released) return;
        released = true;
        const wasExclusive = entry.exclusive;
        const current = this.groups.get(key);
        if (!current) return;
        const nextList = current.filter((item) => item.id !== id);
        if (nextList.length === 0) {
          this.groups.delete(key);
        } else {
          this.groups.set(key, nextList);
        }
        this.broadcastState(false);
        if (wasExclusive) {
          this.notifyAllKeys();
        } else if (nextList.length > 0) {
          this.notifyAll(key);
        }
        if (this.totalLocalEntryCount() === 0) {
          this.detachSync();
        }
      },
    };
  }

  private nextExclusiveSeq(): number {
    const next = Math.max(this.exclusiveEpoch, this.lastPreemptSeq) + 1;
    this.exclusiveEpoch = next;
    return next;
  }

  private activeExclusiveOwnerId(): string | null {
    type Candidate = { entry: VoiceOwnerEntry; seq: number };
    const candidates: Candidate[] = [];
    for (const list of this.groups.values()) {
      for (const item of list) {
        if (!item.exclusive || item.exclusiveSeq <= this.lastPreemptSeq) continue;
        if (item.embedded && !item.active) continue;
        candidates.push({
          seq: item.exclusiveSeq,
          entry: {
            id: item.id,
            active: item.active,
            embedded: item.embedded,
            windowId: this.windowId,
            windowVisible: this.windowState.visible,
            windowFocused: this.windowState.focused,
            windowLastActiveAt: this.windowState.lastActiveAt,
          },
        });
      }
    }
    if (this.remoteWindows.size > 0) {
      const cutoff = this.now() - this.peerTtlMs;
      for (const [peerId, record] of this.remoteWindows) {
        if (record.seenAt < cutoff) continue;
        for (const item of record.entries) {
          const seq = item.exclusiveSeq ?? 0;
          if (!item.exclusive || seq <= this.lastPreemptSeq) continue;
          if (item.embedded && !item.active) continue;
          candidates.push({
            seq,
            entry: {
              id: item.id,
              active: item.active,
              embedded: item.embedded,
              windowId: peerId,
              windowVisible: record.windowState.visible,
              windowFocused: record.windowState.focused,
              windowLastActiveAt: record.windowState.lastActiveAt,
            },
          });
        }
      }
    }
    if (candidates.length === 0) return null;
    let best = candidates[0]!;
    for (let i = 1; i < candidates.length; i++) {
      const cand = candidates[i]!;
      if (cand.seq !== best.seq) {
        if (cand.seq > best.seq) best = cand;
        continue;
      }
      const cmp = compareVoiceOwnerEntries(cand.entry, best.entry);
      if (cmp < 0 || (cmp === 0 && cand.entry.id < best.entry.id)) {
        best = cand;
      }
    }
    return best.entry.id;
  }

  private hasCrossWindowSync(): boolean {
    return this.customTransport !== null || this.syncMode === 'browser';
  }

  private totalLocalEntryCount(): number {
    let count = 0;
    for (const list of this.groups.values()) count += list.length;
    return count;
  }

  private hasUnownedActiveLocalEntry(): boolean {
    for (const [key, list] of this.groups) {
      const hasActive = list.some((e) => e.active);
      if (!hasActive) continue;
      const winner = resolveVoiceOwnerId(this.combinedEntriesForKey(key));
      if (!list.some((e) => e.id === winner)) return true;
    }
    return false;
  }

  private touchActivity(): void {
    const next = Math.max(this.now(), this.windowState.lastActiveAt + 1, this.maxSeenActivityAt + 1);
    this.windowState.lastActiveAt = next;
    this.maxSeenActivityAt = next;
  }

  private combinedEntriesForKey(key: string): VoiceOwnerEntry[] {
    const combined: VoiceOwnerEntry[] = [];
    const localList = this.groups.get(key);
    if (localList) {
      for (const item of localList) {
        combined.push({
          id: item.id,
          active: item.active,
          embedded: item.embedded,
          windowId: this.windowId,
          windowVisible: this.windowState.visible,
          windowFocused: this.windowState.focused,
          windowLastActiveAt: this.windowState.lastActiveAt,
        });
      }
    }
    if (this.remoteWindows.size > 0) {
      const cutoff = this.now() - this.peerTtlMs;
      for (const [peerId, record] of this.remoteWindows) {
        if (record.seenAt < cutoff) continue;
        for (const item of record.entries) {
          if (item.key !== key) continue;
          combined.push({
            id: item.id,
            active: item.active,
            embedded: item.embedded,
            windowId: peerId,
            windowVisible: record.windowState.visible,
            windowFocused: record.windowState.focused,
            windowLastActiveAt: record.windowState.lastActiveAt,
          });
        }
      }
    }
    return combined;
  }

  private localEntrySnapshots(): VoiceSyncEntrySnapshot[] {
    const out: VoiceSyncEntrySnapshot[] = [];
    for (const [key, list] of this.groups) {
      for (const item of list) {
        out.push({
          key,
          id: item.id,
          active: item.active,
          embedded: item.embedded,
          ...(item.exclusive ? { exclusive: true, exclusiveSeq: item.exclusiveSeq } : {}),
        });
      }
    }
    return out;
  }

  private attachSync(): void {
    if (this.activeTransport) return;
    if (!this.hasCrossWindowSync()) return;

    if (this.syncMode === 'browser') {
      const fresh = readBrowserWindowState(this.windowState.lastActiveAt);
      this.windowState.visible = fresh.visible;
      this.windowState.focused = fresh.focused;
    }

    const transport =
      this.customTransport ?? (this.syncMode === 'browser' ? createBrowserBroadcastTransport() : null);
    if (!transport) return;

    this.activeTransport = transport;
    this.unsubscribeTransport = transport.subscribe((msg) => this.handleSyncMessage(msg));

    if (this.syncMode === 'browser' && typeof window !== 'undefined' && typeof document !== 'undefined') {
      const onFocus = (): void => this.setWindowState({ visible: true, focused: true });
      const onBlur = (): void => this.setWindowState({ focused: false });
      const onVisibility = (): void =>
        this.setWindowState({ visible: document.visibilityState !== 'hidden' });
      const onInteraction = (): void => this.noteUserInteraction();
      const onUnload = (): void => {
        this.activeTransport?.post({ type: 'bye', windowId: this.windowId });
      };

      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pointerdown', onInteraction, { capture: true, passive: true });
      window.addEventListener('keydown', onInteraction, { capture: true, passive: true });
      window.addEventListener('pagehide', onUnload);
      window.addEventListener('beforeunload', onUnload);

      this.detachBrowserListeners = () => {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onBlur);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pointerdown', onInteraction, { capture: true });
        window.removeEventListener('keydown', onInteraction, { capture: true });
        window.removeEventListener('pagehide', onUnload);
        window.removeEventListener('beforeunload', onUnload);
      };
    }

    if (this.heartbeatMs > 0 && this.syncMode === 'browser') {
      this.heartbeatTimer = setInterval(() => {
        this.broadcastState(false);
      }, this.heartbeatMs);
      this.expiryTimer = setInterval(() => {
        this.pruneExpiredPeers();
      }, Math.max(1000, Math.floor(this.peerTtlMs / 2)));
    }
  }

  private detachSync(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.expiryTimer !== null) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (this.detachBrowserListeners) {
      this.detachBrowserListeners();
      this.detachBrowserListeners = null;
    }
    if (this.unsubscribeTransport) {
      this.unsubscribeTransport();
      this.unsubscribeTransport = null;
    }
    if (this.activeTransport && !this.customTransport) {
      this.activeTransport.close?.();
    }
    this.activeTransport = null;
    this.remoteWindows.clear();
  }

  private broadcastState(requestPeers: boolean): void {
    if (!this.activeTransport) return;
    this.activeTransport.post({
      type: 'state',
      windowId: this.windowId,
      windowState: { ...this.windowState },
      entries: this.localEntrySnapshots(),
      ...(requestPeers ? { requestPeers: true } : {}),
    });
  }

  private handleSyncMessage(msg: VoiceSyncMessage): void {
    if (msg.windowId === this.windowId) return;

    if (msg.type === 'preempt') {
      const seq = Number.isFinite(msg.seq) ? msg.seq : this.exclusiveEpoch + 1;
      this.lastPreemptSeq = Math.max(this.lastPreemptSeq, seq);
      this.exclusiveEpoch = Math.max(this.exclusiveEpoch, seq);
      this.notifyAllKeys();
      return;
    }

    if (msg.type === 'bye') {
      const existing = this.remoteWindows.get(msg.windowId);
      if (!existing) return;
      this.remoteWindows.delete(msg.windowId);
      if (existing.entries.some((e) => e.exclusive)) {
        this.notifyAllKeys();
        return;
      }
      const affected = new Set(existing.entries.map((e) => e.key));
      for (const key of affected) this.notifyAll(key);
      return;
    }

    const prev = this.remoteWindows.get(msg.windowId);
    const affected = new Set<string>();
    let touchesExclusive = false;
    if (prev) {
      for (const e of prev.entries) {
        affected.add(e.key);
        if (e.exclusive) touchesExclusive = true;
      }
    }
    for (const e of msg.entries) {
      affected.add(e.key);
      if (e.exclusive) {
        touchesExclusive = true;
        if (typeof e.exclusiveSeq === 'number' && Number.isFinite(e.exclusiveSeq)) {
          this.exclusiveEpoch = Math.max(this.exclusiveEpoch, e.exclusiveSeq);
        }
      }
    }

    if (Number.isFinite(msg.windowState.lastActiveAt)) {
      this.maxSeenActivityAt = Math.max(this.maxSeenActivityAt, msg.windowState.lastActiveAt);
    }

    if (msg.entries.length === 0) {
      this.remoteWindows.delete(msg.windowId);
    } else {
      this.remoteWindows.set(msg.windowId, {
        windowState: {
          visible: Boolean(msg.windowState.visible),
          focused: Boolean(msg.windowState.focused),
          lastActiveAt: Number.isFinite(msg.windowState.lastActiveAt) ? msg.windowState.lastActiveAt : 0,
        },
        entries: msg.entries,
        seenAt: this.now(),
      });
    }

    if (msg.requestPeers && this.totalLocalEntryCount() > 0) {
      this.broadcastState(false);
    }

    if (touchesExclusive) {
      this.notifyAllKeys();
      return;
    }

    for (const key of affected) {
      this.notifyAll(key);
    }
  }

  private notifyAllKeysExcept(exceptId: string): void {
    for (const list of this.groups.values()) {
      for (const item of [...list]) {
        if (item.id !== exceptId) item.onChange();
      }
    }
  }

  private notifyPeers(key: string, exceptId: string): void {
    const list = this.groups.get(key);
    if (!list) return;
    for (const item of [...list]) {
      if (item.id !== exceptId) item.onChange();
    }
  }

  private notifyAll(key: string): void {
    const list = this.groups.get(key);
    if (!list) return;
    for (const item of [...list]) {
      item.onChange();
    }
  }

  private notifyAllKeys(): void {
    for (const key of [...this.groups.keys()]) {
      this.notifyAll(key);
    }
  }
}

export const voiceOwners = new VoiceOwnershipRegistry({ sync: 'browser' });
