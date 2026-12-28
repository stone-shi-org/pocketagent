import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import type { HostRecord } from '../hosts/host-status.js';
import type { PocketAgentNativeBridge } from '../native-bridge.js';
import {
  ApprovalBannerSyncTracker,
  buildApprovalBannerUrl,
  deriveNativeNavState,
  fetchPendingApprovalBanners,
  handleNativeVoiceChromeAction,
  isViewingApprovalTarget,
  registerNativeVoiceSession,
  resetNativeChromeState,
  resolveNativeChromeApprovalAction,
} from './native-chrome.js';

function installMockNativeWindow(syncVoiceState = vi.fn()): {
  syncVoiceState: ReturnType<typeof vi.fn>;
} {
  const bridge: PocketAgentNativeBridge = {
    platform: 'ipados',
    appVersion: '0.1.0',
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: true,
      audioSession: true,
      pencilKit: false,
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight: false,
      haptics: true,
      nativeChrome: true,
      quickLook: false,
      commandPalette: false,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: true,
      spokenCues: true,
      attentionInbox: true,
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
    syncVoiceState,
  };
  (globalThis as unknown as { window: unknown }).window = {
    __pocketAgentNative: bridge,
  };
  return { syncVoiceState };
}

describe('native-chrome web coordinator (PA-348)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetNativeChromeState();
  });

  afterEach(() => {
    resetNativeChromeState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it('derives privacy-minimal nav state and collapses dock on chat, terminal, ink, breakout, and /code', () => {
    expect(
      deriveNativeNavState({
        route: { name: 'list' },
        isHub: true,
        activeSessionTransport: null,
        pendingApprovals: 2,
        runningAgents: 3,
      }),
    ).toEqual({
      routeKind: 'home',
      isHub: true,
      activeTab: 'home',
      pendingApprovals: 2,
      runningAgents: 3,
      showDock: true,
    });

    expect(
      deriveNativeNavState({
        route: { name: 'hub-agents' },
        isHub: true,
        activeSessionTransport: null,
        pendingApprovals: 1,
        runningAgents: 0,
      }),
    ).toMatchObject({ routeKind: 'agents', activeTab: 'agents', showDock: true });

    expect(
      deriveNativeNavState({
        route: { name: 'notes-vault', vaultId: 'v1', notePath: 'Daily.md' },
        isHub: false,
        activeSessionTransport: null,
        pendingApprovals: 0,
        runningAgents: 0,
      }),
    ).toMatchObject({ routeKind: 'notes', activeTab: 'notes', showDock: true });

    // Ink notebooks inside a vault collapse the dock so bottom Pencil strokes stay unobstructed.
    expect(
      deriveNativeNavState({
        route: { name: 'notes-vault', vaultId: 'v1', notePath: 'Planner.ink.md' },
        isHub: false,
        activeSessionTransport: null,
        pendingApprovals: 0,
        runningAgents: 0,
      }),
    ).toMatchObject({ routeKind: 'notes', activeTab: 'notes', showDock: false });

    expect(
      deriveNativeNavState({
        route: { name: 'ink-breakout', vaultId: 'v1', notePath: 'Planner.ink.md' },
        isHub: true,
        activeSessionTransport: null,
        pendingApprovals: 1,
        runningAgents: 2,
      }),
    ).toMatchObject({ routeKind: 'ink-breakout', showDock: false });

    expect(
      deriveNativeNavState({
        route: { name: 'terminal', sessionId: 's1' },
        isHub: false,
        activeSessionTransport: 'terminal',
        pendingApprovals: 0,
        runningAgents: 1,
      }),
    ).toMatchObject({ routeKind: 'terminal', showDock: false });

    expect(
      deriveNativeNavState({
        route: { name: 'terminal', sessionId: 's1' },
        isHub: false,
        activeSessionTransport: 'structured',
        pendingApprovals: 0,
        runningAgents: 1,
      }),
    ).toMatchObject({ routeKind: 'chat', showDock: false });

    expect(
      deriveNativeNavState({
        route: { name: 'list' },
        isHub: false,
        activeSessionTransport: null,
        pendingApprovals: 0,
        runningAgents: 0,
        pathname: '/code/',
      }),
    ).toMatchObject({ routeKind: 'other', showDock: false });
  });

  it('suppresses approval banner when viewing the target session and reconciles show/dismiss cleanly', () => {
    expect(
      isViewingApprovalTarget(
        { name: 'terminal', sessionId: 's1' },
        'dev01',
        { agentKind: 'coding', sessionId: 's1', hostId: 'dev01' },
      ),
    ).toBe(true);
    expect(
      isViewingApprovalTarget(
        { name: 'notes-breakout', vaultId: 'v1' },
        'dev01',
        { agentKind: 'coding', sessionId: 's1', hostId: 'dev01' },
      ),
    ).toBe(false);
    expect(
      isViewingApprovalTarget(
        { name: 'planner-chat', chatId: 'c1' },
        'local',
        { agentKind: 'pocket', sessionId: 'c1' },
      ),
    ).toBe(true);

    const showApprovalBanner = vi.fn();
    const dismissApprovalBanner = vi.fn();
    const tracker = new ApprovalBannerSyncTracker();

    const bannerA = {
      approvalId: 'ap-1',
      sessionId: 's1',
      hostId: 'dev01',
      agentKind: 'coding' as const,
      url: buildApprovalBannerUrl('coding', 's1', 'dev01'),
    };
    expect(bannerA.url).toBe('#/h/dev01/s/s1');

    // First reconcile emits showApprovalBanner once; subsequent identical poll does not re-emit.
    tracker.reconcile([bannerA], { showApprovalBanner, dismissApprovalBanner });
    tracker.reconcile([bannerA], { showApprovalBanner, dismissApprovalBanner });
    expect(showApprovalBanner).toHaveBeenCalledTimes(1);
    expect(dismissApprovalBanner).not.toHaveBeenCalled();

    // Acted-on approval is not re-shown while backend poll catches up.
    tracker.markActed('ap-1');
    tracker.reconcile([bannerA], { showApprovalBanner, dismissApprovalBanner });
    expect(showApprovalBanner).toHaveBeenCalledTimes(1);

    // Once resolved on backend, empty reconcile clears acted state cleanly.
    tracker.reconcile([], { showApprovalBanner, dismissApprovalBanner });

    // Navigating into target session filters it out and dismisses the active banner.
    tracker.reconcile([bannerA], { showApprovalBanner, dismissApprovalBanner });
    expect(showApprovalBanner).toHaveBeenCalledTimes(2);
    tracker.reconcile([], { showApprovalBanner, dismissApprovalBanner });
    expect(dismissApprovalBanner).toHaveBeenCalledWith({ approvalId: 'ap-1' });
  });

  it('fetches privacy-minimal pending approval banners only from hosts with needYou > 0', async () => {
    const hostRecord = {
      endpoint: { id: 'dev01', label: 'Dev 01', basePath: '/h/dev01' },
      hubHostId: 'dev01',
    } as unknown as HostRecord;
    const listSessions = vi.fn().mockResolvedValue({
      sessions: [
        { id: 'sess-1', pendingApprovalsCount: 1, pendingApprovalId: 'ap-sess-1' },
        { id: 'sess-2', pendingApprovalsCount: 1 }, // question without direct approvalId skipped
      ],
    });
    const listPlannerChats = vi.fn().mockResolvedValue({
      chats: [{ id: 'chat-9', awaitingApproval: true, pendingApprovalId: 'ap-plan-9' }],
    });

    const banners = await fetchPendingApprovalBanners({
      hosts: [hostRecord],
      hubData: {
        computedAt: 1,
        totals: {
          needYou: 2,
          running: 0,
          unread: 0,
          idle: 0,
          queued: 0,
          byKind: {
            coding: { needYou: 1, running: 0, unread: 0, idle: 0 },
            pocket: { needYou: 1, running: 0, unread: 0 },
          },
        },
        hosts: [
          {
            hostId: 'dev01',
            label: 'Dev 01',
            platform: null,
            online: true,
            fetchedAt: 1,
            status: 'ok',
            summary: {
              computedAt: 1,
              needYou: 2,
              running: 0,
              unread: 0,
              idle: 0,
              queued: 0,
              byKind: {
                coding: { needYou: 1, running: 0, unread: 0, idle: 0 },
                pocket: { needYou: 1, running: 0, unread: 0 },
              },
            },
          },
        ],
      },
      standaloneData: null,
      getClient: () => ({ listSessions, listPlannerChats }),
    });

    expect(banners).toEqual([
      {
        approvalId: 'ap-sess-1',
        sessionId: 'sess-1',
        hostId: 'dev01',
        agentKind: 'coding',
        url: '#/h/dev01/s/sess-1',
      },
      {
        approvalId: 'ap-plan-9',
        sessionId: 'chat-9',
        hostId: 'dev01',
        agentKind: 'pocket',
        url: '#/h/dev01/planner/chat-9',
      },
    ]);
  });

  it('resolves explicit approval Allow/Deny through existing session and planner endpoints with 409 in-app fallback', async () => {
    const hostRecord = {
      endpoint: { id: 'dev01', label: 'Dev 01', basePath: '/h/dev01' },
      hubHostId: 'dev01',
    } as unknown as HostRecord;
    const openTarget = vi.fn();
    const refreshSummary = vi.fn();
    const resolveSessionPermission = vi.fn().mockResolvedValue({ ok: true });
    const resolvePlannerApproval = vi.fn().mockImplementation(async (_id, _ap, _dec, onEvent) => {
      onEvent({ kind: 'turn_complete' });
    });

    // Coding agent explicit Allow
    await expect(
      resolveNativeChromeApprovalAction(
        {
          action: 'approval-allow',
          approvalId: 'ap-1',
          sessionId: 'sess-1',
          hostId: 'dev01',
          agentKind: 'coding',
        },
        {
          hosts: [hostRecord],
          openTarget,
          refreshSummary,
          getClient: () => ({ resolveSessionPermission, resolvePlannerApproval }),
        },
      ),
    ).resolves.toBe(true);
    expect(resolveSessionPermission).toHaveBeenCalledWith('sess-1', 'ap-1', 'allow');
    expect(refreshSummary).toHaveBeenCalledTimes(1);
    expect(openTarget).not.toHaveBeenCalled();

    // Coding agent 409 question_requires_in_app_answer -> opens session in-app
    resolveSessionPermission.mockRejectedValueOnce(new ApiError('Ask in app', 409, 'question_requires_in_app_answer'));
    await expect(
      resolveNativeChromeApprovalAction(
        {
          action: 'approval-allow',
          approvalId: 'ap-q',
          sessionId: 'sess-q',
          hostId: 'dev01',
          agentKind: 'coding',
        },
        {
          hosts: [hostRecord],
          openTarget,
          refreshSummary,
          getClient: () => ({ resolveSessionPermission, resolvePlannerApproval }),
        },
      ),
    ).resolves.toBe(false);
    expect(openTarget).toHaveBeenCalledWith('dev01', { name: 'terminal', sessionId: 'sess-q' });

    // Pocket Agent explicit Deny -> uses allow_once / deny on resolvePlannerApproval
    await expect(
      resolveNativeChromeApprovalAction(
        {
          action: 'approval-deny',
          approvalId: 'ap-p',
          sessionId: 'chat-5',
          hostId: 'dev01',
          agentKind: 'pocket',
        },
        {
          hosts: [hostRecord],
          openTarget,
          refreshSummary,
          getClient: () => ({ resolveSessionPermission, resolvePlannerApproval }),
        },
      ),
    ).resolves.toBe(true);
    expect(resolvePlannerApproval).toHaveBeenCalledWith(
      'chat-5',
      'ap-p',
      'deny',
      expect.any(Function),
    );

    // Explicit Open navigates without approving or denying
    openTarget.mockClear();
    resolveSessionPermission.mockClear();
    await expect(
      resolveNativeChromeApprovalAction(
        {
          action: 'approval-open',
          approvalId: 'ap-2',
          sessionId: 'sess-2',
          hostId: 'dev01',
          agentKind: 'coding',
        },
        {
          hosts: [hostRecord],
          openTarget,
          getClient: () => ({ resolveSessionPermission, resolvePlannerApproval }),
        },
      ),
    ).resolves.toBe(true);
    expect(resolveSessionPermission).not.toHaveBeenCalled();
    expect(openTarget).toHaveBeenCalledWith('dev01', { name: 'terminal', sessionId: 'sess-2' });
  });

  it('registers voice sessions, throttles level updates, and routes Voice HUD / AirPods mute & stop', () => {
    // No-op when not in native app
    (globalThis as unknown as { window: unknown }).window = {};
    const noopReg = registerNativeVoiceSession({
      mode: 'gemini-live',
      getMuted: () => false,
      setMuted: vi.fn(),
      stop: vi.fn(),
    });
    expect(handleNativeVoiceChromeAction({ action: 'voice-stop' })).toBe(false);
    noopReg.unregister();

    // Native app active
    const { syncVoiceState } = installMockNativeWindow();
    let muted = false;
    const setMuted = vi.fn((next: boolean) => {
      muted = next;
    });
    const stop = vi.fn();

    const reg = registerNativeVoiceSession({
      mode: 'gemini-live',
      getMuted: () => muted,
      setMuted,
      stop,
    });
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0,
    });

    reg.reportLevel(0.6);
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0.6,
    });

    // AirPods togglePlayPause mutes -> updates muted=true and zeroes level
    expect(handleNativeVoiceChromeAction({ action: 'voice-toggle-mute', source: 'remote-command' })).toBe(true);
    expect(muted).toBe(true);
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: true,
      level: 0,
    });

    // Explicit unmute -> restores muted=false
    expect(handleNativeVoiceChromeAction({ action: 'voice-unmute', source: 'remote-command' })).toBe(true);
    expect(muted).toBe(false);

    // Explicit stop invokes adapter stop()
    expect(handleNativeVoiceChromeAction({ action: 'voice-stop', source: 'voice-hud' })).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);

    // Unregister clears native Voice HUD cleanly
    reg.unregister();
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: false,
      mode: null,
      muted: false,
      level: 0,
    });
    expect(handleNativeVoiceChromeAction({ action: 'voice-stop' })).toBe(false);
  });

  it('forwards PA-356 playback levels, phase, transient captions, turn events, and voice-interrupt/ptt actions', () => {
    const { syncVoiceState } = installMockNativeWindow();
    let muted = false;
    const interrupt = vi.fn();
    const togglePushToTalk = vi.fn();

    const reg = registerNativeVoiceSession({
      mode: 'gemini-live',
      getMuted: () => muted,
      setMuted: (next) => {
        muted = next;
      },
      stop: vi.fn(),
      interrupt,
      togglePushToTalk,
    });

    reg.reportPhase('speaking');
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0,
      playbackLevel: 0,
      phase: 'speaking',
    });

    reg.reportPlaybackLevel(0.75);
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0,
      playbackLevel: 0.75,
      phase: 'speaking',
    });

    reg.reportCaption({ role: 'assistant', text: 'All green', isFinal: false, turnId: 't-1' });
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0,
      playbackLevel: 0.75,
      phase: 'speaking',
      caption: { role: 'assistant', text: 'All green', isFinal: false, turnId: 't-1' },
    });

    reg.reportTurnEvent('turn-complete');
    expect(syncVoiceState).toHaveBeenLastCalledWith({
      active: true,
      mode: 'gemini-live',
      muted: false,
      level: 0,
      playbackLevel: 0.75,
      phase: 'speaking',
      turnEvent: 'turn-complete',
    });

    expect(handleNativeVoiceChromeAction({ action: 'voice-interrupt', source: 'voice-mode' })).toBe(true);
    expect(interrupt).toHaveBeenCalledTimes(1);

    expect(handleNativeVoiceChromeAction({ action: 'voice-ptt-toggle', source: 'voice-mode' })).toBe(true);
    expect(togglePushToTalk).toHaveBeenCalledTimes(1);

    reg.unregister();
  });
});
