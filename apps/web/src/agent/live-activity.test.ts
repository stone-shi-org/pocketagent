import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PocketAgentNativeBridge } from '../native-bridge.js';
import {
  mapCiBuildStateToLiveActivityPhase,
  resetLiveActivitySyncState,
  syncAgentTurnLiveActivity,
  syncCiBuildsLiveActivity,
  type CiBuildWatchLike,
} from './live-activity.js';

function installMockBridge(liveActivities: boolean) {
  const syncLiveActivity = vi.fn();
  const endLiveActivity = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ios',
    appVersion: '0.1.0',
    capabilities: {
      localNotify: true,
      apns: liveActivities,
      multiWindow: false,
      audioSession: true,
      pencilKit: false,
      pdfInk: false,
      liveActivities,
      documentScanner: false,
      spotlight: false,
      haptics: false,
      nativeChrome: false,
      quickLook: false,
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
      liveTextScanner: false,
      pipStatusMonitor: false,
      diffViewer: false,
      terminalControls: false,
    },
    setAudioActive: vi.fn(),
    notify: vi.fn(),
    openWindow: vi.fn(),
    setTerminalFocused: vi.fn(),
    openServerSwitcher: vi.fn(),
    syncLiveActivity,
    endLiveActivity,
  };
  (globalThis as unknown as { window: unknown }).window = { __pocketAgentNative: bridge };
  return { syncLiveActivity, endLiveActivity };
}

function makeWatch(overrides: Partial<CiBuildWatchLike> & { id: string }): CiBuildWatchLike {
  return {
    state: 'queued',
    chatKind: 'session',
    sessionId: 'sess-1',
    chatId: null,
    pushedAt: 1_750_000_000_000,
    startedAt: null,
    builds: [],
    ...overrides,
  };
}

describe('live-activity web bridge coordinator (PA-338)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetLiveActivitySyncState();
  });

  afterEach(() => {
    resetLiveActivitySyncState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it('is a strict no-op when bridge is absent or liveActivities capability is false', () => {
    delete (globalThis as unknown as { window?: unknown }).window;
    expect(() =>
      syncAgentTurnLiveActivity({
        kind: 'session',
        targetId: 'sess-1',
        busy: true,
        awaitingApproval: false,
      }),
    ).not.toThrow();

    const { syncLiveActivity, endLiveActivity } = installMockBridge(false);
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: true,
      awaitingApproval: false,
    });
    syncCiBuildsLiveActivity([makeWatch({ id: 'w1', state: 'running' })]);
    expect(syncLiveActivity).not.toHaveBeenCalled();
    expect(endLiveActivity).not.toHaveBeenCalled();
  });

  it('tracks coding-agent turns across running -> waiting_approval -> running -> completed with dedup and generic titles', () => {
    const { syncLiveActivity, endLiveActivity } = installMockBridge(true);

    // Idle before any start -> no-op (never emits stray end)
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: false,
      awaitingApproval: false,
    });
    expect(syncLiveActivity).not.toHaveBeenCalled();
    expect(endLiveActivity).not.toHaveBeenCalled();

    // Start running
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      hostId: 'local', // stripped to undefined in standalone/default sentinel
      busy: true,
      awaitingApproval: false,
      startedAtMs: 1_750_000_000_000,
    });
    expect(syncLiveActivity).toHaveBeenCalledTimes(1);
    expect(syncLiveActivity).toHaveBeenLastCalledWith({
      activityKind: 'agent',
      targetId: 'sess-1',
      displayTitle: 'Coding Agent',
      deepLinkHash: '#/s/sess-1',
      phase: 'running',
      pendingApprovals: 0,
      startedAtEpochSec: 1_750_000_000,
    });

    // Identical re-render -> deduplicated
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: true,
      awaitingApproval: false,
      startedAtMs: 1_750_000_000_500, // same epoch second
    });
    expect(syncLiveActivity).toHaveBeenCalledTimes(1);

    // Parked on approval
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: true,
      awaitingApproval: true,
      pendingApprovals: 2,
      startedAtMs: 1_750_000_000_000,
    });
    expect(syncLiveActivity).toHaveBeenCalledTimes(2);
    expect(syncLiveActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'waiting_approval',
        pendingApprovals: 2,
      }),
    );

    // Approval resolved -> back to running
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: true,
      awaitingApproval: false,
      pendingApprovals: 0,
      startedAtMs: 1_750_000_000_000,
    });
    expect(syncLiveActivity).toHaveBeenCalledTimes(3);
    expect(syncLiveActivity).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'running',
        pendingApprovals: 0,
      }),
    );

    // Completed -> ends once
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: false,
      awaitingApproval: false,
    });
    expect(endLiveActivity).toHaveBeenCalledTimes(1);
    expect(endLiveActivity).toHaveBeenLastCalledWith({
      activityKind: 'agent',
      targetId: 'sess-1',
      phase: 'completed',
    });

    // Repeated idle -> no-op
    syncAgentTurnLiveActivity({
      kind: 'session',
      targetId: 'sess-1',
      busy: false,
      awaitingApproval: false,
    });
    expect(endLiveActivity).toHaveBeenCalledTimes(1);
  });

  it('tracks Pocket Agent chats with Hub hostId and planner deep link', () => {
    const { syncLiveActivity } = installMockBridge(true);
    syncAgentTurnLiveActivity({
      kind: 'planner',
      targetId: 'chat-42',
      hostId: 'mac02',
      busy: true,
      awaitingApproval: false,
      startedAtMs: 1_750_000_123_000,
    });
    expect(syncLiveActivity).toHaveBeenCalledWith({
      activityKind: 'agent',
      targetId: 'chat-42',
      hostId: 'mac02',
      displayTitle: 'Pocket Agent',
      deepLinkHash: '#/planner/chat-42',
      phase: 'running',
      pendingApprovals: 0,
      startedAtEpochSec: 1_750_000_123,
    });
  });

  it('maps and tracks CI Build Watch states across queued -> running -> passed/no-build, caps concurrency, and never leaks repo/branch text', () => {
    expect(mapCiBuildStateToLiveActivityPhase('waiting')).toBe('queued');
    expect(mapCiBuildStateToLiveActivityPhase('no-build')).toBe('no_build');

    const { syncLiveActivity, endLiveActivity } = installMockBridge(true);

    // Already-finished build on initial load -> not started
    syncCiBuildsLiveActivity([makeWatch({ id: 'old', state: 'passed' })]);
    expect(syncLiveActivity).not.toHaveBeenCalled();

    // Queued build starts with strictly generic title
    syncCiBuildsLiveActivity([
      makeWatch({
        id: 'w1',
        hostId: 'mac01',
        state: 'waiting',
        chatKind: 'planner',
        chatId: 'pchat-9',
        sessionId: null,
        pushedAt: 1_750_000_000_000,
      }),
    ]);
    expect(syncLiveActivity).toHaveBeenLastCalledWith({
      activityKind: 'ci',
      targetId: 'w1',
      hostId: 'mac01',
      displayTitle: 'CI Build',
      deepLinkHash: '#/planner/pchat-9',
      phase: 'queued',
      pendingApprovals: 0,
      startedAtEpochSec: 1_750_000_000,
    });

    // Running with progress (uses min progress across parallel plans)
    syncCiBuildsLiveActivity([
      makeWatch({
        id: 'w1',
        hostId: 'mac01',
        state: 'running',
        startedAt: 1_750_000_010_000,
        builds: [
          {
            connectionId: 'c1',
            kind: 'bamboo',
            ciBaseUrl: 'https://ci.example.com',
            buildKey: 'SECRET-REPO-1',
            planKey: 'SECRET-REPO',
            buildNumber: 1,
            state: 'running',
            ciUrl: 'https://ci.example.com/1',
            startedAt: 1_750_000_010_000,
            finishedAt: null,
            durationMs: null,
            progressPct: 75,
          },
          {
            connectionId: 'c1',
            kind: 'bamboo',
            ciBaseUrl: 'https://ci.example.com',
            buildKey: 'SECRET-REPO-2',
            planKey: 'SECRET-REPO',
            buildNumber: 2,
            state: 'running',
            ciUrl: 'https://ci.example.com/2',
            startedAt: 1_750_000_010_000,
            finishedAt: null,
            durationMs: null,
            progressPct: 35,
          },
        ],
      }),
    ]);
    const runningCall = syncLiveActivity.mock.calls.at(-1)?.[0];
    expect(runningCall).toMatchObject({
      phase: 'running',
      progressPct: 35,
      displayTitle: 'CI Build',
    });
    expect(JSON.stringify(runningCall)).not.toContain('SECRET-REPO');

    // Finishes as no-build -> ends with no_build
    syncCiBuildsLiveActivity([makeWatch({ id: 'w1', hostId: 'mac01', state: 'no-build' })]);
    expect(endLiveActivity).toHaveBeenLastCalledWith({
      activityKind: 'ci',
      targetId: 'w1',
      hostId: 'mac01',
      phase: 'no_build',
    });

    // Concurrency cap (4 most recent active builds) + vanished cleanup
    syncLiveActivity.mockClear();
    endLiveActivity.mockClear();
    const five = [1, 2, 3, 4, 5].map((n) =>
      makeWatch({ id: `w${n}`, state: 'running', pushedAt: 1_750_000_000_000 + n * 1000 }),
    );
    syncCiBuildsLiveActivity(five);
    expect(syncLiveActivity).toHaveBeenCalledTimes(4);
    const startedIds = syncLiveActivity.mock.calls.map((c) => c[0].targetId).sort();
    expect(startedIds).toEqual(['w2', 'w3', 'w4', 'w5']);

    // All vanish -> ended immediately
    syncCiBuildsLiveActivity([]);
    expect(endLiveActivity).toHaveBeenCalledTimes(4);
    expect(endLiveActivity.mock.calls.every((c) => c[0].immediate === true)).toBe(true);
  });
});
