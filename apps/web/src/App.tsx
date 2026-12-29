import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useCiDockSummary } from './agent/ci-dock.js';
import {
  getActiveSessionTransport,
  resolveEffectiveSwipeBackEnabled,
  resolveNativeThemeSurface,
  resolveSwipeBackRoute,
  subscribeActiveSessionTransport,
} from './agent/ios-navigation.js';
import {
  resetLiveActivitySyncState,
  useCiBuildsLiveActivity,
  usePiPStatusSync,
} from './agent/live-activity.js';
import {
  ApprovalBannerSyncTracker,
  deriveNativeNavState,
  fetchPendingApprovalBanners,
  getLastNotesTarget,
  getMountedPendingApprovals,
  handleNativeVoiceChromeAction,
  isViewingApprovalTarget,
  rememberLastNotesTarget,
  resetNativeChromeState,
  resolveNativeChromeApprovalAction,
  subscribeMountedPendingApprovals,
} from './agent/native-chrome.js';
import { installSpotlightResyncReset, resetSpotlightSyncState } from './agent/spotlight.js';
import {
  installCommandPaletteResyncReset,
  resetCommandPaletteSyncState,
} from './agent/command-palette.js';
import {
  installOfflineNotesResyncReset,
  resetOfflineNotesSyncState,
} from './notes/offline-cache.js';
import {
  deriveNativeWindowTitle,
  getActiveWindowContextTitle,
  resetActiveWindowContextTitle,
  subscribeActiveWindowContextTitle,
  windowTitleScopeKey,
} from './agent/window-title.js';
import { registerAudioUnlockListeners } from './audio/audio-context.js';
import {
  NATIVE_SURFACE_LIGHT,
  clearPendingDiffAskAgent,
  clearPendingOpenDailyNote,
  clearPendingVoiceAssist,
  consumePendingOpenDailyNote,
  consumePendingVoiceAssist,
  installNativeBridgeHandlers,
  isNativeApp,
  nativeBridge,
  requestNotesQuickCapture,
  requestPlannerChatVoiceStart,
  requestVoiceAssist,
  resetNativeKeepAwakeLeases,
  subscribeOpenDailyNote,
  subscribeVoiceAssist,
} from './native-bridge.js';
import { ApiError } from './api/client.js';
import { parseLocation, useHashRoute, type Route } from './hooks/useHashRoute.js';
import { LoginPage } from './pages/LoginPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { useIsDesktop } from './hooks/useMediaQuery.js';
import {
  AgentsFleetPage,
  ChatPreviewPage,
  ComposerPage,
  CronJobEditorPage,
  CronJobsPage,
  DesktopShell,
  HubAgentsDashboardPage,
  HubNotesSearchPage,
  HubTemplateEditorPage,
  HubTemplatesPage,
  HubTranscriptSearchPage,
  PlannerAgentEditorPage,
  PlannerChatPage,
  PlannerPage,
  ProvidersAndModelsPage,
  RecycleBinPage,
  SessionRoute,
  SettingsPage,
  TranscriptSearchPage,
  WebhookEditorPage,
  WebhooksPage,
  BrowserPage,
  BrowsersPage,
  NotesVaultPage,
} from './lazy-pages.js';
import { api } from './api/client.js';
import { flushPendingClientErrors } from './api/client-errors.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { useHostDirectory } from './hosts/directory.js';
import { buildRemoteHostLinks, type RemoteHostLinks } from './hosts/webhook-remote.js';
import { HostProvider, clientFor } from './hosts/HostContext.js';
import { currentHostId, resolveSelection } from './hosts/selected-host.js';
import { endpointFor, hostSegmentFor, type HostNav } from './hosts/HostNav.js';
import { findHostByManageId } from './hosts/host-status.js';
import { hubViewActive, isHubRoute } from './hosts/hub-view.js';
import { HubHomePage } from './pages/HubHomePage.js';
import { AgentStatusSheet } from './components/AgentStatusMiniPanel.js';
import { isInkNotebookPath, type AgentBuildWatch, type SendCiFailureResponse } from '@pocketagent/protocol';
import { useAgentSummary } from './hosts/useAgentSummary.js';
import { useCiBuilds } from './hosts/useCiBuilds.js';
import { useHubCiBuilds } from './hosts/useHubCiBuilds.js';
import { firstHostWithNeed, resolveFirstPendingApproval } from './hosts/pending-approval-link.js';

/** Shared fallback while a lazily-loaded page's chunk is still fetching —
    same spinner the auth check above uses, so there's no visual seam
    between "checking who you are" and "loading the page you asked for". */
function PageFallback(): JSX.Element {
  return <div className="spinner">Loading…</div>;
}

type AuthState = 'checking' | 'anonymous' | 'authenticated';

export function App(): JSX.Element {
  const [auth, setAuth] = useState<AuthState>('checking');
  const [hasPasskeys, setHasPasskeys] = useState(false);
  const [hasPasskeysOtherHost, setHasPasskeysOtherHost] = useState(false);

  const checkAuth = useCallback(() => {
    let cancelled = false;
    api
      .me()
      .then((me) => {
        if (cancelled) return;
        setHasPasskeys(me.hasPasskeys === true);
        setHasPasskeysOtherHost(me.hasPasskeysOtherHost === true);
        setAuth(me.authenticated ? 'authenticated' : 'anonymous');
      })
      .catch(() => {
        if (!cancelled) setAuth('anonymous');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => checkAuth(), [checkAuth]);

  const handleAnonymous = useCallback(() => {
    setAuth('checking');
    checkAuth();
  }, [checkAuth]);

  // PA-54 / PA-263: Unlock Web Audio on the very first user gesture (including
  // the login screen and Notes breakout windows, which now host the vault AI
  // chat panel and its voice/TTS features).
  useEffect(() => {
    return registerAudioUnlockListeners();
  }, []);

  // PA-335 / PA-349: Wire native iOS/iPadOS shell navigation, fallback keyboard
  // forwarding, and app-level Spotlight resync reset above the auth gate so
  // deep links land after sign-in and resync resets `lastSyncedSignature` even
  // on phone detail routes where `useHostFleet` is unmounted. Strict no-op in
  // regular browsers.
  useEffect(() => {
    const unsubBridge = installNativeBridgeHandlers();
    const unsubSpotlight = installSpotlightResyncReset();
    const unsubCommandPalette = installCommandPaletteResyncReset();
    const unsubOfflineNotes = installOfflineNotesResyncReset();
    return () => {
      unsubOfflineNotes();
      unsubCommandPalette();
      unsubSpotlight();
      unsubBridge();
    };
  }, []);

  useEffect(() => {
    if (auth === 'authenticated') {
      void flushPendingClientErrors();
      nativeBridge.setAuthenticated(true);
    } else if (auth === 'anonymous') {
      resetLiveActivitySyncState();
      resetSpotlightSyncState();
      resetCommandPaletteSyncState();
      resetOfflineNotesSyncState();
      resetNativeChromeState();
      resetNativeKeepAwakeLeases();
      resetActiveWindowContextTitle();
      clearPendingVoiceAssist();
      clearPendingOpenDailyNote();
      clearPendingDiffAskAgent();
      nativeBridge.syncVoiceState({ active: false, mode: null, muted: false, level: 0 });
      nativeBridge.syncNavState({
        routeKind: 'other',
        isHub: false,
        activeTab: null,
        pendingApprovals: 0,
        runningAgents: 0,
        showDock: false,
      });
      nativeBridge.setWindowTitle({ title: 'PocketAgent' });
      nativeBridge.setSwipeBackEnabled(false);
      nativeBridge.setThemeSurface(NATIVE_SURFACE_LIGHT);
      nativeBridge.setAuthenticated(false);
    } else {
      nativeBridge.setWindowTitle({ title: 'PocketAgent' });
      nativeBridge.setThemeSurface(NATIVE_SURFACE_LIGHT);
    }
  }, [auth]);

  if (auth === 'checking') {
    return <div className="spinner">Loading…</div>;
  }

  if (auth === 'anonymous') {
    return (
      <LoginPage
        hasPasskeys={hasPasskeys}
        hasPasskeysOtherHost={hasPasskeysOtherHost}
        onAuthenticated={() => setAuth('authenticated')}
      />
    );
  }

  // The host directory only exists for a signed-in operator (its very first
  // request is authenticated), and `useHostDirectory` owns timers — so it lives
  // below the auth gate in its own component rather than being started and torn
  // down around the login screen.
  return <AuthenticatedApp onAnonymous={handleAnonymous} />;
}

function AuthenticatedApp({ onAnonymous }: { onAnonymous: () => void }): JSX.Element {
  const [route, navigate, , hashHostId] = useHashRoute();
  const isBreakout = route.name === 'notes-breakout' || route.name === 'ink-breakout';
  const desktop = useIsDesktop();
  const directory = useHostDirectory();

  // PA-347: Keep native left-edge swipe-back enabled only on safe detail routes
  // (strictly disabled on Notes vaults, Ink notebooks/breakouts, xterm.js
  // terminals, /code/, and top-level home routes) and route `action: 'back'`
  // events from the native gesture back through `useHashRoute`.
  const activeSessionId = route.name === 'terminal' ? route.sessionId : null;
  const activeSessionTransport = useSyncExternalStore(
    subscribeActiveSessionTransport,
    () => getActiveSessionTransport(activeSessionId),
    () => null,
  );
  const currentPathname = typeof window !== 'undefined' ? window.location.pathname : '';
  const swipeBackEnabled = resolveEffectiveSwipeBackEnabled(
    route,
    activeSessionTransport,
    currentPathname,
  );
  const nativeThemeSurface = resolveNativeThemeSurface(route, activeSessionTransport, {
    desktop,
    pathname: currentPathname,
  });

  useEffect(() => {
    if (!isNativeApp()) return;
    nativeBridge.setSwipeBackEnabled(swipeBackEnabled);
    nativeBridge.setThemeSurface(nativeThemeSurface);

    const resyncOnForeground = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        nativeBridge.setSwipeBackEnabled(swipeBackEnabled);
        nativeBridge.setThemeSurface(nativeThemeSurface);
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', resyncOnForeground);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', resyncOnForeground);
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', resyncOnForeground);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', resyncOnForeground);
      }
    };
  }, [swipeBackEnabled, nativeThemeSurface]);

  useEffect(() => {
    if (!isNativeApp()) return;
    return nativeBridge.onNavigate((detail) => {
      if (detail.action !== 'back') return;
      if (!swipeBackEnabled) return;
      const target = resolveSwipeBackRoute(route);
      if (!target) return;
      if ('hostId' in target) {
        navigate(target.route, { hostId: target.hostId ?? null });
      } else {
        navigate(target.route);
      }
    });
  }, [route, navigate, swipeBackEnabled]);

  /** Any 401 from anywhere in the app drops us back to the login screen. */
  const handleApiError = useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.isUnauthorized) onAnonymous();
    },
    [onAnonymous],
  );

  const bannerTrackerRef = useRef<ApprovalBannerSyncTracker | null>(null);
  if (!bannerTrackerRef.current) {
    bannerTrackerRef.current = new ApprovalBannerSyncTracker();
  }

  const logout = useCallback(async () => {
    resetLiveActivitySyncState();
    resetSpotlightSyncState();
    resetCommandPaletteSyncState();
    resetOfflineNotesSyncState();
    bannerTrackerRef.current?.reset(nativeBridge, true);
    resetNativeChromeState();
    resetNativeKeepAwakeLeases();
    resetActiveWindowContextTitle();
    clearPendingDiffAskAgent();
    nativeBridge.syncVoiceState({ active: false, mode: null, muted: false, level: 0 });
    nativeBridge.syncNavState({
      routeKind: 'other',
      isHub: false,
      activeTab: null,
      pendingApprovals: 0,
      runningAgents: 0,
      showDock: false,
    });
    nativeBridge.setWindowTitle({ title: 'PocketAgent' });
    nativeBridge.setThemeSurface(NATIVE_SURFACE_LIGHT);
    nativeBridge.setAuthenticated(false);
    try {
      await api.logout();
    } finally {
      onAnonymous();
      navigate({ name: 'list' }, { hostId: null });
    }
  }, [navigate, onAnonymous]);

  const hosts = directory.hosts;
  const selection = useMemo(
    () => resolveSelection(hashHostId, route, hosts),
    [hashHostId, route, hosts],
  );

  // PA-171: webhook deliveries that ran on another host open there.
  const remoteHosts = useMemo(
    () =>
      buildRemoteHostLinks(directory.source, hosts, (routingId, target) =>
        navigate(target, { hostId: hostSegmentFor(hosts, routingId, target) }),
      ),
    [directory.source, hosts, navigate],
  );

  const nav = useMemo<HostNav>(
    () => ({
      selection,
      hosts,
      endpointFor: (hostId) => endpointFor(hosts, hostId),
      goToHost: (hostId) =>
        navigate(
          { name: 'list' },
          { hostId: hostId === null ? null : hostSegmentFor(hosts, hostId, { name: 'list' }) },
        ),
      openOn: (hostId, target) =>
        navigate(target, { hostId: hostSegmentFor(hosts, hostId, target) }),
    }),
    [selection, hosts, navigate],
  );

  // PA-110: a Hub with no hosts *is* on its Hub page, in the URL too — not
  // merely rendering it as a fallback. Otherwise adding the first host from
  // that page flips `hubViewActive` off mid-task and drops the operator onto
  // an "all hosts" view they never asked for, with the page they were using
  // gone. An effect rather than a navigate during render, for the reason
  // `UnknownHost` gives; the fallback in `hubViewActive` covers the one frame
  // before it runs.
  const hostless = directory.ready && directory.source === 'hub' && hosts.length === 0;
  useEffect(() => {
    if (hostless && !isHubRoute(route)) navigate({ name: 'hub' }, { hostId: null });
  }, [hostless, route, navigate]);

  // PA-252: Phone header LIVE pill + bottom sheet, backed by the same shared
  // poller (`useAgentSummary`) as the Hub dashboard and desktop mini panel.
  // PA-255 / PA-263: Disabled in Notes breakout windows in regular browsers;
  // PA-348 shares the ref-counted poller inside the native iOS/iPadOS shell to
  // drive the bottom dock badge, floating approval banner, and iPad breakout pill.
  const nativeChromeEnabled = isNativeApp();
  const phoneLiveEnabled = directory.ready && !desktop && !isBreakout;
  const phoneHubMode = directory.source === 'hub';
  const phoneSummary = useAgentSummary({
    source: phoneHubMode ? 'hub' : 'standalone',
    enabled: directory.ready && (phoneLiveEnabled || nativeChromeEnabled),
    onApiError: handleApiError,
  });
  const phoneHostId = currentHostId(selection, hosts);
  const phoneEndpoint = useMemo(() => endpointFor(hosts, phoneHostId), [hosts, phoneHostId]);

  // PA-350: Keep iPad Stage Manager / App Switcher scene titles aligned with
  // the active route, host, and session/note title (strict no-op in browsers).
  const activeTitleScopeKey = windowTitleScopeKey(route);
  const activeWindowContext = useSyncExternalStore(
    subscribeActiveWindowContextTitle,
    () => getActiveWindowContextTitle(activeTitleScopeKey),
    () => null,
  );
  const activeWindowHostLabel = useMemo(() => {
    if (!phoneHubMode) return null;
    if (route.name === 'list' && selection.mode === 'all') return null;
    return hosts.find((candidate) => candidate.endpoint.id === phoneHostId)?.label ?? null;
  }, [phoneHubMode, route.name, selection.mode, hosts, phoneHostId]);
  const nativeWindowTitle = useMemo(
    () =>
      deriveNativeWindowTitle({
        route,
        isHub: phoneHubMode,
        hostLabel: activeWindowHostLabel,
        context: activeWindowContext,
      }),
    [route, phoneHubMode, activeWindowHostLabel, activeWindowContext],
  );

  useEffect(() => {
    if (!nativeChromeEnabled || !directory.ready) return;
    nativeBridge.setWindowTitle(nativeWindowTitle);
    const resyncOnForeground = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        nativeBridge.setWindowTitle(nativeWindowTitle);
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', resyncOnForeground);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', resyncOnForeground);
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', resyncOnForeground);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', resyncOnForeground);
      }
    };
  }, [nativeChromeEnabled, directory.ready, nativeWindowTitle]);

  // PA-348: Remember the last visited Notes vault so the native dock's Notes tab
  // reopens it directly.
  useEffect(() => {
    if (
      route.name === 'notes-vault' ||
      route.name === 'notes-breakout' ||
      route.name === 'ink-breakout'
    ) {
      rememberLastNotesTarget({
        hostId: hashHostId,
        vaultId: route.vaultId,
        ...(route.notePath ? { notePath: route.notePath } : {}),
      });
    }
  }, [route, hashHostId]);

  // PA-348: Sync privacy-minimal nav state (closed enums & counts only) to native
  // SwiftUI glass chrome (`NativeBottomDockView` & iPad `LiveStatusPillView`).
  const nativeNavState = useMemo(
    () =>
      deriveNativeNavState({
        route,
        isHub: phoneHubMode,
        activeSessionTransport,
        pendingApprovals: phoneSummary.totals?.needYou ?? 0,
        runningAgents: phoneSummary.totals?.running ?? 0,
        pathname: currentPathname,
      }),
    [
      route,
      phoneHubMode,
      activeSessionTransport,
      phoneSummary.totals?.needYou,
      phoneSummary.totals?.running,
      currentPathname,
    ],
  );

  useEffect(() => {
    if (!nativeChromeEnabled || !directory.ready) return;
    nativeBridge.syncNavState(nativeNavState);
    const resyncOnForeground = (): void => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        nativeBridge.syncNavState(nativeNavState);
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', resyncOnForeground);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', resyncOnForeground);
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', resyncOnForeground);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', resyncOnForeground);
      }
    };
  }, [nativeChromeEnabled, directory.ready, nativeNavState]);

  // PA-348: Reconcile floating native approval banners for approvals arriving
  // while viewing Notes, Ink, or another session (combining mounted background
  // panes with lightweight host summary lookup when `needYou > 0`).
  const [mountedApprovalsSeq, setMountedApprovalsSeq] = useState(0);
  useEffect(() => {
    if (!nativeChromeEnabled) return;
    return subscribeMountedPendingApprovals(() => setMountedApprovalsSeq((n) => n + 1));
  }, [nativeChromeEnabled]);

  useEffect(() => {
    if (!nativeChromeEnabled || !directory.ready) return;
    let cancelled = false;
    const tracker = bannerTrackerRef.current!;

    const syncBanners = async (): Promise<void> => {
      const merged = new Map<string, ReturnType<typeof getMountedPendingApprovals>[number]>();
      for (const item of getMountedPendingApprovals()) {
        merged.set(item.approvalId, item);
      }
      if ((phoneSummary.totals?.needYou ?? 0) > 0) {
        const fetched = await fetchPendingApprovalBanners({
          hosts,
          hubData: phoneSummary.hubData,
          standaloneData: phoneSummary.standaloneData,
        });
        for (const item of fetched) {
          merged.set(item.approvalId, item);
        }
      }
      if (cancelled) return;
      const filtered = [...merged.values()].filter(
        (banner) => !isViewingApprovalTarget(route, phoneHostId, banner),
      );
      tracker.reconcile(filtered, nativeBridge);
    };

    void syncBanners();
    return () => {
      cancelled = true;
    };
  }, [
    nativeChromeEnabled,
    directory.ready,
    hosts,
    phoneHostId,
    phoneSummary.hubData,
    phoneSummary.standaloneData,
    phoneSummary.totals?.needYou,
    phoneSummary.lastUpdatedAt,
    route,
    mountedApprovalsSeq,
  ]);

  // PA-353: Handle `pocketagent://voice` and `pocketagent://daily-note` native
  // deep-link actions (from iOS 18+ Control Center / Lock Screen controls and
  // Home Screen widget pinned shortcuts) once authenticated and the host
  // directory is ready. Strict no-op in regular browsers.
  useEffect(() => {
    if (!isNativeApp() || !directory.ready) return;

    const resolveTargetHostId = (): string => {
      const hashHost =
        typeof window !== 'undefined' ? parseLocation(window.location.hash).hostId : null;
      if (hashHost && hosts.some((h) => h.endpoint.id === hashHost)) {
        return hashHost;
      }
      return phoneHostId;
    };

    const runVoiceAssist = (): void => {
      if (!consumePendingVoiceAssist()) return;
      if (route.name === 'planner-chat') {
        requestPlannerChatVoiceStart(route.chatId);
        return;
      }
      const targetHostId = resolveTargetHostId();
      const targetApi = clientFor(nav.endpointFor(targetHostId));
      void (async () => {
        try {
          const [{ workspaces }, { chats }] = await Promise.all([
            targetApi.listPlannerWorkspaces(),
            targetApi.listPlannerChats(),
          ]);
          const geminiWorkspaceIds = new Set(
            workspaces.filter((w) => w.liveProvider === 'gemini-live').map((w) => w.id),
          );
          const eligibleChats = chats
            .filter((c) => !c.parentChatId && !c.cronJobId && !c.docWorkspaceId)
            .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
          const preferredChat =
            eligibleChats.find((c) => c.workspaceId !== null && geminiWorkspaceIds.has(c.workspaceId)) ??
            eligibleChats[0];

          if (preferredChat) {
            requestPlannerChatVoiceStart(preferredChat.id);
            nav.openOn(targetHostId, { name: 'planner-chat', chatId: preferredChat.id });
            return;
          }

          const preferredWorkspace =
            workspaces.find((w) => w.liveProvider === 'gemini-live') ??
            workspaces.find((w) => w.isDefault) ??
            workspaces[0];
          const created = await targetApi.createPlannerChat(
            preferredWorkspace ? { workspaceId: preferredWorkspace.id } : {},
          );
          requestPlannerChatVoiceStart(created.id);
          nav.openOn(targetHostId, { name: 'planner-chat', chatId: created.id });
        } catch (err) {
          handleApiError(err);
        }
      })();
    };

    const runOpenDailyNote = (): void => {
      if (!consumePendingOpenDailyNote()) return;
      if (route.name === 'notes-vault' && route.date === 'today') return;
      const targetHostId = resolveTargetHostId();
      const recent = getLastNotesTarget();
      if (recent && (!recent.hostId || recent.hostId === targetHostId)) {
        nav.openOn(targetHostId, { name: 'notes-vault', vaultId: recent.vaultId, date: 'today' });
        return;
      }
      const targetApi = clientFor(nav.endpointFor(targetHostId));
      void (async () => {
        try {
          const { vaults } = await targetApi.listVaults();
          const first = vaults[0];
          if (first) {
            nav.openOn(targetHostId, { name: 'notes-vault', vaultId: first.id, date: 'today' });
            return;
          }
        } catch (err) {
          handleApiError(err);
        }
        navigate({ name: 'list' });
      })();
    };

    runVoiceAssist();
    runOpenDailyNote();
    const unsubVoice = subscribeVoiceAssist(runVoiceAssist);
    const unsubDaily = subscribeOpenDailyNote(runOpenDailyNote);
    return () => {
      unsubVoice();
      unsubDaily();
    };
  }, [directory.ready, hosts, phoneHostId, nav, navigate, route, handleApiError]);

  // PA-348: Dispatch Native -> Web chrome actions (dock taps, quick capture,
  // approval banner Open/Allow/Deny, Voice HUD & AirPods controls, iPad pill).
  useEffect(() => {
    if (!nativeChromeEnabled) return;
    return nativeBridge.onNativeChromeAction((detail) => {
      switch (detail.action) {
        case 'dock-tab': {
          if (detail.tab === 'home') {
            navigate({ name: 'list' });
          } else if (detail.tab === 'agents') {
            if (phoneHubMode) navigate({ name: 'hub-agents' }, { hostId: null });
            else navigate({ name: 'agents' });
          } else if (detail.tab === 'hub') {
            if (phoneHubMode) navigate({ name: 'hub' }, { hostId: null });
          } else if (detail.tab === 'notes') {
            const recent = getLastNotesTarget();
            if (recent) {
              navigate(
                recent.notePath
                  ? { name: 'notes-vault', vaultId: recent.vaultId, notePath: recent.notePath }
                  : { name: 'notes-vault', vaultId: recent.vaultId },
                { hostId: recent.hostId },
              );
              return;
            }
            void (async () => {
              try {
                const { vaults } = await clientFor(phoneEndpoint).listVaults();
                const first = vaults[0];
                if (first) {
                  navigate({ name: 'notes-vault', vaultId: first.id });
                  return;
                }
              } catch {
                // Fall back to home if vault list is unavailable.
              }
              navigate({ name: 'list' });
            })();
          }
          break;
        }
        case 'quick-capture': {
          if (!desktop && route.name !== 'list') {
            navigate({ name: 'list' });
          }
          requestNotesQuickCapture();
          break;
        }
        case 'status-pill-open-agents': {
          if (phoneHubMode) navigate({ name: 'hub-agents' }, { hostId: null });
          else navigate({ name: 'agents' });
          break;
        }
        case 'approval-open':
        case 'approval-allow':
        case 'approval-deny': {
          if (detail.approvalId) {
            bannerTrackerRef.current?.markActed(detail.approvalId);
          }
          void resolveNativeChromeApprovalAction(detail, {
            hosts,
            openTarget: (targetHostId, targetRoute) => nav.openOn(targetHostId, targetRoute),
            refreshSummary: () => void phoneSummary.refresh(),
            onApiError: handleApiError,
          });
          break;
        }
        case 'voice-toggle-mute':
        case 'voice-mute':
        case 'voice-unmute':
        case 'voice-stop':
        case 'voice-interrupt':
        case 'voice-ptt-toggle':
        case 'voice-mode-close': {
          handleNativeVoiceChromeAction(detail);
          break;
        }
        case 'voice-start': {
          if (!handleNativeVoiceChromeAction(detail)) {
            requestVoiceAssist();
          }
          break;
        }
      }
    });
  }, [
    nativeChromeEnabled,
    desktop,
    route.name,
    phoneHubMode,
    phoneEndpoint,
    hosts,
    nav,
    navigate,
    phoneSummary,
    handleApiError,
  ]);
  const phoneCiBuilds = useCiBuilds({
    endpoint: phoneEndpoint,
    enabled: phoneLiveEnabled && !phoneHubMode,
    onApiError: handleApiError,
  });
  const phoneHubCiBuilds = useHubCiBuilds({
    enabled: phoneLiveEnabled && phoneHubMode,
    onApiError: handleApiError,
  });

  // PA-357: Keep open SPA counts & CI status immediately fresh after triage
  // actions submitted directly from the native SwiftUI Attention Inbox.
  useEffect(() => {
    if (!nativeChromeEnabled) return;
    return nativeBridge.onAttentionInboxAction((detail) => {
      if (detail.kind === 'approval-resolved') {
        if (detail.approvalId) {
          bannerTrackerRef.current?.markActed(detail.approvalId);
        }
        void phoneSummary.refresh();
      } else if (detail.kind === 'ci-failure-sent') {
        void phoneSummary.refresh();
        if (phoneHubMode) {
          void phoneHubCiBuilds.refresh();
        } else {
          void phoneCiBuilds.refresh();
        }
      }
    });
  }, [nativeChromeEnabled, phoneHubMode, phoneSummary, phoneCiBuilds, phoneHubCiBuilds]);

  const [phoneStatusSheetOpen, setPhoneStatusSheetOpen] = useState(false);

  const openPhoneBuildChat = useCallback(
    (watch: AgentBuildWatch) => {
      const target: Route | null =
        watch.chatKind === 'planner' && watch.chatId
          ? { name: 'planner-chat', chatId: watch.chatId }
          : watch.sessionId
            ? { name: 'terminal', sessionId: watch.sessionId }
            : watch.conversationId
              ? { name: 'chat', conversationId: watch.conversationId }
              : null;
      if (!target) return;
      if (phoneHubMode && watch.hostId) {
        const routingHostId =
          findHostByManageId(hosts, watch.hostId)?.endpoint.id ?? watch.hostId;
        nav.openOn(routingHostId, target);
        return;
      }
      navigate(target);
    },
    [hosts, nav, navigate, phoneHubMode],
  );

  const sendPhoneBuildFailure = useCallback(
    async (watch: AgentBuildWatch): Promise<SendCiFailureResponse> => {
      const targetEndpoint =
        phoneHubMode && watch.hostId
          ? {
              id: watch.hostId,
              label: watch.hostLabel ?? watch.hostId,
              basePath: `/h/${encodeURIComponent(watch.hostId)}`,
            }
          : phoneEndpoint;
      try {
        const res = await clientFor(targetEndpoint).sendCiBuildFailure(watch.id);
        void (phoneHubMode ? phoneHubCiBuilds.refresh() : phoneCiBuilds.refresh());
        const nextWatch: AgentBuildWatch =
          res.chatKind === 'session' && res.sessionId
            ? { ...watch, sessionId: res.sessionId }
            : res.chatKind === 'planner' && res.chatId
              ? { ...watch, chatId: res.chatId }
              : watch;
        openPhoneBuildChat(nextWatch);
        return res;
      } catch (err) {
        handleApiError(err);
        throw err;
      }
    },
    [
      handleApiError,
      openPhoneBuildChat,
      phoneCiBuilds,
      phoneEndpoint,
      phoneHubCiBuilds,
      phoneHubMode,
    ],
  );

  const openPhoneFirstPendingApproval = useCallback(async () => {
    const target = await resolveFirstPendingApproval({
      hosts,
      hubData: phoneSummary.hubData,
      standaloneData: phoneSummary.standaloneData,
    });
    if (target) {
      nav.openOn(target.hostId, target.route);
      return;
    }
    const fallbackHost = firstHostWithNeed(
      hosts,
      phoneSummary.hubData,
      phoneSummary.standaloneData,
    );
    if (fallbackHost) {
      nav.openOn(fallbackHost, { name: 'agents' });
    } else if (phoneHubMode) {
      navigate({ name: 'hub-agents' }, { hostId: null });
    } else {
      navigate({ name: 'agents' });
    }
  }, [hosts, phoneSummary.hubData, phoneSummary.standaloneData, nav, phoneHubMode, navigate]);

  const handleGoList = useCallback(() => navigate({ name: 'list' }), [navigate]);
  const handleBreakoutComposeNoop = useCallback(() => undefined, []);

  const phoneCiItems = phoneHubMode ? phoneHubCiBuilds.items : phoneCiBuilds.items;
  const phoneCiDock = useCiDockSummary(phoneCiItems);
  useCiBuildsLiveActivity(phoneCiItems, { enabled: phoneLiveEnabled });
  usePiPStatusSync({
    enabled: phoneLiveEnabled,
    runningAgents: phoneSummary.totals?.running ?? 0,
    pendingApprovals: phoneSummary.totals?.needYou ?? 0,
    codingRunning: phoneSummary.totals?.byKind.coding.running,
    pocketRunning: phoneSummary.totals?.byKind.pocket.running,
    codingNeedYou: phoneSummary.totals?.byKind.coding.needYou,
    pocketNeedYou: phoneSummary.totals?.byKind.pocket.needYou,
    ciItems: phoneCiItems,
  });
  const phoneLiveStatus = phoneLiveEnabled
    ? {
        totals: phoneSummary.totals,
        ciDock: phoneCiDock,
        onOpen: () => setPhoneStatusSheetOpen(true),
      }
    : null;

  const phoneHostLabel =
    hosts.find((candidate) => candidate.endpoint.id === phoneHostId)?.label ??
    null;

  const phoneStatusSheet =
    phoneLiveEnabled && phoneStatusSheetOpen ? (
      <AgentStatusSheet
        mode={phoneHubMode ? 'hub' : 'standalone'}
        hubData={phoneSummary.hubData}
        standaloneData={phoneSummary.standaloneData}
        totals={phoneSummary.totals}
        loading={phoneSummary.loading}
        error={phoneSummary.error}
        hostLabel={phoneHostLabel}
        ciBuilds={phoneHubMode ? phoneHubCiBuilds.items : phoneCiBuilds.items}
        {...(phoneHubMode ? { ciBuildsHosts: phoneHubCiBuilds.hosts } : {})}
        onOpenBuildChat={openPhoneBuildChat}
        onSendBuildFailure={sendPhoneBuildFailure}
        onMarkBuildsSeen={(ids: string[]) =>
          void (phoneHubMode ? phoneHubCiBuilds.markSeen(ids) : phoneCiBuilds.markSeen(ids))
        }
        onExpand={() => {
          if (phoneHubMode) navigate({ name: 'hub-agents' }, { hostId: null });
          else navigate({ name: 'agents' });
        }}
        onOpenHostAgents={(hostId) => navigate({ name: 'agents' }, { hostId })}
        onOpenStandaloneAgents={() => navigate({ name: 'agents' })}
        onOpenFirstNeed={() => void openPhoneFirstPendingApproval()}
        onClose={() => setPhoneStatusSheetOpen(false)}
      />
    ) : null;

  // Nothing host-scoped renders until the directory has published its list.
  // That gate is what makes `resolveHostEndpoint`'s default-host fallback
  // harmless: a `#/h/dev02/s/x` deep link never gets a frame in which `dev02`
  // is unknown and its requests would quietly go to the wrong machine.
  if (!directory.ready) {
    return <div className="spinner">Loading…</div>;
  }

  if (selection.mode === 'unknown') {
    return <UnknownHost hostId={selection.hostId} onAllHosts={() => nav.goToHost(null)} />;
  }

  // PA-255 / PA-263 / PA-303: Notes breakout (`#/breakout/notes/<vaultId>[/<notePath>]`)
  // and dedicated GoodNotes-style Ink breakout (`#/breakout/ink/<vaultId>[/<notePath>]`,
  // plus `#/h/<hostId>/...` variants). Both bypass `DesktopShell`, the host
  // rail, Pocket Agents, Shell, Projects, and session/chat tab strip on both
  // desktop and phone while keeping normal app-shell framing headers and the
  // collapsible vault AI chat panel (collapsed by default). On a hostless Hub,
  // fall through so the Hub home view renders instead of spinning on "Loading…".
  if ((route.name === 'notes-breakout' || route.name === 'ink-breakout') && !hostless) {
    const isInkBreakout = route.name === 'ink-breakout';
    const breakoutHostId = currentHostId(selection, hosts);
    const breakoutHostRecord = hosts.find((candidate) => candidate.endpoint.id === breakoutHostId);
    return (
      <HostProvider
        endpoint={nav.endpointFor(breakoutHostId)}
        {...(breakoutHostRecord?.hubHostId ? { hubHostId: breakoutHostRecord.hubHostId } : {})}
      >
        <ErrorBoundary
          boundary={isInkBreakout ? 'ink-breakout' : 'notes-breakout'}
          resetKey={`${isInkBreakout ? 'ink-breakout' : 'breakout'}:${breakoutHostId}:${route.vaultId}`}
          variant="page"
          onBack={() => navigate({ name: 'list' })}
          backLabel="Home"
        >
          <Suspense fallback={<PageFallback />}>
            <NotesVaultPage
              key={`${isInkBreakout ? 'ink-breakout' : 'breakout'}:${breakoutHostId}:${route.vaultId}`}
              vaultId={route.vaultId}
              {...(route.notePath !== undefined ? { notePath: route.notePath } : {})}
              {...(route.date !== undefined ? { initialDate: route.date } : {})}
              {...(route.page !== undefined ? { initialPage: route.page } : {})}
              {...(route.highlight !== undefined ? { initialHighlightGroupId: route.highlight } : {})}
              breakout
              inkBreakout={isInkBreakout}
              onSelectNote={(nextPath) =>
                navigate(
                  nextPath
                    ? { name: route.name, vaultId: route.vaultId, notePath: nextPath }
                    : { name: route.name, vaultId: route.vaultId },
                )
              }
              onOpenInFullApp={() =>
                navigate(
                  route.notePath
                    ? { name: 'notes-vault', vaultId: route.vaultId, notePath: route.notePath }
                    : { name: 'notes-vault', vaultId: route.vaultId },
                )
              }
              onOpenBreakoutInPlace={(nextPath) =>
                navigate(
                  nextPath
                    ? { name: 'notes-breakout', vaultId: route.vaultId, notePath: nextPath }
                    : { name: 'notes-breakout', vaultId: route.vaultId },
                )
              }
              onOpenInkBreakoutInPlace={(nextPath) =>
                navigate(
                  nextPath
                    ? { name: 'ink-breakout', vaultId: route.vaultId, notePath: nextPath }
                    : { name: 'ink-breakout', vaultId: route.vaultId },
                )
              }
              onComposeInVault={handleBreakoutComposeNoop}
              onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
              onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
              onBack={handleGoList}
              onApiError={handleApiError}
            />
          </Suspense>
        </ErrorBoundary>
      </HostProvider>
    );
  }

  // Desktop keeps the list and the sessions on screen together, so the shell
  // owns the route and mounts every open tab itself (see `DesktopShell`'s own
  // tab-strip state) rather than being handed a single resolved child. It also
  // owns the host rail, which switches what the sidebar is about.
  if (desktop) {
    return (
      <ErrorBoundary boundary="desktop-shell" variant="page">
        <Suspense fallback={<PageFallback />}>
          <DesktopShell
            route={route}
            nav={nav}
            directory={directory}
            onNavigate={navigate}
            onApiError={handleApiError}
            onLogout={logout}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }

  // PA-70: the Hub's config templates are not one host's anything — they talk
  // to the origin that served this bundle — so they are resolved here, above
  // the `HostProvider` every other non-home route is wrapped in, and in both
  // layouts (`DesktopShell` has the same pair in its own pane). Rendered only
  // when a Hub is answering: on a standalone install there is no template API,
  // and a hand-typed `#/hub/templates` gets the home screen rather than a page
  // whose every request would 404.
  if (route.name === 'hub-templates' || route.name === 'hub-template') {
    // Rendered rather than redirected, for the reason `UnknownHost` is: a
    // `navigate` during render is a side effect in the wrong phase, and a
    // silent bounce to the home screen leaves a shared link looking broken
    // instead of explaining itself.
    if (directory.source !== 'hub') {
      return <NoHub onHome={() => nav.goToHost(null)} />;
    }
    return (
      <Suspense fallback={<PageFallback />}>
        {route.name === 'hub-templates' ? (
          <HubTemplatesPage
            onOpenTemplate={(templateId) =>
              navigate({ name: 'hub-template', templateId }, { hostId: null })
            }
            // PA-110: templates are reached from the Hub's own page now, not
            // from a host's Settings, so that is where "back" goes.
            onBack={() => navigate({ name: 'hub' }, { hostId: null })}
            onApiError={handleApiError}
          />
        ) : (
          <HubTemplateEditorPage
            key={route.templateId}
            templateId={route.templateId}
            onCreated={(templateId) =>
              navigate({ name: 'hub-template', templateId }, { hostId: null })
            }
            onBack={() => navigate({ name: 'hub-templates' }, { hostId: null })}
            onDone={() => navigate({ name: 'hub-templates' }, { hostId: null })}
            onApiError={handleApiError}
          />
        )}
      </Suspense>
    );
  }

  // PA-196: `#/hub/notes` cross-machine Notes search page (Hub-only, host-less).
  if (route.name === 'hub-notes-search') {
    if (directory.source !== 'hub') {
      return <NoHub onHome={() => nav.goToHost(null)} />;
    }
    return (
      <Suspense fallback={<PageFallback />}>
        <HubNotesSearchPage
          hosts={hosts}
          {...(route.query !== undefined ? { initialQuery: route.query } : {})}
          onOpenNote={(routingHostId, vaultId, notePath) =>
            nav.openOn(routingHostId, { name: 'notes-vault', vaultId, notePath })
          }
          onQuerySubmitted={(nextQuery) =>
            navigate(
              nextQuery ? { name: 'hub-notes-search', query: nextQuery } : { name: 'hub-notes-search' },
              { hostId: null },
            )
          }
          onBack={() => navigate({ name: 'list' }, { hostId: null })}
          onApiError={handleApiError}
        />
      </Suspense>
    );
  }

  // PA-324 (Epic PA-320): `#/hub/chats` cross-machine chat transcript search page (Hub-only, host-less).
  if (route.name === 'hub-chats-search') {
    if (directory.source !== 'hub') {
      return <NoHub onHome={() => nav.goToHost(null)} />;
    }
    return (
      <Suspense fallback={<PageFallback />}>
        <HubTranscriptSearchPage
          hosts={hosts}
          {...(route.query !== undefined ? { initialQuery: route.query } : {})}
          onOpenHit={(routingHostId, targetRoute) => nav.openOn(routingHostId, targetRoute)}
          onQuerySubmitted={(nextQuery) =>
            navigate(
              nextQuery
                ? { name: 'hub-chats-search', query: nextQuery }
                : { name: 'hub-chats-search' },
              { hostId: null },
            )
          }
          onBack={() => navigate({ name: 'list' }, { hostId: null })}
          onApiError={handleApiError}
        />
      </Suspense>
    );
  }

  // PA-251 (Epic PA-249): `#/hub/agents` live fleet Agents dashboard (Hub-only, host-less).
  if (route.name === 'hub-agents') {
    if (directory.source !== 'hub') {
      return <NoHub onHome={() => nav.goToHost(null)} />;
    }
    return (
      <Suspense fallback={<PageFallback />}>
        <HubAgentsDashboardPage
          onOpenHostAgents={(hostId) => navigate({ name: 'agents' }, { hostId })}
          onOpenBuildChat={openPhoneBuildChat}
          onSendBuildFailure={sendPhoneBuildFailure}
          onBack={() => navigate({ name: 'hub' }, { hostId: null })}
          onApiError={handleApiError}
        />
      </Suspense>
    );
  }

  // PA-110: `#/hub` on an install with no Hub gets the same explanation as a
  // template link does, rather than a page of failed requests.
  if (route.name === 'hub' && directory.source !== 'hub') {
    return <NoHub onHome={() => nav.goToHost(null)} />;
  }

  // PA-110: the Hub's own home — asked for, or the only thing a Hub with no
  // hosts can honestly show (`hubViewActive`). Checked before `list`, since
  // on a hostless Hub the list is exactly the dead end this replaces.
  if (hubViewActive(directory.source, hosts.length, route)) {
    return (
      <>
        <HubHomePage
          nav={nav}
          directory={directory}
          onOpenAgentsDashboard={() => navigate({ name: 'hub-agents' }, { hostId: null })}
          onOpenTemplates={() => navigate({ name: 'hub-templates' }, { hostId: null })}
          onOpenTemplate={(templateId) => navigate({ name: 'hub-template', templateId }, { hostId: null })}
          onOpenNotesSearch={() => navigate({ name: 'hub-notes-search' }, { hostId: null })}
          onOpenChatsSearch={() => navigate({ name: 'hub-chats-search' }, { hostId: null })}
          onApiError={handleApiError}
          onLogout={logout}
          liveStatus={phoneLiveStatus}
        />
        {phoneStatusSheet}
      </>
    );
  }

  // The phone layout resolves one route at a time, so everything below the home
  // screen is bound to exactly one host: the one the hash names, or the default
  // one for a bare URL. `ProjectsPage` is the exception and wraps its own
  // per-host providers, because the aggregated home shows several at once.
  if (route.name === 'list') {
    return (
      <ErrorBoundary boundary="phone-list" resetKey={route.name} variant="page">
        <ProjectsPage
          nav={nav}
          directory={directory}
          onOpen={(hostId, sessionId) => nav.openOn(hostId, { name: 'terminal', sessionId })}
          onOpenChat={(hostId, conversationId) =>
            nav.openOn(hostId, { name: 'chat', conversationId })
          }
          onCompose={(hostId, cwd) =>
            nav.openOn(hostId, cwd ? { name: 'compose', cwd } : { name: 'compose' })
          }
          onOpenAgents={() => navigate({ name: 'agents' })}
          onOpenSettings={() => navigate({ name: 'settings' })}
          onOpenCron={() => navigate({ name: 'cron' })}
          onOpenCronJob={(hostId, jobId) => nav.openOn(hostId, { name: 'cron-job', jobId })}
          onOpenWebhooks={() => navigate({ name: 'webhooks' })}
          onOpenBrowsers={() => navigate({ name: 'browsers' })}
          onOpenWebhook={(hostId, webhookId) => nav.openOn(hostId, { name: 'webhook', webhookId })}
          onOpenPlanner={() => navigate({ name: 'planner' })}
          onOpenProviders={() => navigate({ name: 'providers' })}
          onOpenPlannerChat={(hostId, chatId) => nav.openOn(hostId, { name: 'planner-chat', chatId })}
          onOpenVault={(hostId, vaultId, notePath) =>
            nav.openOn(hostId, notePath ? { name: 'notes-vault', vaultId, notePath } : { name: 'notes-vault', vaultId })
          }
          onOpenBreakout={(hostId, vaultId, notePath) => {
            const targetRouteName =
              notePath && isInkNotebookPath(notePath) ? 'ink-breakout' : 'notes-breakout';
            nav.openOn(
              hostId,
              notePath
                ? { name: targetRouteName, vaultId, notePath }
                : { name: targetRouteName, vaultId },
            );
          }}
          onOpenNote={(hostId, vaultId, notePath) =>
            nav.openOn(hostId, { name: 'notes-vault', vaultId, notePath })
          }
          onOpenHubNotesSearch={(query) =>
            navigate(
              query ? { name: 'hub-notes-search', query } : { name: 'hub-notes-search' },
              { hostId: null },
            )
          }
          onOpenHubChatsSearch={(query) =>
            navigate(
              query && query.trim()
                ? { name: 'hub-chats-search', query: query.trim() }
                : { name: 'hub-chats-search' },
              { hostId: null },
            )
          }
          onOpenSearchChats={(query) =>
            navigate(
              query && query.trim()
                ? { name: 'search-chats', query: query.trim() }
                : { name: 'search-chats' },
            )
          }
          onOpenTrash={() => navigate({ name: 'trash' })}
          onApiError={handleApiError}
          onLogout={logout}
          onOpenHub={() => navigate({ name: 'hub' }, { hostId: null })}
          onOpenHubAgents={() => navigate({ name: 'hub-agents' }, { hostId: null })}
          liveStatus={phoneLiveStatus}
        />
        {phoneStatusSheet}
      </ErrorBoundary>
    );
  }

  const hostId = currentHostId(selection, hosts);
  const hostRecord = hosts.find((candidate) => candidate.endpoint.id === hostId);

  return (
    <HostProvider
      endpoint={nav.endpointFor(hostId)}
      {...(hostRecord?.hubHostId ? { hubHostId: hostRecord.hubHostId } : {})}
    >
      <ErrorBoundary
        boundary={`phone-route:${route.name}`}
        resetKey={`${hostId}:${JSON.stringify(route)}`}
        variant="page"
        onBack={() => navigate({ name: 'list' })}
        backLabel="Home"
      >
        <PhoneRoute
          route={route}
          hashHostId={hashHostId}
          navigate={navigate}
          remoteHosts={remoteHosts}
          onApiError={handleApiError}
          hubVersion={directory.hubVersion}
        />
      </ErrorBoundary>
    </HostProvider>
  );
}

/**
 * Everything the phone layout shows that is not the home screen.
 *
 * Split out of `App` only so it sits inside the `HostProvider` above: each of
 * these pages fetches through `useHostApi()`, and the whole point is that a
 * page reached via `#/h/dev02/...` talks to `dev02` without knowing that it is
 * doing anything unusual.
 */
function PhoneRoute({
  route,
  hashHostId,
  navigate,
  remoteHosts,
  onApiError,
  hubVersion,
}: {
  route: Route;
  hashHostId: string | null;
  navigate: (route: Route, opts?: { hostId?: string | null }) => void;
  remoteHosts: RemoteHostLinks;
  onApiError: (error: unknown) => void;
  /** `HostDirectory.hubVersion`, for Settings' version footer (PA-107). */
  hubVersion: string | null;
}): JSX.Element {
  const handleGoList = useCallback(() => navigate({ name: 'list' }), [navigate]);

  if (route.name === 'terminal') {
    const jumpTarget =
      route.turn !== undefined || route.event !== undefined
        ? {
            ...(route.turn !== undefined ? { turnIndex: route.turn } : {}),
            ...(route.event !== undefined ? { eventId: route.event } : {}),
          }
        : null;
    return (
      <Suspense fallback={<PageFallback />}>
        <SessionRoute
          key={route.sessionId}
          sessionId={route.sessionId}
          jumpTarget={jumpTarget}
          onBack={() => navigate({ name: 'list' })}
          onApiError={onApiError}
          onResumed={(sessionId) => navigate({ name: 'terminal', sessionId })}
        />
      </Suspense>
    );
  }

  if (route.name === 'chat') {
    const jumpTarget =
      route.turn !== undefined || route.event !== undefined
        ? {
            ...(route.turn !== undefined ? { turnIndex: route.turn } : {}),
            ...(route.event !== undefined ? { eventId: route.event } : {}),
          }
        : null;
    return (
      <Suspense fallback={<PageFallback />}>
        <ChatPreviewPage
          key={route.conversationId}
          conversationId={route.conversationId}
          jumpTarget={jumpTarget}
          onBack={() => navigate({ name: 'list' })}
          onApiError={onApiError}
          onStarted={(sessionId) => navigate({ name: 'terminal', sessionId })}
        />
      </Suspense>
    );
  }

  if (route.name === 'search-chats') {
    return (
      <Suspense fallback={<PageFallback />}>
        <TranscriptSearchPage
          {...(route.query !== undefined ? { initialQuery: route.query } : {})}
          hostId={hashHostId}
          onOpenHit={(targetRoute) => navigate(targetRoute)}
          onQuerySubmitted={(nextQuery) =>
            navigate(
              nextQuery ? { name: 'search-chats', query: nextQuery } : { name: 'search-chats' },
            )
          }
          onOpenSettings={() => navigate({ name: 'settings' })}
          onBack={() => navigate({ name: 'list' })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'trash') {
    return (
      <Suspense fallback={<PageFallback />}>
        <RecycleBinPage
          onBack={() => navigate({ name: 'list' })}
          onOpenRestored={(restored) => {
            if (restored.kind === 'planner') {
              navigate({ name: 'planner-chat', chatId: restored.id });
            } else if (restored.kind === 'session') {
              navigate({ name: 'terminal', sessionId: restored.id });
            } else {
              navigate({ name: 'chat', conversationId: restored.id });
            }
          }}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'compose') {
    return (
      <Suspense fallback={<PageFallback />}>
        <ComposerPage
          key={route.cwd ?? ''}
          {...(route.cwd !== undefined ? { initialCwd: route.cwd } : {})}
          onBack={() => navigate({ name: 'list' })}
          onCreated={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'agents') {
    return (
      <Suspense fallback={<PageFallback />}>
        <AgentsFleetPage
          onBack={() => navigate({ name: 'list' })}
          onOpen={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onOpenWebhook={(webhookId) => navigate({ name: 'webhook', webhookId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'settings') {
    return (
      <Suspense fallback={<PageFallback />}>
        <SettingsPage
          onBack={() => navigate({ name: 'list' })}
          onApiError={onApiError}
          hubVersion={hubVersion}
        />
      </Suspense>
    );
  }

  if (route.name === 'providers') {
    return (
      <Suspense fallback={<PageFallback />}>
        <ProvidersAndModelsPage
          onBack={() => navigate({ name: 'list' })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'cron') {
    return (
      <Suspense fallback={<PageFallback />}>
        <CronJobsPage
          onBack={() => navigate({ name: 'list' })}
          onOpenJob={(jobId) => navigate({ name: 'cron-job', jobId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'cron-job') {
    return (
      <Suspense fallback={<PageFallback />}>
        <CronJobEditorPage
          key={route.jobId}
          jobId={route.jobId}
          onBack={() => navigate({ name: 'cron' })}
          onDone={() => navigate({ name: 'cron' })}
          onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenChat={(conversationId) => navigate({ name: 'chat', conversationId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'webhooks') {
    return (
      <Suspense fallback={<PageFallback />}>
        <WebhooksPage
          remoteHosts={remoteHosts}
          onBack={() => navigate({ name: 'list' })}
          onOpenWebhook={(webhookId) => navigate({ name: 'webhook', webhookId })}
          onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenChat={(conversationId) => navigate({ name: 'chat', conversationId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'webhook') {
    return (
      <Suspense fallback={<PageFallback />}>
        <WebhookEditorPage
          remoteHosts={remoteHosts}
          key={route.webhookId}
          webhookId={route.webhookId}
          onBack={() => navigate({ name: 'webhooks' })}
          onDone={() => navigate({ name: 'webhooks' })}
          onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenChat={(conversationId) => navigate({ name: 'chat', conversationId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'planner') {
    return (
      <Suspense fallback={<PageFallback />}>
        <PlannerPage
          onBack={() => navigate({ name: 'list' })}
          onOpenAgent={(agentId) => navigate({ name: 'planner-agent', agentId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'planner-agent') {
    return (
      <Suspense fallback={<PageFallback />}>
        <PlannerAgentEditorPage
          key={route.agentId}
          agentId={route.agentId}
          onBack={() => navigate({ name: 'planner' })}
          onDone={() => navigate({ name: 'planner' })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'browsers') {
    return (
      <Suspense fallback={<PageFallback />}>
        <BrowsersPage
          onBack={() => navigate({ name: 'list' })}
          onOpen={(browserId) => navigate({ name: 'browser', browserId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'browser') {
    return (
      <Suspense fallback={<PageFallback />}>
        <BrowserPage
          key={route.browserId}
          browserId={route.browserId}
          onBack={() => (window.history.length > 1 ? window.history.back() : navigate({ name: 'list' }))}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'planner-chat') {
    const jumpTarget =
      route.turn !== undefined || route.event !== undefined
        ? {
            ...(route.turn !== undefined ? { turnIndex: route.turn } : {}),
            ...(route.event !== undefined ? { eventId: route.event } : {}),
          }
        : null;
    return (
      <Suspense fallback={<PageFallback />}>
        <PlannerChatPage
          key={route.chatId}
          chatId={route.chatId}
          jumpTarget={jumpTarget}
          onBack={() => navigate({ name: 'list' })}
          onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  if (route.name === 'notes-vault') {
    return (
      <Suspense fallback={<PageFallback />}>
        <NotesVaultPage
          key={route.vaultId}
          vaultId={route.vaultId}
          {...(route.notePath !== undefined ? { notePath: route.notePath } : {})}
          {...(route.date !== undefined ? { initialDate: route.date } : {})}
          {...(route.page !== undefined ? { initialPage: route.page } : {})}
          {...(route.highlight !== undefined ? { initialHighlightGroupId: route.highlight } : {})}
          {...(route.ingest ? { initialIngest: true } : {})}
          onSelectNote={(nextPath) =>
            navigate(
              nextPath
                ? { name: 'notes-vault', vaultId: route.vaultId, notePath: nextPath }
                : { name: 'notes-vault', vaultId: route.vaultId },
            )
          }
          onOpenBreakoutInPlace={(nextPath) =>
            navigate(
              nextPath
                ? { name: 'notes-breakout', vaultId: route.vaultId, notePath: nextPath }
                : { name: 'notes-breakout', vaultId: route.vaultId },
            )
          }
          onOpenInkBreakoutInPlace={(nextPath) =>
            navigate(
              nextPath
                ? { name: 'ink-breakout', vaultId: route.vaultId, notePath: nextPath }
                : { name: 'ink-breakout', vaultId: route.vaultId },
            )
          }
          onComposeInVault={(cwd) => navigate({ name: 'compose', cwd })}
          onOpenSession={(sessionId) => navigate({ name: 'terminal', sessionId })}
          onOpenPlannerChat={(chatId) => navigate({ name: 'planner-chat', chatId })}
          onBack={handleGoList}
          onApiError={onApiError}
        />
      </Suspense>
    );
  }

  // `list` is the only remaining route and its caller handles it (the
  // aggregated home wraps its own per-host providers, so it cannot live inside
  // this one). Unreachable, but a spinner is the right thing to show if a
  // future route kind ever slips through.
  return <PageFallback />;
}

/**
 * `#/hub` or `#/hub/templates` on an install with no Hub in front of it
 * (PA-70, PA-110).
 *
 * The surface exists in this bundle because the Hub serves this same bundle
 * (PA-66), so the route is reachable on a backend too — where there is no
 * template API to talk to. Saying so beats a page of failed requests.
 */
function NoHub({ onHome }: { onHome: () => void }): JSX.Element {
  return (
    <div className="app">
      <div className="empty">
        That page belongs to a PocketAgent Hub, and this app is not being served by one.
        <br />
        <button type="button" onClick={onHome} style={{ marginTop: 16 }}>
          Home
        </button>
      </div>
    </div>
  );
}

/**
 * A `#/h/<id>/...` link naming a host this browser does not know (PA-67).
 *
 * Rendered instead of silently substituting the default host, which is what
 * PA-60's `resolveHostEndpoint` did while there was only one host to substitute
 * — harmless then, actively dangerous now: every action taken on the page would
 * land on a machine the URL did not name. A removed host's stale bookmark, or a
 * link shared out of a Hub deployment into a standalone one, lands here.
 */
function UnknownHost({
  hostId,
  onAllHosts,
}: {
  hostId: string;
  onAllHosts: () => void;
}): JSX.Element {
  return (
    <div className="app">
      <div className="empty">
        No host called <code>{hostId}</code> is registered in this browser.
        <br />
        <button type="button" onClick={onAllHosts} style={{ marginTop: 16 }}>
          All hosts
        </button>
      </div>
    </div>
  );
}
