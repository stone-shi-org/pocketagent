import { useEffect, useRef } from 'react';
import type { AgentBuildWatch, CiBuildState } from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';
import {
  nativeBridge,
  type NativeApprovalAgentKind,
  type NativeLiveActivityPhase,
  type NativePiPStatusCiPhase,
  type NativePiPStatusPhase,
  type NativePiPStatusSourceKind,
  type NativePiPStatusSyncPayload,
} from '../native-bridge.js';

/**
 * PA-338: Drives native iOS/iPadOS ActivityKit Live Activities via
 * `window.__pocketAgentNative.{syncLiveActivity,endLiveActivity}`.
 *
 * Invariants:
 * - Strict zero-overhead no-op in regular browsers and `FreeDev` builds where
 *   `nativeBridge.capabilities.liveActivities` is `false`.
 * - Privacy: `displayTitle` is always a fixed generic label (`Coding Agent`,
 *   `Pocket Agent`, or `CI Build`) — never session/chat titles, prompts, shell
 *   commands, diffs, repo names, branch names, or file paths.
 * - Deduplicates identical consecutive state snapshots per `(kind, hostId, targetId)`
 *   so React re-renders do not spam `WKScriptMessageHandler`.
 * - Does not end an in-flight agent activity when a pane unmounts (switching tabs
 *   on mobile keeps the turn alive; the server/Hub ends it via APNs push-to-update).
 */

const MAX_CONCURRENT_CI_ACTIVITIES = 4;

const activeSignatures = new Map<string, string>();
const trackedCiKeys = new Map<string, { targetId: string; hostId?: string }>();
const trackedCiCueStates = new Map<string, CiBuildState>();
let lastPiPSignature: string | null = null;

function trackingKey(kind: 'agent' | 'ci', targetId: string, hostId?: string): string {
  return `${kind}|${hostId ?? ''}|${targetId}`;
}

function normalizeHostId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === DEFAULT_HOST_ID) return undefined;
  return trimmed;
}

export function mapCiBuildStateToLiveActivityPhase(state: CiBuildState): NativeLiveActivityPhase {
  switch (state) {
    case 'waiting':
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'no-build':
      return 'no_build';
  }
}

export interface AgentTurnLiveActivityInput {
  readonly kind: 'session' | 'planner';
  readonly targetId: string;
  /** Hub registry host ID (`useHubHostId()`); omit/undefined in standalone mode. */
  readonly hostId?: string | undefined;
  readonly busy: boolean;
  readonly awaitingApproval: boolean;
  readonly pendingApprovals?: number | undefined;
  /** Epoch ms when the current turn started (drives the elapsed timer). */
  readonly startedAtMs?: number | null | undefined;
}

export function syncAgentTurnLiveActivity(input: AgentTurnLiveActivityInput): void {
  if (!nativeBridge.capabilities.liveActivities) return;
  const targetId = input.targetId.trim();
  if (!targetId) return;

  const hostId = normalizeHostId(input.hostId);
  const key = trackingKey('agent', targetId, hostId);
  const pendingCount = Math.max(0, Math.trunc(input.pendingApprovals ?? (input.awaitingApproval ? 1 : 0)));
  const isWaiting = input.awaitingApproval || pendingCount > 0;

  if (!input.busy && !isWaiting) {
    if (activeSignatures.has(key)) {
      activeSignatures.delete(key);
      nativeBridge.endLiveActivity({
        activityKind: 'agent',
        targetId,
        ...(hostId ? { hostId } : {}),
        phase: 'completed',
      });
    }
    return;
  }

  const phase: NativeLiveActivityPhase = isWaiting ? 'waiting_approval' : 'running';
  const effectivePending = isWaiting ? Math.max(1, pendingCount) : 0;
  const startedAtEpochSec =
    typeof input.startedAtMs === 'number' && Number.isFinite(input.startedAtMs) && input.startedAtMs > 0
      ? Math.floor(input.startedAtMs / 1000)
      : undefined;
  const deepLinkHash =
    input.kind === 'planner'
      ? `#/planner/${encodeURIComponent(targetId)}`
      : `#/s/${encodeURIComponent(targetId)}`;
  const displayTitle = input.kind === 'planner' ? 'Pocket Agent' : 'Coding Agent';

  const sig = `${phase}|${effectivePending}|${startedAtEpochSec ?? ''}|${deepLinkHash}`;
  if (activeSignatures.get(key) === sig) return;
  activeSignatures.set(key, sig);

  nativeBridge.syncLiveActivity({
    activityKind: 'agent',
    targetId,
    ...(hostId ? { hostId } : {}),
    displayTitle,
    deepLinkHash,
    phase,
    pendingApprovals: effectivePending,
    ...(startedAtEpochSec !== undefined ? { startedAtEpochSec } : {}),
  });
}

export type CiBuildWatchLike = Pick<
  AgentBuildWatch,
  'id' | 'state' | 'chatKind' | 'sessionId' | 'chatId' | 'pushedAt' | 'startedAt' | 'builds'
> & {
  readonly hostId?: string | null | undefined;
};

function ciDeepLinkHash(watch: CiBuildWatchLike): string {
  if (watch.chatKind === 'planner' && watch.chatId) {
    return `#/planner/${encodeURIComponent(watch.chatId)}`;
  }
  if (watch.sessionId) {
    return `#/s/${encodeURIComponent(watch.sessionId)}`;
  }
  return '#/agents';
}

function ciProgressPct(watch: CiBuildWatchLike): number | null {
  if (watch.state !== 'running') return null;
  let minPct: number | null = null;
  for (const build of watch.builds) {
    if (typeof build.progressPct === 'number' && Number.isFinite(build.progressPct)) {
      const clamped = Math.max(0, Math.min(100, Math.round(build.progressPct)));
      minPct = minPct === null ? clamped : Math.min(minPct, clamped);
    }
  }
  return minPct;
}

export function syncCiBuildsLiveActivity(items: readonly CiBuildWatchLike[]): void {
  if (!nativeBridge.capabilities.liveActivities) return;

  const activeItems: CiBuildWatchLike[] = [];
  const terminalByKey = new Map<string, { targetId: string; hostId?: string; phase: NativeLiveActivityPhase }>();

  for (const watch of items) {
    const targetId = watch.id.trim();
    if (!targetId) continue;
    const hostId = normalizeHostId(watch.hostId);
    const key = trackingKey('ci', targetId, hostId);

    const phase = mapCiBuildStateToLiveActivityPhase(watch.state);
    if (phase === 'queued' || phase === 'running') {
      activeItems.push(watch);
    } else {
      terminalByKey.set(key, { targetId, ...(hostId ? { hostId } : {}), phase });
    }
  }

  // Keep only the most recent active builds within iOS Live Activity concurrency budget.
  const selectedActive = [...activeItems]
    .sort((a, b) => (b.startedAt ?? b.pushedAt) - (a.startedAt ?? a.pushedAt))
    .slice(0, MAX_CONCURRENT_CI_ACTIVITIES);

  const selectedKeys = new Set<string>();
  for (const watch of selectedActive) {
    const targetId = watch.id.trim();
    const hostId = normalizeHostId(watch.hostId);
    const key = trackingKey('ci', targetId, hostId);
    selectedKeys.add(key);

    const phase = mapCiBuildStateToLiveActivityPhase(watch.state);
    const progressPct = ciProgressPct(watch);
    const startedMs = watch.startedAt ?? watch.pushedAt;
    const startedAtEpochSec =
      typeof startedMs === 'number' && Number.isFinite(startedMs) && startedMs > 0
        ? Math.floor(startedMs / 1000)
        : undefined;
    const deepLinkHash = ciDeepLinkHash(watch);

    const sig = `${phase}|${progressPct ?? ''}|${startedAtEpochSec ?? ''}|${deepLinkHash}`;
    if (activeSignatures.get(key) === sig) continue;
    activeSignatures.set(key, sig);
    trackedCiKeys.set(key, { targetId, ...(hostId ? { hostId } : {}) });

    nativeBridge.syncLiveActivity({
      activityKind: 'ci',
      targetId,
      ...(hostId ? { hostId } : {}),
      displayTitle: 'CI Build',
      deepLinkHash,
      phase,
      pendingApprovals: 0,
      ...(progressPct !== null ? { progressPct } : {}),
      ...(startedAtEpochSec !== undefined ? { startedAtEpochSec } : {}),
    });
  }

  // End previously tracked CI activities that finished, vanished, or dropped below cap.
  for (const [key, meta] of [...trackedCiKeys.entries()]) {
    if (selectedKeys.has(key)) continue;
    trackedCiKeys.delete(key);
    activeSignatures.delete(key);
    const terminal = terminalByKey.get(key);
    if (terminal) {
      nativeBridge.endLiveActivity({
        activityKind: 'ci',
        targetId: terminal.targetId,
        ...(terminal.hostId ? { hostId: terminal.hostId } : {}),
        phase: terminal.phase,
      });
    } else {
      nativeBridge.endLiveActivity({
        activityKind: 'ci',
        targetId: meta.targetId,
        ...(meta.hostId ? { hostId: meta.hostId } : {}),
        immediate: true,
      });
    }
  }
}

/**
 * PA-356: Emits strictly generic AirPods / headphone spoken cues (`"Build passed"`
 * / `"Build failed"`) whenever a previously active CI build transitions to a
 * terminal passed/failed state. Works on both `FreeDev` and `PaidRelease`
 * (independent of `capabilities.liveActivities`) and is a strict no-op in browsers.
 */
export function syncCiBuildSpokenCues(items: readonly CiBuildWatchLike[]): void {
  if (!nativeBridge.capabilities.spokenCues) return;
  const seenKeys = new Set<string>();
  for (const watch of items) {
    const targetId = watch.id.trim();
    if (!targetId) continue;
    const hostId = normalizeHostId(watch.hostId);
    const key = trackingKey('ci', targetId, hostId);
    seenKeys.add(key);

    const prevState = trackedCiCueStates.get(key);
    trackedCiCueStates.set(key, watch.state);
    const wasActive =
      prevState === 'waiting' || prevState === 'queued' || prevState === 'running';
    if (!wasActive) continue;
    if (watch.state === 'passed') {
      nativeBridge.announceStatusCue({ kind: 'build-passed' });
    } else if (watch.state === 'failed') {
      nativeBridge.announceStatusCue({ kind: 'build-failed' });
    }
  }
  for (const key of [...trackedCiCueStates.keys()]) {
    if (!seenKeys.has(key)) {
      trackedCiCueStates.delete(key);
    }
  }
}

export function resetLiveActivitySyncState(): void {
  activeSignatures.clear();
  trackedCiKeys.clear();
  trackedCiCueStates.clear();
  lastPiPSignature = null;
}

export interface PiPStatusSummaryInput {
  readonly runningAgents: number;
  readonly pendingApprovals: number;
  readonly codingRunning?: number | undefined;
  readonly pocketRunning?: number | undefined;
  readonly codingNeedYou?: number | undefined;
  readonly pocketNeedYou?: number | undefined;
  readonly ciItems: readonly CiBuildWatchLike[];
  readonly startedAtEpochSec?: number | null | undefined;
}

/**
 * PA-358: Derives a strictly privacy-minimal `NativePiPStatusSyncPayload`
 * (closed enums & bounded counts only) for the FreeDev PiP mini-monitor.
 */
export function buildPiPStatusPayload(input: PiPStatusSummaryInput): NativePiPStatusSyncPayload {
  const runningAgents = Math.max(0, Math.min(999, Math.trunc(input.runningAgents || 0)));
  const pendingApprovals = Math.max(0, Math.min(999, Math.trunc(input.pendingApprovals || 0)));

  let ciPhase: NativePiPStatusCiPhase | undefined;
  let hasRunningCi = false;
  let hasFailedCi = false;
  let hasPassedCi = false;
  for (const watch of input.ciItems) {
    if (watch.state === 'failed') hasFailedCi = true;
    else if (watch.state === 'running' || watch.state === 'queued' || watch.state === 'waiting') {
      hasRunningCi = true;
    } else if (watch.state === 'passed') hasPassedCi = true;
  }
  if (hasFailedCi) ciPhase = 'failed';
  else if (hasRunningCi) ciPhase = 'running';
  else if (hasPassedCi) ciPhase = 'passed';

  let agentKind: NativeApprovalAgentKind = 'coding';
  if (pendingApprovals > 0) {
    if ((input.pocketNeedYou ?? 0) > 0 && (input.codingNeedYou ?? 0) === 0) {
      agentKind = 'pocket';
    }
  } else if (runningAgents > 0) {
    if ((input.pocketRunning ?? 0) > 0 && (input.codingRunning ?? 0) === 0) {
      agentKind = 'pocket';
    }
  }

  let activeKind: NativePiPStatusSourceKind = 'idle';
  let phase: NativePiPStatusPhase = 'idle';
  if (pendingApprovals > 0) {
    activeKind = 'agent';
    phase = 'waiting_approval';
  } else if (runningAgents > 0) {
    activeKind = 'agent';
    phase = 'running';
  } else if (ciPhase) {
    activeKind = 'ci';
    phase = ciPhase;
  }

  const startedAtEpochSec =
    runningAgents > 0 &&
    typeof input.startedAtEpochSec === 'number' &&
    Number.isFinite(input.startedAtEpochSec) &&
    input.startedAtEpochSec >= 0
      ? Math.trunc(input.startedAtEpochSec)
      : undefined;

  return {
    activeKind,
    agentKind,
    phase,
    pendingApprovals,
    runningAgents,
    ...(ciPhase ? { ciPhase } : {}),
    ...(startedAtEpochSec !== undefined ? { startedAtEpochSec } : {}),
  };
}

/**
 * PA-358: Synchronizes strictly generic agent/approval/CI status into the
 * FreeDev PiP mini-monitor (`syncPiPStatus`), deduplicating identical updates.
 * Strict no-op in regular browsers.
 */
export function usePiPStatusSync(
  input: {
    readonly enabled: boolean;
    readonly runningAgents: number;
    readonly pendingApprovals: number;
    readonly codingRunning?: number | undefined;
    readonly pocketRunning?: number | undefined;
    readonly codingNeedYou?: number | undefined;
    readonly pocketNeedYou?: number | undefined;
    readonly ciItems: readonly CiBuildWatchLike[];
  },
): void {
  const startedAtRef = useRef<number | null>(null);
  const {
    enabled,
    runningAgents,
    pendingApprovals,
    codingRunning,
    pocketRunning,
    codingNeedYou,
    pocketNeedYou,
    ciItems,
  } = input;

  useEffect(() => {
    if (!enabled || !nativeBridge.capabilities.pipStatusMonitor) return;
    if (runningAgents > 0) {
      if (startedAtRef.current === null) {
        startedAtRef.current = Math.floor(Date.now() / 1000);
      }
    } else {
      startedAtRef.current = null;
    }
    const payload = buildPiPStatusPayload({
      runningAgents,
      pendingApprovals,
      codingRunning,
      pocketRunning,
      codingNeedYou,
      pocketNeedYou,
      ciItems,
      startedAtEpochSec: startedAtRef.current,
    });
    const sig = `${payload.activeKind}|${payload.agentKind ?? ''}|${payload.phase}|${payload.pendingApprovals}|${payload.runningAgents}|${payload.ciPhase ?? ''}|${payload.startedAtEpochSec ?? ''}`;
    if (lastPiPSignature === sig) return;
    lastPiPSignature = sig;
    nativeBridge.syncPiPStatus(payload);
  }, [
    enabled,
    runningAgents,
    pendingApprovals,
    codingRunning,
    pocketRunning,
    codingNeedYou,
    pocketNeedYou,
    ciItems,
  ]);
}

/**
 * React hook synchronizing a coding session or Pocket Agent chat turn with
 * native Live Activities. Preserves a stable local start timestamp when the
 * server has not yet reported `startedAtMs`.
 */
export function useAgentTurnLiveActivity(input: AgentTurnLiveActivityInput): void {
  const { kind, targetId, hostId, busy, awaitingApproval, pendingApprovals, startedAtMs } = input;
  const localStartedRef = useRef<{ id: string; ms: number } | null>(null);

  useEffect(() => {
    if (!nativeBridge.capabilities.liveActivities) return;
    const isActive = busy || awaitingApproval || (pendingApprovals ?? 0) > 0;
    let effectiveStarted = startedAtMs ?? null;
    if (isActive) {
      if (effectiveStarted !== null && effectiveStarted > 0) {
        localStartedRef.current = { id: targetId, ms: effectiveStarted };
      } else if (localStartedRef.current?.id === targetId) {
        effectiveStarted = localStartedRef.current.ms;
      } else {
        const now = Date.now();
        localStartedRef.current = { id: targetId, ms: now };
        effectiveStarted = now;
      }
    } else if (localStartedRef.current?.id === targetId) {
      localStartedRef.current = null;
    }

    syncAgentTurnLiveActivity({
      kind,
      targetId,
      hostId,
      busy,
      awaitingApproval,
      pendingApprovals,
      startedAtMs: effectiveStarted,
    });
  }, [kind, targetId, hostId, busy, awaitingApproval, pendingApprovals, startedAtMs]);
}

/**
 * React hook synchronizing polled CI Build Watch items with native Live Activities.
 */
export function useCiBuildsLiveActivity(
  items: readonly CiBuildWatchLike[],
  options: { enabled: boolean },
): void {
  useEffect(() => {
    if (!options.enabled) return;
    if (nativeBridge.capabilities.liveActivities) {
      syncCiBuildsLiveActivity(items);
    }
    if (nativeBridge.capabilities.spokenCues) {
      syncCiBuildSpokenCues(items);
    }
  }, [items, options.enabled]);
}
