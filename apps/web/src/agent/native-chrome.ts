import {
  isInkNotebookPath,
  type AgentStatusSummary,
  type HubAgentSummaryResponse,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { ApiError } from '../api/client.js';
import { DEFAULT_HOST, DEFAULT_HOST_ID } from '../api/host.js';
import type { Route } from '../hooks/useHashRoute.js';
import { clientFor } from '../hosts/HostContext.js';
import { findHost, type HostRecord } from '../hosts/host-status.js';
import {
  acquireNativeKeepAwake,
  isNativeApp,
  nativeBridge,
  type NativeApprovalAgentKind,
  type NativeApprovalBannerPayload,
  type NativeChromeActionDetail,
  type NativeDockTab,
  type NativeNavRouteKind,
  type NativeNavStatePayload,
  type NativeVoiceCaptionUpdate,
  type NativeVoiceMode,
  type NativeVoicePhase,
  type NativeVoiceTurnEvent,
} from '../native-bridge.js';
import type { ActiveSessionTransport } from './ios-navigation.js';

/**
 * PA-348: Privacy-safe web coordinator for native SwiftUI glass chrome
 * (Bottom Dock, Approval Banner, Voice HUD + AirPods remote controls, and iPad
 * Live Status Pill).
 *
 * Strictly zero-overhead no-op in regular browsers (`isNativeApp() === false`).
 * Never forwards shell commands, diffs, prompts, transcripts, or file paths;
 * never auto-approves (Allow/Deny runs only on explicit human banner taps
 * through the existing session/planner approval endpoints).
 */

export interface DeriveNativeNavStateInput {
  readonly route: Route;
  readonly isHub: boolean;
  readonly activeSessionTransport: ActiveSessionTransport;
  readonly pendingApprovals: number;
  readonly runningAgents: number;
  readonly pathname?: string;
}

export function deriveNativeNavState(input: DeriveNativeNavStateInput): NativeNavStatePayload {
  const pendingApprovals = Math.max(0, Math.min(999, Math.trunc(input.pendingApprovals || 0)));
  const runningAgents = Math.max(0, Math.min(999, Math.trunc(input.runningAgents || 0)));

  if (input.pathname?.startsWith('/code')) {
    return {
      routeKind: 'other',
      isHub: input.isHub,
      activeTab: null,
      pendingApprovals,
      runningAgents,
      showDock: false,
    };
  }

  let routeKind: NativeNavRouteKind;
  let activeTab: NativeDockTab | null;
  let showDock: boolean;

  switch (input.route.name) {
    case 'list':
      routeKind = 'home';
      activeTab = 'home';
      showDock = true;
      break;
    case 'agents':
    case 'hub-agents':
      routeKind = 'agents';
      activeTab = 'agents';
      showDock = true;
      break;
    case 'notes-vault': {
      const viewingInkNotebook =
        typeof input.route.notePath === 'string' && isInkNotebookPath(input.route.notePath);
      routeKind = 'notes';
      activeTab = 'notes';
      showDock = !viewingInkNotebook;
      break;
    }
    case 'hub':
      routeKind = 'hub';
      activeTab = input.isHub ? 'hub' : null;
      showDock = input.isHub;
      break;
    case 'hub-templates':
    case 'hub-template':
    case 'hub-notes-search':
    case 'hub-chats-search':
      routeKind = 'hub';
      activeTab = input.isHub ? 'hub' : null;
      showDock = false;
      break;
    case 'notes-breakout':
      routeKind = 'notes-breakout';
      activeTab = 'notes';
      showDock = false;
      break;
    case 'ink-breakout':
      routeKind = 'ink-breakout';
      activeTab = 'notes';
      showDock = false;
      break;
    case 'terminal':
      routeKind = input.activeSessionTransport === 'terminal' ? 'terminal' : 'chat';
      activeTab = null;
      showDock = false;
      break;
    case 'chat':
    case 'planner-chat':
    case 'compose':
    case 'planner':
    case 'planner-agent':
      routeKind = 'chat';
      activeTab = null;
      showDock = false;
      break;
    default:
      routeKind = 'other';
      activeTab = null;
      showDock = false;
      break;
  }

  return {
    routeKind,
    isHub: input.isHub,
    activeTab,
    pendingApprovals,
    runningAgents,
    showDock,
  };
}

// ---- Last visited Notes vault target (for NativeBottomDockView "Notes" tab) -

export interface LastNotesTarget {
  readonly hostId: string | null;
  readonly vaultId: string;
  readonly notePath?: string;
}

let lastNotesTarget: LastNotesTarget | null = null;

export function rememberLastNotesTarget(target: LastNotesTarget): void {
  if (!target.vaultId) return;
  lastNotesTarget = target.notePath
    ? { hostId: target.hostId, vaultId: target.vaultId, notePath: target.notePath }
    : { hostId: target.hostId, vaultId: target.vaultId };
}

export function getLastNotesTarget(): LastNotesTarget | null {
  return lastNotesTarget;
}

// ---- Privacy-minimal Approval Banner Helpers --------------------------------

export function buildApprovalBannerUrl(
  agentKind: NativeApprovalAgentKind,
  sessionId: string,
  hostId?: string | null,
): string {
  const tail =
    agentKind === 'pocket'
      ? `/planner/${encodeURIComponent(sessionId)}`
      : `/s/${encodeURIComponent(sessionId)}`;
  if (!hostId || hostId === DEFAULT_HOST_ID) {
    return `#${tail}`;
  }
  return `#/h/${encodeURIComponent(hostId)}${tail}`;
}

/**
 * Returns true if the operator is currently looking directly at the session or
 * Pocket Agent chat that owns this approval (so a redundant top banner should
 * not slide over their active sheet/card).
 */
export function isViewingApprovalTarget(
  route: Route,
  activeHostId: string | null,
  target: Pick<NativeApprovalBannerPayload, 'agentKind' | 'sessionId' | 'hostId'>,
): boolean {
  const targetHost = target.hostId ?? DEFAULT_HOST_ID;
  const currentHost = activeHostId ?? DEFAULT_HOST_ID;
  if (targetHost !== currentHost) return false;
  if (target.agentKind === 'coding') {
    return route.name === 'terminal' && route.sessionId === target.sessionId;
  }
  return route.name === 'planner-chat' && route.chatId === target.sessionId;
}

// ---- Mounted background-pane pending approvals registry ---------------------

const mountedPendingApprovals = new Map<string, NativeApprovalBannerPayload>();
const mountedApprovalListeners = new Set<() => void>();

function notifyMountedApprovalsChanged(): void {
  for (const listener of [...mountedApprovalListeners]) {
    listener();
  }
}

export function reportMountedPendingApproval(payload: NativeApprovalBannerPayload): void {
  if (!isNativeApp()) return;
  const existing = mountedPendingApprovals.get(payload.approvalId);
  if (
    existing &&
    existing.sessionId === payload.sessionId &&
    existing.hostId === payload.hostId &&
    existing.agentKind === payload.agentKind &&
    existing.url === payload.url
  ) {
    return;
  }
  mountedPendingApprovals.set(payload.approvalId, payload);
  notifyMountedApprovalsChanged();
}

export function clearMountedPendingApproval(approvalId: string): void {
  if (!mountedPendingApprovals.delete(approvalId)) return;
  notifyMountedApprovalsChanged();
}

export function getMountedPendingApprovals(): NativeApprovalBannerPayload[] {
  return [...mountedPendingApprovals.values()];
}

export function subscribeMountedPendingApprovals(listener: () => void): () => void {
  if (!isNativeApp()) return () => {};
  mountedApprovalListeners.add(listener);
  return () => {
    mountedApprovalListeners.delete(listener);
  };
}

/**
 * Queries ONLY hosts whose summary currently reports `needYou > 0` to collect
 * privacy-minimal pending approval banners (opaque `approvalId`, `sessionId`,
 * `hostId`, closed `agentKind`, and relative hash `url`).
 */
export async function fetchPendingApprovalBanners({
  hosts,
  hubData,
  standaloneData,
  getClient = (record) => clientFor(record?.endpoint ?? DEFAULT_HOST),
}: {
  hosts: readonly HostRecord[];
  hubData: HubAgentSummaryResponse | null;
  standaloneData: AgentStatusSummary | null;
  getClient?: (
    record: HostRecord | null,
  ) => Pick<ApiClient, 'listSessions' | 'listPlannerChats'>;
}): Promise<NativeApprovalBannerPayload[]> {
  const candidates: Array<{
    record: HostRecord | null;
    hostId: string;
    codingNeed: number;
    pocketNeed: number;
  }> = [];

  if (hubData !== null) {
    for (const entry of hubData.hosts) {
      if (entry.status !== 'ok' || entry.summary.needYou <= 0) continue;
      const record = findHost(hosts, entry.hostId);
      candidates.push({
        record,
        hostId: record?.endpoint.id ?? entry.hostId,
        codingNeed: entry.summary.byKind.coding.needYou,
        pocketNeed: entry.summary.byKind.pocket.needYou,
      });
    }
  } else if (standaloneData !== null && standaloneData.needYou > 0) {
    const record = hosts[0] ?? null;
    candidates.push({
      record,
      hostId: record?.endpoint.id ?? DEFAULT_HOST_ID,
      codingNeed: standaloneData.byKind.coding.needYou,
      pocketNeed: standaloneData.byKind.pocket.needYou,
    });
  }

  const banners: NativeApprovalBannerPayload[] = [];
  for (const candidate of candidates) {
    const client = getClient(candidate.record);
    const hostSegment =
      candidate.hostId && candidate.hostId !== DEFAULT_HOST_ID ? candidate.hostId : undefined;

    if (candidate.codingNeed > 0) {
      try {
        const { sessions } = await client.listSessions();
        for (const session of sessions) {
          if (session.pendingApprovalsCount > 0 && session.pendingApprovalId) {
            banners.push({
              approvalId: session.pendingApprovalId,
              sessionId: session.id,
              ...(hostSegment ? { hostId: hostSegment } : {}),
              agentKind: 'coding',
              url: buildApprovalBannerUrl('coding', session.id, hostSegment),
            });
          }
        }
      } catch {
        // Best-effort; another host or next tick will retry.
      }
    }

    if (candidate.pocketNeed > 0) {
      try {
        const { chats } = await client.listPlannerChats();
        for (const chat of chats) {
          if (chat.awaitingApproval && chat.pendingApprovalId) {
            banners.push({
              approvalId: chat.pendingApprovalId,
              sessionId: chat.id,
              ...(hostSegment ? { hostId: hostSegment } : {}),
              agentKind: 'pocket',
              url: buildApprovalBannerUrl('pocket', chat.id, hostSegment),
            });
          }
        }
      } catch {
        // Best-effort; another host or next tick will retry.
      }
    }
  }
  return banners;
}

/**
 * Reconciles desired pending approval banners against already-shown banners so
 * `showApprovalBanner` fires once per newly-arrived approval and
 * `dismissApprovalBanner` fires immediately when resolved or when the operator
 * navigates directly into that session.
 */
export class ApprovalBannerSyncTracker {
  private readonly activeIds = new Set<string>();
  private readonly actedIds = new Set<string>();

  markActed(approvalId: string): void {
    this.actedIds.add(approvalId);
    this.activeIds.delete(approvalId);
  }

  reconcile(
    desired: readonly NativeApprovalBannerPayload[],
    bridge: Pick<typeof nativeBridge, 'showApprovalBanner' | 'dismissApprovalBanner'> = nativeBridge,
  ): void {
    const nextMap = new Map<string, NativeApprovalBannerPayload>();
    for (const item of desired) {
      nextMap.set(item.approvalId, item);
    }

    // Forget acted IDs once the backend confirms they are no longer pending.
    for (const actedId of [...this.actedIds]) {
      if (!nextMap.has(actedId)) {
        this.actedIds.delete(actedId);
      }
    }

    // Dismiss banners that resolved or whose target session is now active.
    for (const shownId of [...this.activeIds]) {
      if (!nextMap.has(shownId)) {
        this.activeIds.delete(shownId);
        bridge.dismissApprovalBanner({ approvalId: shownId });
      }
    }

    // Show newly arrived approvals that have not been shown or acted on yet.
    for (const [approvalId, banner] of nextMap.entries()) {
      if (this.activeIds.has(approvalId) || this.actedIds.has(approvalId)) continue;
      this.activeIds.add(approvalId);
      bridge.showApprovalBanner(banner);
    }
  }

  reset(
    bridge: Pick<typeof nativeBridge, 'dismissApprovalBanner'> = nativeBridge,
    emitDismiss = false,
  ): void {
    if (emitDismiss) {
      for (const approvalId of this.activeIds) {
        bridge.dismissApprovalBanner({ approvalId });
      }
    }
    this.activeIds.clear();
    this.actedIds.clear();
  }
}

export interface ResolveNativeChromeApprovalDeps {
  readonly hosts: readonly HostRecord[];
  readonly openTarget: (hostId: string, route: Route) => void;
  readonly refreshSummary?: () => void;
  readonly onApiError?: (err: unknown) => void;
  readonly getClient?: (
    record: HostRecord | null,
  ) => Pick<ApiClient, 'resolveSessionPermission' | 'resolvePlannerApproval'>;
}

/**
 * Executes an explicit human decision from `ApprovalBannerView` (`approval-open`,
 * `approval-allow`, or `approval-deny`) through PocketAgent's existing approval
 * endpoints. Never auto-approves; falls back to opening the session in-app on
 * HTTP 409 (`question_requires_in_app_answer`) or unexpected failures.
 */
export async function resolveNativeChromeApprovalAction(
  detail: NativeChromeActionDetail,
  deps: ResolveNativeChromeApprovalDeps,
): Promise<boolean> {
  if (
    detail.action !== 'approval-open' &&
    detail.action !== 'approval-allow' &&
    detail.action !== 'approval-deny'
  ) {
    return false;
  }

  const sessionId = detail.sessionId?.trim() ?? '';
  const approvalId = detail.approvalId?.trim() ?? '';
  const agentKind = detail.agentKind;
  if (!sessionId || (agentKind !== 'coding' && agentKind !== 'pocket')) {
    return false;
  }

  const requestedHost = detail.hostId?.trim() || null;
  const hostRecord = requestedHost
    ? findHost(deps.hosts, requestedHost) ?? null
    : deps.hosts[0] ?? null;
  const routingHostId = hostRecord?.endpoint.id ?? requestedHost ?? DEFAULT_HOST_ID;
  const targetRoute: Route =
    agentKind === 'pocket'
      ? { name: 'planner-chat', chatId: sessionId }
      : { name: 'terminal', sessionId };

  if (detail.action === 'approval-open' || !approvalId) {
    deps.openTarget(routingHostId, targetRoute);
    return true;
  }

  const allow = detail.action === 'approval-allow';
  const getClient = deps.getClient ?? ((record) => clientFor(record?.endpoint ?? DEFAULT_HOST));
  const client = getClient(hostRecord);

  try {
    if (agentKind === 'coding') {
      await client.resolveSessionPermission(sessionId, approvalId, allow ? 'allow' : 'deny');
      deps.refreshSummary?.();
      return true;
    }

    // Planner approval resumes the turn over SSE; do not abort the stream early
    // because the server drives the generator until the turn completes.
    let refreshedOnce = false;
    const triggerRefreshOnce = (): void => {
      if (refreshedOnce) return;
      refreshedOnce = true;
      deps.refreshSummary?.();
    };
    const streamPromise = client.resolvePlannerApproval(
      sessionId,
      approvalId,
      allow ? 'allow_once' : 'deny',
      () => triggerRefreshOnce(),
    );
    void streamPromise
      .then(() => triggerRefreshOnce())
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 404) {
          deps.refreshSummary?.();
          return;
        }
        deps.onApiError?.(err);
        deps.openTarget(routingHostId, targetRoute);
      });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      deps.refreshSummary?.();
      return true;
    }
    if (err instanceof ApiError && err.status === 409) {
      // Question-shaped prompt must be answered inside the session UI.
      deps.openTarget(routingHostId, targetRoute);
      return false;
    }
    deps.onApiError?.(err);
    deps.openTarget(routingHostId, targetRoute);
    return false;
  }
}

// ---- Voice HUD & AirPods Remote Control Coordinator -------------------------

const VOICE_LEVEL_THROTTLE_MS = 75;

export interface NativeVoiceSessionAdapter {
  readonly mode: NativeVoiceMode;
  readonly getMuted: () => boolean;
  readonly setMuted?: (muted: boolean) => void;
  readonly stop: () => void | Promise<void>;
  /** PA-356: Interrupts assistant speech in full-screen native Voice Mode. */
  readonly interrupt?: () => void;
  /** PA-356: Handles the giant tap-anywhere Push-to-Talk / toggle gesture in Voice Mode. */
  readonly togglePushToTalk?: () => void;
}

export interface NativeVoiceRegistration {
  reportLevel: (level: number) => void;
  reportPlaybackLevel: (level: number) => void;
  reportPhase: (phase: NativeVoicePhase) => void;
  reportCaption: (caption: NativeVoiceCaptionUpdate) => void;
  reportTurnEvent: (event: NativeVoiceTurnEvent) => void;
  reportMuted: (muted: boolean) => void;
  unregister: () => void;
}

interface ActiveVoiceEntry {
  readonly id: number;
  readonly adapter: NativeVoiceSessionAdapter;
  readonly releaseKeepAwake: () => void;
  lastLevelSentAt: number;
  lastPlaybackLevelSentAt: number;
  lastLevel: number;
  lastPlaybackLevel: number;
  lastPhase: NativeVoicePhase | undefined;
  lastMuted: boolean;
}

let nextVoiceRegistrationId = 1;
let activeVoiceEntry: ActiveVoiceEntry | null = null;

/**
 * Registers an active voice session (`gemini-live`, `live-listen`, `dictation`,
 * or `ptt`) with the native Voice HUD, full-screen Voice Mode, and AirPods /
 * Lock Screen remote command router. Strict zero-overhead no-op in regular browsers.
 */
export function registerNativeVoiceSession(
  adapter: NativeVoiceSessionAdapter,
): NativeVoiceRegistration {
  if (!isNativeApp()) {
    return {
      reportLevel: () => {},
      reportPlaybackLevel: () => {},
      reportPhase: () => {},
      reportCaption: () => {},
      reportTurnEvent: () => {},
      reportMuted: () => {},
      unregister: () => {},
    };
  }

  // Release any superseded voice entry's keep-awake lease before acquiring a new one.
  activeVoiceEntry?.releaseKeepAwake();

  const id = nextVoiceRegistrationId++;
  const initialMuted = Boolean(adapter.getMuted());
  const releaseKeepAwake = acquireNativeKeepAwake();
  const entry: ActiveVoiceEntry = {
    id,
    adapter,
    releaseKeepAwake,
    lastLevelSentAt: 0,
    lastPlaybackLevelSentAt: 0,
    lastLevel: 0,
    lastPlaybackLevel: 0,
    lastPhase: undefined,
    lastMuted: initialMuted,
  };
  activeVoiceEntry = entry;
  nativeBridge.syncVoiceState({
    active: true,
    mode: adapter.mode,
    muted: initialMuted,
    level: 0,
  });

  let unregistered = false;
  return {
    reportLevel: (rawLevel: number) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      const now = Date.now();
      const muted = Boolean(adapter.getMuted());
      const level = muted || !Number.isFinite(rawLevel) ? 0 : Math.max(0, Math.min(1, rawLevel));
      if (muted !== entry.lastMuted || now - entry.lastLevelSentAt >= VOICE_LEVEL_THROTTLE_MS) {
        entry.lastMuted = muted;
        entry.lastLevel = level;
        entry.lastLevelSentAt = now;
        nativeBridge.syncVoiceState({
          active: true,
          mode: adapter.mode,
          muted,
          level,
          ...(entry.lastPlaybackLevel > 0 ? { playbackLevel: entry.lastPlaybackLevel } : {}),
          ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
        });
      }
    },
    reportPlaybackLevel: (rawLevel: number) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      const now = Date.now();
      const playbackLevel = !Number.isFinite(rawLevel) ? 0 : Math.max(0, Math.min(1, rawLevel));
      const droppedToZero = playbackLevel === 0 && entry.lastPlaybackLevel > 0;
      if (droppedToZero || now - entry.lastPlaybackLevelSentAt >= VOICE_LEVEL_THROTTLE_MS) {
        entry.lastPlaybackLevel = playbackLevel;
        entry.lastPlaybackLevelSentAt = now;
        const muted = Boolean(adapter.getMuted());
        nativeBridge.syncVoiceState({
          active: true,
          mode: adapter.mode,
          muted,
          level: muted ? 0 : entry.lastLevel,
          playbackLevel,
          ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
        });
      }
    },
    reportPhase: (phase: NativeVoicePhase) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      if (entry.lastPhase === phase) return;
      entry.lastPhase = phase;
      const muted = Boolean(adapter.getMuted());
      nativeBridge.syncVoiceState({
        active: true,
        mode: adapter.mode,
        muted,
        level: muted ? 0 : entry.lastLevel,
        playbackLevel: entry.lastPlaybackLevel,
        phase,
      });
    },
    reportCaption: (caption: NativeVoiceCaptionUpdate) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      const muted = Boolean(adapter.getMuted());
      nativeBridge.syncVoiceState({
        active: true,
        mode: adapter.mode,
        muted,
        level: muted ? 0 : entry.lastLevel,
        playbackLevel: entry.lastPlaybackLevel,
        ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
        caption,
      });
    },
    reportTurnEvent: (turnEvent: NativeVoiceTurnEvent) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      const muted = Boolean(adapter.getMuted());
      nativeBridge.syncVoiceState({
        active: true,
        mode: adapter.mode,
        muted,
        level: muted ? 0 : entry.lastLevel,
        playbackLevel: entry.lastPlaybackLevel,
        ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
        turnEvent,
      });
    },
    reportMuted: (muted: boolean) => {
      if (unregistered || activeVoiceEntry?.id !== id) return;
      entry.lastMuted = Boolean(muted);
      entry.lastLevel = 0;
      entry.lastLevelSentAt = Date.now();
      nativeBridge.syncVoiceState({
        active: true,
        mode: adapter.mode,
        muted: entry.lastMuted,
        level: 0,
        ...(entry.lastPlaybackLevel > 0 ? { playbackLevel: entry.lastPlaybackLevel } : {}),
        ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
      });
    },
    unregister: () => {
      if (unregistered) return;
      unregistered = true;
      releaseKeepAwake();
      if (activeVoiceEntry?.id === id) {
        activeVoiceEntry = null;
        nativeBridge.syncVoiceState({
          active: false,
          mode: null,
          muted: false,
          level: 0,
        });
      }
    },
  };
}

/**
 * PA-356: Forwards assistant TTS playback level to whichever native voice
 * session is currently registered (no-op in browsers or when no voice session is active).
 */
export function reportActiveVoicePlaybackLevel(rawLevel: number): void {
  const entry = activeVoiceEntry;
  if (!entry) return;
  const now = Date.now();
  const playbackLevel = !Number.isFinite(rawLevel) ? 0 : Math.max(0, Math.min(1, rawLevel));
  const droppedToZero = playbackLevel === 0 && entry.lastPlaybackLevel > 0;
  if (droppedToZero || now - entry.lastPlaybackLevelSentAt >= VOICE_LEVEL_THROTTLE_MS) {
    entry.lastPlaybackLevel = playbackLevel;
    entry.lastPlaybackLevelSentAt = now;
    const muted = Boolean(entry.adapter.getMuted());
    nativeBridge.syncVoiceState({
      active: true,
      mode: entry.adapter.mode,
      muted,
      level: muted ? 0 : entry.lastLevel,
      playbackLevel,
      ...(entry.lastPhase !== undefined ? { phase: entry.lastPhase } : {}),
    });
  }
}

export function reportActiveVoicePhase(phase: NativeVoicePhase): void {
  const entry = activeVoiceEntry;
  if (!entry || entry.lastPhase === phase) return;
  entry.lastPhase = phase;
  const muted = Boolean(entry.adapter.getMuted());
  nativeBridge.syncVoiceState({
    active: true,
    mode: entry.adapter.mode,
    muted,
    level: muted ? 0 : entry.lastLevel,
    playbackLevel: entry.lastPlaybackLevel,
    phase,
  });
}

/**
 * Routes Voice HUD, full-screen Voice Mode, and AirPods / Lock Screen remote
 * commands (`voice-toggle-mute`, `voice-mute`, `voice-unmute`, `voice-stop`,
 * `voice-interrupt`, `voice-ptt-toggle`) to the currently active voice session.
 */
export function handleNativeVoiceChromeAction(detail: NativeChromeActionDetail): boolean {
  const entry = activeVoiceEntry;
  if (!entry) return false;

  switch (detail.action) {
    case 'voice-toggle-mute': {
      if (!entry.adapter.setMuted) return false;
      const nextMuted = !entry.adapter.getMuted();
      entry.adapter.setMuted(nextMuted);
      entry.lastMuted = nextMuted;
      entry.lastLevel = 0;
      entry.lastLevelSentAt = Date.now();
      nativeBridge.syncVoiceState({
        active: true,
        mode: entry.adapter.mode,
        muted: nextMuted,
        level: 0,
      });
      return true;
    }
    case 'voice-mute': {
      if (!entry.adapter.setMuted) return false;
      entry.adapter.setMuted(true);
      entry.lastMuted = true;
      entry.lastLevel = 0;
      entry.lastLevelSentAt = Date.now();
      nativeBridge.syncVoiceState({
        active: true,
        mode: entry.adapter.mode,
        muted: true,
        level: 0,
      });
      return true;
    }
    case 'voice-unmute': {
      if (!entry.adapter.setMuted) return false;
      entry.adapter.setMuted(false);
      entry.lastMuted = false;
      entry.lastLevel = 0;
      entry.lastLevelSentAt = Date.now();
      nativeBridge.syncVoiceState({
        active: true,
        mode: entry.adapter.mode,
        muted: false,
        level: 0,
      });
      return true;
    }
    case 'voice-interrupt': {
      if (entry.adapter.interrupt) {
        entry.adapter.interrupt();
        return true;
      }
      return false;
    }
    case 'voice-ptt-toggle': {
      if (entry.adapter.togglePushToTalk) {
        entry.adapter.togglePushToTalk();
        return true;
      }
      if (entry.adapter.mode === 'ptt') {
        void entry.adapter.stop();
        return true;
      }
      if (entry.adapter.setMuted) {
        const nextMuted = !entry.adapter.getMuted();
        entry.adapter.setMuted(nextMuted);
        entry.lastMuted = nextMuted;
        entry.lastLevel = 0;
        entry.lastLevelSentAt = Date.now();
        nativeBridge.syncVoiceState({
          active: true,
          mode: entry.adapter.mode,
          muted: nextMuted,
          level: 0,
        });
        return true;
      }
      return false;
    }
    case 'voice-stop': {
      void entry.adapter.stop();
      return true;
    }
    default:
      return false;
  }
}

export function resetNativeChromeState(): void {
  lastNotesTarget = null;
  mountedPendingApprovals.clear();
  activeVoiceEntry?.releaseKeepAwake();
  activeVoiceEntry = null;
}
