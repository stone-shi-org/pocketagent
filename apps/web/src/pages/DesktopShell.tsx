import { loadLiveOnly, loadPinnedOnly, saveLiveOnly, savePinnedOnly } from '../hosts/tree-pref.js';
import { useCiDockSummary } from '../agent/ci-dock.js';
import { useCiBuildsLiveActivity, usePiPStatusSync } from '../agent/live-activity.js';
import {
  CALENDAR_VIRTUAL_PATH,
  KNOWLEDGE_HUB_VIRTUAL_PATH,
  VAULT_SETTINGS_VIRTUAL_PATH,
  chatDotState,
  plannerChatDotLabel,
  plannerChatDotState,
  type ChatDotState,
  type ChatSummary,
  type SetChatPinRequest,
} from '@pocketagent/protocol';
import { Suspense, memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Route } from '../hooks/useHashRoute.js';
import { useCanDockSidebar, useLayoutMode } from '../hooks/useMediaQuery.js';
import { toggledLayoutMode } from '../agent/layout-mode-pref.js';
import { NewSessionDialog } from '../components/NewSessionDialog.js';
import { HiddenProjects } from '../components/HiddenProjects.js';
import { AddProject } from '../components/AddProject.js';
import { PushToggle } from '../components/PushToggle.js';
import { RunningSessions } from '../components/RunningSessions.js';
import { Icon } from '../components/Icon.js';
import {
  HostChip,
  HostCompatibilityNotice,
  HubAllHostsChatsLink,
  ProjectList,
  SearchField,
  HomeFilterToggles,
  allChats,
} from '../components/ProjectList.js';
import { HostRail } from '../components/HostRail.js';
import { HostGroup } from '../components/HostGroup.js';
import {
  PortalContextMenu,
  positionFromContextMenuEvent,
  type ContextMenuPosition,
} from '../components/PortalContextMenu.js';
import { HostSheet } from '../components/HostSheet.js';
import { AddHostDialog } from '../components/AddHostDialog.js';
import { ApproveDeviceDialog } from '../components/ApproveDeviceDialog.js';
import { BindHostDialog } from '../components/BindHostDialog.js';
import { EditHostDialog } from '../components/EditHostDialog.js';
import {
  findHostByManageId,
  hostDotClass,
  hostDriftMessage,
  hostStatusSummary,
  serverVersionLine,
} from '../hosts/host-status.js';
import { useFleetEntry, useOpenFleetChat } from '../hosts/fleet.js';
import { hubViewActive, overflowMenuItems } from '../hosts/hub-view.js';
import { BuildVersions } from '../components/BuildVersions.js';
import { HostProvider, clientFor } from '../hosts/HostContext.js';
import { useHostFleet } from '../hosts/useHostFleet.js';
import { currentHostId, visibleHosts } from '../hosts/selected-host.js';
import { loadCollapsedHosts, toggleCollapsedHost } from '../hosts/collapsed-pref.js';
import type { HostDirectory } from '../hosts/directory.js';
import { buildRemoteHostLinks, type RemoteHostLinks } from '../hosts/webhook-remote.js';
import type { HostRecord } from '../hosts/host-status.js';
import { hostSegmentFor, type HostNav } from '../hosts/HostNav.js';
import { shouldTriggerTranscriptSearchShortcut } from '../components/TranscriptSearch.js';
import type { TranscriptJumpTarget } from '../components/Transcript.js';
import { DEFAULT_HOST_ID } from '../api/host.js';
import { PocketAgentsSection } from '../components/PocketAgentsSection.js';
import { ShellSection } from '../components/ShellSection.js';
import { NotesSection } from '../components/NotesSection.js';
import { HubNotesSearch } from '../components/HubNotesSearch.js';
import { TabBar, type Tab } from '../components/TabBar.js';
import { VaultIcon } from '../components/VaultIcon.js';
import {
  countFloatingSidebarRunning,
  FloatingSidebarPanel,
} from '../components/FloatingSidebarPanel.js';
import { SidebarDockButton } from '../components/SidebarDock.js';
import { AgentLivePill } from '../components/AgentLiveDock.js';
import { AgentStatusMiniPanel } from '../components/AgentStatusMiniPanel.js';
import {
  getFloatingSidebarMinimizedPref,
  setFloatingSidebarMinimizedPref,
} from '../agent/floating-sidebar-pref.js';
import {
  loadAgentStatusPanelOpenPref,
  saveAgentStatusPanelOpenPref,
} from '../agent/agent-status-panel-pref.js';
import type { AgentBuildWatch, ProjectInfo, SendCiFailureResponse } from '@pocketagent/protocol';
import { useAgentSummary } from '../hosts/useAgentSummary.js';
import { useCiBuilds } from '../hosts/useCiBuilds.js';
import { ciBuildsForHubHost, useHubCiBuilds } from '../hosts/useHubCiBuilds.js';
import {
  firstHostWithNeed,
  resolveFirstPendingApproval,
} from '../hosts/pending-approval-link.js';
import { getCachedVaultIcons, subscribeVaultIcons } from '../notes/vault-icons-store.js';
import { getLastOpenedNotePath } from '../notes/vault-last-note-pref.js';
import { emitVaultNoteOpenIntent } from '../notes/vault-sidebar-bus.js';
import { resolveVaultTitleNotePath } from '../notes/vault-title-target.js';
import { UsageBar } from '../components/UsageBar.js';
import { OverflowMenu, menuHandlers } from './ProjectsPage.js';
import {
  AgentsFleetPage,
  ChatPreviewPage,
  ComposerPage,
  CronJobEditorPage,
  CronJobsPage,
  HubAgentsDashboardPage,
  HubNotesSearchPage,
  HubPage,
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
} from '../lazy-pages.js';
import {
  loadOpenTabRoutes,
  saveOpenTabRoutes,
  type StoredRouteShape,
  type StoredTabRoute,
} from '../agent/open-tabs-pref.js';
import {
  fallbackAfterClose,
  isTabRoute,
  tabIdFor,
  tabListReducer,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  type OpenTab,
  type TabRoute,
} from '../agent/tab-list.js';
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  getSidebarWidthPref,
  setSidebarWidthPref,
  getSidebarCollapsedPref,
  isCompactSidebarWidth,
  setSidebarCollapsedPref,
  shouldCollapseSidebarOnDrag,
} from '../agent/sidebar-width-pref.js';

import { ShellDialog } from '../components/ShellDialog.js';
import { ErrorBoundary } from '../components/ErrorBoundary.js';

interface Props {
  route: Route;
  /** Host selection, and how to navigate carrying one (PA-67). */
  nav: HostNav;
  directory: HostDirectory;
  onNavigate: (route: Route, opts?: { hostId?: string | null }) => void;
  onApiError: (error: unknown) => void;
  onLogout: () => void;
}

/** Fallback for the lazily-loaded admin pages (`../lazy-pages.js`) while
    their chunk is still fetching — same spinner used everywhere else. */
function PageFallback(): JSX.Element {
  return <div className="spinner">Loading…</div>;
}

interface DesktopTabActions {
  closeTab: (id: string) => void;
  forceCloseTab: (id: string) => void;
  replaceTab: (tabId: string, hostId: string, nextRoute: TabRoute) => void;
  openOn: (hostId: string, target: Route) => void;
  openPermanentTab: (hostId: string, tabRoute: TabRoute) => void;
  openSearchHit: (hostId: string, targetRoute: Route) => void;
  navOn: (hostId: string, target: Route) => void;
  refreshHost: (hostId: string) => void;
  setBrowserLabel: (tabId: string, label: string) => void;
  registerTabCloseGuard: (
    tabId: string,
    guard: ((forceClose: () => void, focusTab: () => void) => Promise<boolean>) | null,
  ) => void;
  onApiError: (error: unknown) => void;
}

interface DesktopTabPanelProps {
  tab: OpenTab;
  active: boolean;
  endpointId: string;
  endpointBasePath: string;
  hubHostId?: string;
  jumpNonce?: number;
  projects?: ProjectInfo[] | null;
  plannerWorkspaces?: readonly { id: string; name: string }[] | null;
  searchHostSegment?: string | null;
  searchChatsFocusSeq?: number;
  trashRefreshSeq?: number;
  trashHostLabel?: string | null;
  hubVersion?: string | null;
  remoteHosts?: RemoteHostLinks;
  actions: DesktopTabActions;
}

/**
 * Memoized wrapper for each mounted desktop tab so periodic shell-level polls
 * (`useAgentSummary`, CI builds, sidebar updates) do not re-render every
 * background and active tab pane on every tick.
 */
const DesktopTabPanel = memo(function DesktopTabPanel({
  tab,
  active,
  endpointId,
  endpointBasePath,
  hubHostId,
  jumpNonce,
  projects,
  plannerWorkspaces,
  searchHostSegment,
  searchChatsFocusSeq,
  trashRefreshSeq,
  trashHostLabel,
  hubVersion,
  remoteHosts,
  actions,
}: DesktopTabPanelProps): JSX.Element {
  const endpoint = useMemo(
    () => ({ id: endpointId, basePath: endpointBasePath }),
    [endpointId, endpointBasePath],
  );
  const jumpTarget = useMemo<TranscriptJumpTarget | null>(() => {
    if (
      (tab.route.name === 'terminal' ||
        tab.route.name === 'chat' ||
        tab.route.name === 'planner-chat') &&
      (tab.route.turn !== undefined || tab.route.event !== undefined)
    ) {
      return {
        ...(tab.route.turn !== undefined ? { turnIndex: tab.route.turn } : {}),
        ...(tab.route.event !== undefined ? { eventId: tab.route.event } : {}),
        ...(jumpNonce !== undefined ? { nonce: jumpNonce } : {}),
      };
    }
    return null;
  }, [tab.route, jumpNonce]);

  return (
    <HostProvider
      endpoint={endpoint}
      {...(hubHostId ? { hubHostId } : {})}
    >
      <div className={`tab-panel${active ? '' : ' inactive'}`}>
        <ErrorBoundary
          boundary={`desktop-tab:${tab.route.name}`}
          resetKey={`${tab.id}:${JSON.stringify(tab.route)}`}
          variant="inline"
          onBack={() => actions.forceCloseTab(tab.id)}
          backLabel="Close tab"
        >
          {tab.route.name === 'terminal' ? (
            <Suspense fallback={<div className="spinner">Loading…</div>}>
              <SessionRoute
                sessionId={tab.route.sessionId}
                active={active}
                jumpTarget={jumpTarget}
                projects={projects}
                onBack={() => actions.closeTab(tab.id)}
                onApiError={actions.onApiError}
                onResumed={(sessionId) => {
                  // PA-46: "promoting" a preview/dead session to a live session replaces
                  // the superseded tab in place with the live one.
                  actions.replaceTab(tab.id, tab.hostId, { name: 'terminal', sessionId });
                }}
              />
            </Suspense>
          ) : tab.route.name === 'chat' ? (
            <Suspense fallback={<div className="spinner">Loading…</div>}>
              <ChatPreviewPage
                conversationId={tab.route.conversationId}
                jumpTarget={jumpTarget}
                onBack={() => actions.closeTab(tab.id)}
                onApiError={actions.onApiError}
                onStarted={(sessionId) => {
                  // PA-36 / PA-46: "promoting" a preview to a live session replaces
                  // the preview tab in place with the live one.
                  actions.replaceTab(tab.id, tab.hostId, { name: 'terminal', sessionId });
                }}
              />
            </Suspense>
          ) : tab.route.name === 'planner-chat' ? (
            <Suspense fallback={<PageFallback />}>
              <PlannerChatPage
                chatId={tab.route.chatId}
                active={active}
                jumpTarget={jumpTarget}
                onBack={() => actions.closeTab(tab.id)}
                onOpenSession={(sessionId) => actions.openOn(tab.hostId, { name: 'terminal', sessionId })}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'search-chats' ? (
            (() => {
              const projectOptions = projects
                ? projects.map((p) => ({ cwd: p.cwd, label: p.name || p.cwd }))
                : undefined;
              const workspaceOptions = plannerWorkspaces
                ? plannerWorkspaces.map((w) => ({ id: w.id, name: w.name }))
                : undefined;
              return (
                <Suspense fallback={<PageFallback />}>
                  <TranscriptSearchPage
                    {...(tab.route.query !== undefined ? { initialQuery: tab.route.query } : {})}
                    hostId={searchHostSegment ?? null}
                    {...(projectOptions !== undefined ? { projects: projectOptions } : {})}
                    {...(workspaceOptions !== undefined ? { plannerWorkspaces: workspaceOptions } : {})}
                    focusSignal={searchChatsFocusSeq ?? 0}
                    onOpenHit={(targetRoute) => actions.openSearchHit(tab.hostId, targetRoute)}
                    onQuerySubmitted={(nextQuery) =>
                      actions.navOn(
                        tab.hostId,
                        nextQuery
                          ? { name: 'search-chats', query: nextQuery }
                          : { name: 'search-chats' },
                      )
                    }
                    onOpenSettings={() => actions.openPermanentTab(tab.hostId, { name: 'settings' })}
                    onApiError={actions.onApiError}
                  />
                </Suspense>
              );
            })()
          ) : tab.route.name === 'trash' ? (
            <Suspense fallback={<PageFallback />}>
              <RecycleBinPage
                active={active}
                refreshSignal={trashRefreshSeq ?? 0}
                hostLabel={trashHostLabel ?? null}
                onRestored={() => actions.refreshHost(tab.hostId)}
                onOpenRestored={(restored) => {
                  if (restored.kind === 'planner') {
                    actions.openPermanentTab(tab.hostId, { name: 'planner-chat', chatId: restored.id });
                  } else if (restored.kind === 'session') {
                    actions.openPermanentTab(tab.hostId, { name: 'terminal', sessionId: restored.id });
                  } else {
                    actions.openPermanentTab(tab.hostId, { name: 'chat', conversationId: restored.id });
                  }
                }}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'agents' ? (
            <Suspense fallback={<PageFallback />}>
              <AgentsFleetPage
                active={active}
                onOpen={(sessionId) => actions.openOn(tab.hostId, { name: 'terminal', sessionId })}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onOpenWebhook={(webhookId) => actions.openOn(tab.hostId, { name: 'webhook', webhookId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'settings' ? (
            <Suspense fallback={<PageFallback />}>
              <SettingsPage
                onBack={() => actions.closeTab(tab.id)}
                onApiError={actions.onApiError}
                hubVersion={hubVersion ?? null}
              />
            </Suspense>
          ) : tab.route.name === 'providers' ? (
            <Suspense fallback={<PageFallback />}>
              <ProvidersAndModelsPage
                onBack={() => actions.closeTab(tab.id)}
                onApiError={actions.onApiError}
                active={active}
              />
            </Suspense>
          ) : tab.route.name === 'cron' ? (
            <Suspense fallback={<PageFallback />}>
              <CronJobsPage
                onBack={() => actions.closeTab(tab.id)}
                onOpenJob={(jobId) => actions.openOn(tab.hostId, { name: 'cron-job', jobId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'cron-job' ? (
            <Suspense fallback={<PageFallback />}>
              <CronJobEditorPage
                key={tab.route.jobId}
                jobId={tab.route.jobId}
                onBack={() => actions.openOn(tab.hostId, { name: 'cron' })}
                onDone={() => {
                  actions.refreshHost(tab.hostId);
                  actions.openOn(tab.hostId, { name: 'cron' });
                }}
                onOpenSession={(sessionId) => actions.openOn(tab.hostId, { name: 'terminal', sessionId })}
                onOpenChat={(conversationId) => actions.openOn(tab.hostId, { name: 'chat', conversationId })}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'webhooks' ? (
            <Suspense fallback={<PageFallback />}>
              <WebhooksPage
                remoteHosts={remoteHosts}
                onBack={() => actions.closeTab(tab.id)}
                onOpenWebhook={(webhookId) => actions.openOn(tab.hostId, { name: 'webhook', webhookId })}
                onOpenSession={(sessionId) => actions.openOn(tab.hostId, { name: 'terminal', sessionId })}
                onOpenChat={(conversationId) => actions.openOn(tab.hostId, { name: 'chat', conversationId })}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'webhook' ? (
            <Suspense fallback={<PageFallback />}>
              <WebhookEditorPage
                remoteHosts={remoteHosts}
                key={tab.route.webhookId}
                webhookId={tab.route.webhookId}
                onBack={() => actions.openOn(tab.hostId, { name: 'webhooks' })}
                onDone={() => {
                  actions.refreshHost(tab.hostId);
                  actions.openOn(tab.hostId, { name: 'webhooks' });
                }}
                onOpenSession={(sessionId) => actions.openOn(tab.hostId, { name: 'terminal', sessionId })}
                onOpenChat={(conversationId) => actions.openOn(tab.hostId, { name: 'chat', conversationId })}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'planner' ? (
            <Suspense fallback={<PageFallback />}>
              <PlannerPage
                onBack={() => actions.closeTab(tab.id)}
                onOpenAgent={(agentId) => actions.openOn(tab.hostId, { name: 'planner-agent', agentId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'browser' ? (
            <Suspense fallback={<PageFallback />}>
              <BrowserPage
                browserId={tab.route.browserId}
                active={active}
                onBack={() => actions.closeTab(tab.id)}
                onLabel={(label) => actions.setBrowserLabel(tab.id, label)}
                onOpenPlannerChat={(chatId) => actions.openOn(tab.hostId, { name: 'planner-chat', chatId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'browsers' ? (
            <Suspense fallback={<PageFallback />}>
              <BrowsersPage
                onBack={() => actions.closeTab(tab.id)}
                onOpen={(browserId) => actions.openOn(tab.hostId, { name: 'browser', browserId })}
                onApiError={actions.onApiError}
              />
            </Suspense>
          ) : tab.route.name === 'notes-vault' ? (
            (() => {
              const vaultRoute = tab.route;
              return (
                <Suspense fallback={<PageFallback />}>
                  <NotesVaultPage
                    vaultId={vaultRoute.vaultId}
                    {...(vaultRoute.notePath !== undefined ? { notePath: vaultRoute.notePath } : {})}
                    {...(vaultRoute.date !== undefined ? { initialDate: vaultRoute.date } : {})}
                    {...(vaultRoute.page !== undefined ? { initialPage: vaultRoute.page } : {})}
                    {...(vaultRoute.highlight !== undefined
                      ? { initialHighlightGroupId: vaultRoute.highlight }
                      : {})}
                    {...(vaultRoute.ingest ? { initialIngest: true } : {})}
                    active={active}
                    onSelectNote={(nextPath) =>
                      actions.openOn(
                        tab.hostId,
                        nextPath
                          ? { name: 'notes-vault', vaultId: vaultRoute.vaultId, notePath: nextPath }
                          : { name: 'notes-vault', vaultId: vaultRoute.vaultId },
                      )
                    }
                    onOpenInkBreakoutInPlace={(nextPath) =>
                      actions.openOn(
                        tab.hostId,
                        nextPath
                          ? { name: 'ink-breakout', vaultId: vaultRoute.vaultId, notePath: nextPath }
                          : { name: 'ink-breakout', vaultId: vaultRoute.vaultId },
                      )
                    }
                    onComposeInVault={(cwd) => actions.openOn(tab.hostId, { name: 'compose', cwd })}
                    onOpenSession={(sessionId) => actions.openPermanentTab(tab.hostId, { name: 'terminal', sessionId })}
                    onOpenPlannerChat={(chatId) => actions.openPermanentTab(tab.hostId, { name: 'planner-chat', chatId })}
                    onChatRemoved={(target) => {
                      if (target.kind === 'pocket') {
                        actions.closeTab(tabIdFor({ name: 'planner-chat', chatId: target.chatId }, tab.hostId));
                        return;
                      }
                      if (target.sessionId) {
                        actions.closeTab(tabIdFor({ name: 'terminal', sessionId: target.sessionId }, tab.hostId));
                      }
                      if (target.conversationId) {
                        actions.closeTab(tabIdFor({ name: 'chat', conversationId: target.conversationId }, tab.hostId));
                      }
                    }}
                    onRegisterCloseGuard={(guard) => actions.registerTabCloseGuard(tab.id, guard)}
                    onBack={() => actions.forceCloseTab(tab.id)}
                    onApiError={actions.onApiError}
                  />
                </Suspense>
              );
            })()
          ) : (
            <Suspense fallback={<PageFallback />}>
              <PlannerAgentEditorPage
                key={tab.route.agentId}
                agentId={tab.route.agentId}
                onBack={() => actions.openOn(tab.hostId, { name: 'planner' })}
                onDone={() => {
                  actions.refreshHost(tab.hostId);
                  actions.openOn(tab.hostId, { name: 'planner' });
                }}
                onApiError={actions.onApiError}
              />
            </Suspense>
          )}
        </ErrorBoundary>
      </div>
    </HostProvider>
  );
});

function storedToRoute(stored: StoredTabRoute): TabRoute {
  switch (stored.name) {
    case 'terminal':
      return { name: 'terminal', sessionId: stored.sessionId };
    case 'chat':
      return { name: 'chat', conversationId: stored.conversationId };
    case 'planner-chat':
      return { name: 'planner-chat', chatId: stored.chatId };
    case 'agents':
      return { name: 'agents' };
    case 'search-chats':
      return stored.query !== undefined
        ? { name: 'search-chats', query: stored.query }
        : { name: 'search-chats' };
    case 'trash':
      return { name: 'trash' };
    case 'settings':
      return { name: 'settings' };
    case 'providers':
      return { name: 'providers' };
    case 'cron':
      return { name: 'cron' };
    case 'cron-job':
      return { name: 'cron-job', jobId: stored.jobId };
    case 'webhooks':
      return { name: 'webhooks' };
    case 'webhook':
      return { name: 'webhook', webhookId: stored.webhookId };
    case 'planner':
      return { name: 'planner' };
    case 'planner-agent':
      return { name: 'planner-agent', agentId: stored.agentId };
    case 'browser':
      return { name: 'browser', browserId: stored.browserId };
    case 'browsers':
      return { name: 'browsers' };
    case 'notes-vault':
      return stored.notePath !== undefined
        ? { name: 'notes-vault', vaultId: stored.vaultId, notePath: stored.notePath }
        : { name: 'notes-vault', vaultId: stored.vaultId };
  }
}

function routeToStored(route: TabRoute): StoredRouteShape {
  switch (route.name) {
    case 'terminal':
      return { name: 'terminal', sessionId: route.sessionId };
    case 'chat':
      return { name: 'chat', conversationId: route.conversationId };
    case 'planner-chat':
      return { name: 'planner-chat', chatId: route.chatId };
    case 'agents':
      return { name: 'agents' };
    case 'search-chats':
      return route.query !== undefined
        ? { name: 'search-chats', query: route.query }
        : { name: 'search-chats' };
    case 'trash':
      return { name: 'trash' };
    case 'settings':
      return { name: 'settings' };
    case 'providers':
      return { name: 'providers' };
    case 'cron':
      return { name: 'cron' };
    case 'cron-job':
      return { name: 'cron-job', jobId: route.jobId };
    case 'webhooks':
      return { name: 'webhooks' };
    case 'webhook':
      return { name: 'webhook', webhookId: route.webhookId };
    case 'planner':
      return { name: 'planner' };
    case 'planner-agent':
      return { name: 'planner-agent', agentId: route.agentId };
    case 'browser':
      return { name: 'browser', browserId: route.browserId };
    case 'browsers':
      return { name: 'browsers' };
    case 'notes-vault':
      return route.notePath !== undefined
        ? { name: 'notes-vault', vaultId: route.vaultId, notePath: route.notePath }
        : { name: 'notes-vault', vaultId: route.vaultId };
  }
}

type UtilityTabRoute = Exclude<
  TabRoute,
  | { name: 'terminal' }
  | { name: 'chat' }
  | { name: 'planner-chat' }
  | { name: 'agents' }
  | { name: 'search-chats' }
  | { name: 'trash' }
  | { name: 'browser' }
  | { name: 'notes-vault' }
>;

/** A type predicate, not a plain boolean check, so narrowing `tab.route` on
    this survives into the `tabsForBar` branch that handles everything else —
    that branch reads `tab.route.sessionId`/`conversationId`/`chatId`, none of
    which exist on a `UtilityTabRoute`, and TypeScript only carries that
    exclusion forward through a real type guard. */
function isUtilityTabRoute(route: TabRoute): route is UtilityTabRoute {
  return (
    route.name === 'settings' ||
    route.name === 'providers' ||
    route.name === 'cron' ||
    route.name === 'cron-job' ||
    route.name === 'webhooks' ||
    route.name === 'webhook' ||
    route.name === 'planner' ||
    route.name === 'planner-agent' ||
    route.name === 'browsers'
  );
}

/** The two Hub-scoped routes, which are panes rather than tabs (PA-70). */
function isHubTemplateRoute(
  route: Route,
): route is { name: 'hub-templates' } | { name: 'hub-template'; templateId: string } {
  return route.name === 'hub-templates' || route.name === 'hub-template';
}

/**
 * Display title for the one shared admin-page tab (PA-36 round 2) — plain
 * per-route-kind labels, deliberately not "Cron Job: <name>" or similar:
 * getting a job's/webhook's/agent's own name into the tab bar would mean an
 * extra fetch (or threading one through from a page that doesn't otherwise
 * report upward) for a label that's only ever visible while that one tab is
 * frontmost, where the page itself already shows the full detail.
 */
function utilityTabTitle(route: UtilityTabRoute): string {
  switch (route.name) {
    case 'settings':
      return 'Settings';
    case 'providers':
      return 'Providers and Models';
    case 'cron':
    case 'cron-job':
      return 'Cron Jobs';
    case 'webhooks':
    case 'webhook':
      return 'Webhooks';
    case 'planner':
    case 'planner-agent':
      return 'Pocket Agents';
    case 'browsers':
      return 'Browsers';
  }
}

/**
 * Desktop layout: the chat list stays put and sessions open beside it, as
 * browser-style tabs.
 *
 * On a phone the list and a session compete for the one screen, so opening a
 * chat has to replace the list. Given width there is no reason to keep paying
 * that cost — you can see what else is running while you read one of them, and
 * switching chats is a click instead of a round trip through the home screen.
 * Multiple tabs push that further: every open session/chat stays mounted at
 * once (only the active one is visible) so a background tab keeps its socket
 * connected instead of dropping it, and switching to it is instant rather
 * than a reconnect. Closing a tab only ever removes it from the strip — the
 * session itself keeps running, same "remove ≠ end the process" split the
 * sidebar's own "Remove from list" action already relies on.
 *
 * Compose is deliberately *not* tabbable: it is a single pane that replaces
 * whatever's showing, exactly as before. The Agents Kanban view (`agents`) is
 * a dedicated per-host singleton tab (`a:agents:<hostId>`) so it stays open
 * beside chats and admin pages without competing for the shared admin slot.
 *
 * Settings, Cron, Webhooks and Pocket Agents (the `planner` route, plus every
 * one's own detail/editor sub-route) are tabbable, but as one *shared*
 * singleton tab rather than one each (PA-36 round 2) — see
 * `isUtilityTabRoute`'s own comment for the mechanics. Mentally, treat that
 * one tab as its own small stack of admin pages, not seven independent tabs
 * that happen to collapse.
 *

 * Which layout you get is decided by viewport width and pointer type, never by
 * sniffing the user agent. See `useMediaQuery`.
 */
export function DesktopShell({
  route,
  nav,
  directory,
  onNavigate,
  onApiError,
  onLogout,
}: Props): JSX.Element {
  const [search, setSearch] = useState('');
  const [liveOnly, setLiveOnlyState] = useState(loadLiveOnly);
  const setLiveOnly = (on: boolean): void => {
    setLiveOnlyState(on);
    saveLiveOnly(on);
  };
  const [pinnedOnly, setPinnedOnlyState] = useState(loadPinnedOnly);
  const setPinnedOnly = (on: boolean): void => {
    setPinnedOnlyState(on);
    savePinnedOnly(on);
  };
  const [menuOpen, setMenuOpen] = useState(false);
  // Each dialog's open-state is the *host id* it acts on, not a boolean
  // (PA-67): every one of them adds a project folder, lists tmux sessions or
  // creates a session on exactly one machine, and it can be opened either from
  // the chrome (meaning the current host) or from a host group's own row.
  const [showAdvanced, setShowAdvanced] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState<string | null>(null);
  const [showRunning, setShowRunning] = useState<string | null>(null);
  const [showShell, setShowShell] = useState<string | null>(null);
  const [showHostSheet, setShowHostSheet] = useState(false);
  const [showAddHost, setShowAddHost] = useState(false);
  const [showApproveDevice, setShowApproveDevice] = useState(false);
  const [bindHostId, setBindHostId] = useState<string | null>(null);
  const [editHostId, setEditHostId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<string[]>(loadCollapsedHosts);
  const [searchChatsFocusSeq, setSearchChatsFocusSeq] = useState(0);
  const [trashRefreshSeq, setTrashRefreshSeq] = useState(0);
  const [jumpNonceByTabId, setJumpNonceByTabId] = useState<Record<string, number>>({});

  const hosts = directory.hosts;
  const selectedHostId = nav.selection.mode === 'one' ? nav.selection.hostId : null;
  /** The host the chrome's own actions apply to — see `currentHostId`. */
  const here = currentHostId(nav.selection, hosts);
  const visible = useMemo(() => visibleHosts(nav.selection, hosts), [nav.selection, hosts]);
  const singleHost = hosts.length <= 1;
  const hubMode = directory.source === 'hub';
  /**
   * PA-110: the Hub is selected (its tile, or a Hub route) — or there is no
   * host at all, in which case every host surface would be a dead end and the
   * Hub's page is the only honest thing to show. See `hubViewActive`.
   */
  const hubView = hubViewActive(directory.source, hosts.length, route);
  /**
   * Tabs belong to hosts. A Hub with none has nothing a restored tab could be
   * talking to, so the strip is not rendered at all rather than showing tabs
   * whose every request fails.
   */
  const tabsAvailable = !(hubMode && hosts.length === 0);
  const openHub = (): void => onNavigate({ name: 'hub' }, { hostId: null });
  const openHubAgents = (): void => onNavigate({ name: 'hub-agents' }, { hostId: null });

  // PA-252: shared agent status poller feeding the Hub dashboard, floating
  // mini status panel, and LIVE dock tile / sidebar pill with one 5 s timer.
  const agentSummary = useAgentSummary({
    source: hubMode ? 'hub' : 'standalone',
    enabled: true,
    onApiError,
  });
  const hereEndpoint = nav.endpointFor(here);
  const ciBuilds = useCiBuilds({
    endpoint: hereEndpoint,
    enabled: !hubMode && hosts.length > 0,
    onApiError,
  });
  const hubCiBuilds = useHubCiBuilds({
    enabled: hubMode,
    onApiError,
  });
  // Dock/pill CI marks: running, queued, unseen failures, and passes for
  // CI_DOCK_PASSED_TTL_MS (agent/ci-dock.ts).
  const desktopCiItems = hubMode ? hubCiBuilds.items : ciBuilds.items;
  const ciDock = useCiDockSummary(desktopCiItems);
  useCiBuildsLiveActivity(desktopCiItems, { enabled: hosts.length > 0 });
  usePiPStatusSync({
    enabled: hosts.length > 0,
    runningAgents: agentSummary.totals?.running ?? 0,
    pendingApprovals: agentSummary.totals?.needYou ?? 0,
    codingRunning: agentSummary.totals?.byKind.coding.running,
    pocketRunning: agentSummary.totals?.byKind.pocket.running,
    codingNeedYou: agentSummary.totals?.byKind.coding.needYou,
    pocketNeedYou: agentSummary.totals?.byKind.pocket.needYou,
    ciItems: desktopCiItems,
  });
  const [statusPanelOpen, setStatusPanelOpenState] = useState<boolean>(loadAgentStatusPanelOpenPref);
  const setStatusPanelOpen = useCallback((open: boolean) => {
    setStatusPanelOpenState(open);
    saveAgentStatusPanelOpenPref(open);
  }, []);
  const openHubNotesSearch = useCallback(
    (query?: string): void =>
      onNavigate(
        query && query.trim() ? { name: 'hub-notes-search', query: query.trim() } : { name: 'hub-notes-search' },
        { hostId: null },
      ),
    [onNavigate],
  );
  const openHubChatsSearch = useCallback(
    (query?: string): void => {
      onNavigate(
        query && query.trim()
          ? { name: 'hub-chats-search', query: query.trim() }
          : { name: 'hub-chats-search' },
        { hostId: null },
      );
      setSearchChatsFocusSeq((seq) => seq + 1);
    },
    [onNavigate],
  );
  // PA-134: the Fleet agent's entry, in the Hub sidebar and the host sheet.
  const fleetEntry = useFleetEntry(directory);
  // PA-171: webhook deliveries that ran on another host open there, in a tab of their own.
  const remoteHosts = useMemo(
    () => buildRemoteHostLinks(directory.source, hosts, (routingId, target) => nav.openOn(routingId, target)),
    [directory.source, hosts, nav],
  );
  const openFleet = useOpenFleetChat(
    fleetEntry,
    useCallback((hostId: string, chatId: string) => nav.openOn(hostId, { name: 'planner-chat', chatId }), [nav]),
    onApiError,
  );
  const fleetProp = fleetEntry ? { problem: fleetEntry.problem, onOpen: openFleet, onProblem: openHub } : null;

  const [tabs, dispatch] = useReducer(tabListReducer, undefined, () =>
    // A tab persisted before PA-67 carries no host and is migrated onto the
    // default one — see `loadOpenTabRoutes`.
    loadOpenTabRoutes(DEFAULT_HOST_ID).map((stored) => {
      const tabRoute = storedToRoute(stored);
      return {
        id: tabIdFor(tabRoute, stored.hostId),
        hostId: stored.hostId,
        route: tabRoute,
        ...(stored.pinned ? { pinned: true } : {}),
      };
    }),
  );

  // Fleet-derived pinned status per tab id (populated after `useHostFleet`
  // below). Kept in a ref so `openPreviewTab`/`openPermanentTab`/`sync` can
  // read the latest value synchronously without stale closures.
  const pinnedByTabIdRef = useRef<ReadonlyMap<string, boolean>>(new Map());
  const pinMetaByTabIdRef = useRef<
    ReadonlyMap<string, { sessionId: string | null; conversationId: string | null }>
  >(new Map());
  const pendingPinOpsRef = useRef<Set<string>>(new Set());

  // Computed synchronously during render — not in an effect — so navigating to
  // a session shows its tab immediately, with no one-frame flash of the
  // welcome pane while an effect catches up.
  const syncPinned = isTabRoute(route) && pinnedByTabIdRef.current.get(tabIdFor(route, here)) === true;
  const openTabs = useMemo(
    () =>
      tabListReducer(tabs, {
        type: 'sync',
        route,
        hostId: here,
        ...(syncPinned ? { pinned: true } : {}),
      }),
    [tabs, route, here, syncPinned],
  );

  // Reconcile the persisted reducer state once the merge above actually added
  // a tab (or a close/reorder below has run).
  useEffect(() => {
    if (openTabs !== tabs) {
      dispatch({
        type: 'sync',
        route,
        hostId: here,
        ...(syncPinned ? { pinned: true } : {}),
      });
    }
  }, [openTabs, tabs, route, here, syncPinned]);

  useEffect(() => {
    saveOpenTabRoutes(
      tabs.map((t) => ({
        ...routeToStored(t.route),
        hostId: t.hostId,
        ...(t.pinned ? { pinned: true as const } : {}),
      })),
    );
  }, [tabs]);

  const activeTabId = isTabRoute(route) ? tabIdFor(route, here) : null;

  // Mirrors of the two pieces of state `closeTab` needs to reason about,
  // updated on every render *and* eagerly by `closeTab` itself. Plain render
  // values would go stale between two calls in the same tick — e.g. closing a
  // tab and then, before React has re-rendered, closing the very neighbor it
  // just fell back to. `useCallback`'s closure over `activeTabId` would still
  // name the *first* tab in that second call, silently skip the fallback
  // navigation the second close actually needs, and leave `route` pointing at
  // a tab no longer in the list — which the sync effect above would then read
  // as "missing" and add straight back, resurrecting it as an inert ghost tab.
  // Reading and writing these refs synchronously, in the same call, keeps
  // consecutive same-tick closes each seeing the true result of the one
  // before it instead of a render that hasn't happened yet.
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  const routeRef = useRef(route);
  routeRef.current = route;
  // Same-tick-correctness mirror for the current host, for exactly the reason
  // the two above exist: `closeTab` may run twice before a render commits, and
  // the second call must compute tab ids against the host the first one left
  // the route on.
  const hereRef = useRef(here);
  hereRef.current = here;

  /** Navigate to a route on a specific host, preserving tab semantics. */
  const navOn = useCallback(
    (hostId: string, target: Route) => {
      hereRef.current = hostId;
      nav.openOn(hostId, target);
    },
    [nav],
  );

  // Per-tab close guards (used by `NotesVaultPage` to flush unsaved edits or
  // prompt before discarding a conflict draft when closing a vault tab via `×`).
  // Returns `true` if the tab closed, or `false` if paused on a confirmation dialog.
  const tabCloseGuardsRef = useRef(
    new Map<string, (forceClose: () => void, focusTab: () => void) => Promise<boolean>>(),
  );

  const registerTabCloseGuard = useCallback(
    (
      tabId: string,
      guard: ((forceClose: () => void, focusTab: () => void) => Promise<boolean>) | null,
    ) => {
      if (guard) tabCloseGuardsRef.current.set(tabId, guard);
      else tabCloseGuardsRef.current.delete(tabId);
    },
    [],
  );

  /** Removes a tab from the strip immediately without running close guards. */
  const forceCloseTab = useCallback(
    (id: string) => {
      const current = openTabsRef.current;
      if (!current.some((t) => t.id === id)) return;

      const activeId = isTabRoute(routeRef.current) ? tabIdFor(routeRef.current, hereRef.current) : null;
      const next = tabListReducer(current, { type: 'close', id });
      openTabsRef.current = next;
      dispatch({ type: 'close', id });

      if (activeId === id) {
        // Same "closing a tab focuses a neighbor" affordance as a browser. The
        // neighbour may live on another host, so the fallback navigation
        // carries that tab's own host rather than the current one — otherwise
        // closing the last tab of host A lands on host B's route under host
        // A's URL.
        const fallback = fallbackAfterClose(current, id);
        const fallbackRoute = fallback ? fallback.route : ({ name: 'list' } as const);
        routeRef.current = fallbackRoute;
        if (fallback) navOn(fallback.hostId, fallback.route);
        else onNavigate(fallbackRoute);
      }
    },
    [onNavigate, navOn],
  );

  /** Closes one tab, awaiting its close guard when present and returning whether
      the tab actually closed (false when paused on a Discard confirmation dialog). */
  const closeTabAsync = useCallback(
    async (id: string): Promise<boolean> => {
      const guard = tabCloseGuardsRef.current.get(id);
      if (guard) {
        const focusTab = (): void => {
          const targetTab = openTabsRef.current.find((t) => t.id === id);
          const activeId = isTabRoute(routeRef.current) ? tabIdFor(routeRef.current, hereRef.current) : null;
          if (targetTab && activeId !== id) {
            routeRef.current = targetTab.route;
            navOn(targetTab.hostId, targetTab.route);
          }
        };
        return guard(() => forceCloseTab(id), focusTab);
      }
      forceCloseTab(id);
      return true;
    },
    [forceCloseTab, navOn],
  );

  /** Removes a tab from the strip only — never an API call, so the session
      underneath keeps running exactly as it would if the strip did not exist.
      Tabs with an active close guard (e.g. an unsaved/conflicted note) are
      focused and allowed to flush or confirm before removal. */
  const closeTab = useCallback(
    (id: string) => {
      void closeTabAsync(id);
    },
    [closeTabAsync],
  );

  const reorderTabs = useCallback((orderedIds: string[]) => {
    openTabsRef.current = tabListReducer(openTabsRef.current, { type: 'reorder', orderedIds });
    dispatch({ type: 'reorder', orderedIds });
  }, []);

  /** Closes tabs sequentially for "Close All": unpinned tabs always close, and
      a pinned tab closes only when "Close All" was triggered on itself. Stops
      at the first guarded tab that pauses on a Discard confirmation dialog. */
  const closeAllTabs = useCallback(
    (sourceTabId?: string) => {
      const snapshot = tabsToCloseOnCloseAll(openTabsRef.current, sourceTabId);
      void (async () => {
        for (const tab of snapshot) {
          const closed = await closeTabAsync(tab.id);
          if (!closed) break;
        }
      })();
    },
    [closeTabAsync],
  );

  /** Closes every unpinned tab except `keepId` (pinned tabs stay open),
      stopping if a guarded tab pauses on a Discard confirmation dialog. */
  const closeOtherTabs = useCallback(
    (keepId: string) => {
      const snapshot = tabsToCloseOnCloseOthers(openTabsRef.current, keepId);
      void (async () => {
        for (const tab of snapshot) {
          const closed = await closeTabAsync(tab.id);
          if (!closed) break;
        }
      })();
    },
    [closeTabAsync],
  );

  /** Mirrors a left-tree pin toggle onto any already-open tab without opening a new one. */
  const syncOpenTabPin = useCallback((tabIds: readonly string[], pinned: boolean) => {
    let next = openTabsRef.current;
    let changed = false;
    for (const tabId of tabIds) {
      if (!next.some((t) => t.id === tabId)) continue;
      const updated = tabListReducer(next, { type: 'setPinned', id: tabId, pinned });
      if (updated !== next) {
        next = updated;
        changed = true;
      }
    }
    if (changed) {
      openTabsRef.current = next;
      for (const tabId of tabIds) {
        dispatch({ type: 'setPinned', id: tabId, pinned });
      }
    }
  }, []);

  /** A single click on a project-tree row: shows the chat without
      permanently adding a tab. Same ref-then-dispatch shape `closeTab` uses,
      for the same reason — a second click before this one's render commits
      must still see the tab this one just opened, not a stale empty list.
      If the tree item is pinned, it opens directly as a pinned tab at the front. */
  const openPreviewTab = useCallback(
    (hostId: string, tabRoute: TabRoute) => {
      const pinned = pinnedByTabIdRef.current.get(tabIdFor(tabRoute, hostId)) === true;
      openTabsRef.current = tabListReducer(openTabsRef.current, {
        type: 'openPreview',
        route: tabRoute,
        hostId,
        ...(pinned ? { pinned: true } : {}),
      });
      dispatch({
        type: 'openPreview',
        route: tabRoute,
        hostId,
        ...(pinned ? { pinned: true } : {}),
      });
      routeRef.current = tabRoute;
      navOn(hostId, tabRoute);
    },
    [navOn],
  );

  /** A double click: "keeps" the tab open for good, same slot, immune to
      being replaced by the next single click elsewhere in the tree. */
  const openPermanentTab = useCallback(
    (hostId: string, tabRoute: TabRoute) => {
      const pinned = pinnedByTabIdRef.current.get(tabIdFor(tabRoute, hostId)) === true;
      openTabsRef.current = tabListReducer(openTabsRef.current, {
        type: 'openPermanent',
        route: tabRoute,
        hostId,
        ...(pinned ? { pinned: true } : {}),
      });
      dispatch({
        type: 'openPermanent',
        route: tabRoute,
        hostId,
        ...(pinned ? { pinned: true } : {}),
      });
      routeRef.current = tabRoute;
      navOn(hostId, tabRoute);
    },
    [navOn],
  );

  const openSearchChats = useCallback(
    (query?: string, targetHostId?: string) => {
      const hostId = targetHostId ?? hereRef.current;
      const trimmed = query?.trim();
      const targetRoute: TabRoute = trimmed
        ? { name: 'search-chats', query: trimmed }
        : { name: 'search-chats' };
      openPermanentTab(hostId, targetRoute);
      setSearchChatsFocusSeq((seq) => seq + 1);
    },
    [openPermanentTab],
  );

  const openSearchHit = useCallback(
    (hostId: string, targetRoute: Route) => {
      if (isTabRoute(targetRoute)) {
        const targetTabId = tabIdFor(targetRoute, hostId);
        setJumpNonceByTabId((prev) => ({
          ...prev,
          [targetTabId]: (prev[targetTabId] ?? 0) + 1,
        }));
        openPermanentTab(hostId, targetRoute);
        return;
      }
      nav.openOn(hostId, targetRoute);
    },
    [nav, openPermanentTab],
  );

  const openBuildChat = useCallback(
    (watch: AgentBuildWatch) => {
      const targetHostId =
        hubMode && watch.hostId
          ? (findHostByManageId(hosts, watch.hostId)?.endpoint.id ?? watch.hostId)
          : here;
      if (watch.chatKind === 'planner' && watch.chatId) {
        openPermanentTab(targetHostId, { name: 'planner-chat', chatId: watch.chatId });
      } else if (watch.sessionId) {
        openPermanentTab(targetHostId, { name: 'terminal', sessionId: watch.sessionId });
      } else if (watch.conversationId) {
        openPermanentTab(targetHostId, { name: 'chat', conversationId: watch.conversationId });
      }
    },
    [here, hosts, hubMode, openPermanentTab],
  );

  /**
   * PA-262: Human-triggered "Send failure to agent" from the Live Panel or Hub
   * Agents dashboard. Routes strictly through the owning host's scoped client
   * (`/h/<hostId>/api/ci/agent-builds/:id/send-failure` in Hub mode, or the
   * active host endpoint in standalone mode) and opens the pushing chat so the
   * person sees their fenced prompt in the transcript.
   */
  const sendBuildFailure = useCallback(
    async (watch: AgentBuildWatch): Promise<SendCiFailureResponse> => {
      const targetEndpoint =
        hubMode && watch.hostId
          ? {
              id: watch.hostId,
              label: watch.hostLabel ?? watch.hostId,
              basePath: `/h/${encodeURIComponent(watch.hostId)}`,
            }
          : nav.endpointFor(here);
      try {
        const res = await clientFor(targetEndpoint).sendCiBuildFailure(watch.id);
        void (hubMode ? hubCiBuilds.refresh() : ciBuilds.refresh());
        const nextWatch: AgentBuildWatch =
          res.chatKind === 'session' && res.sessionId
            ? { ...watch, sessionId: res.sessionId }
            : res.chatKind === 'planner' && res.chatId
              ? { ...watch, chatId: res.chatId }
              : watch;
        openBuildChat(nextWatch);
        return res;
      } catch (err) {
        onApiError(err);
        throw err;
      }
    },
    [ciBuilds, here, hubCiBuilds, hubMode, nav, onApiError, openBuildChat],
  );

  /** PA-219: Clicking a Note vault title (full sidebar or floating panel)
      lands on the first pinned dashboard if `landingPage` is enabled, else the
      currently opened note in that vault tab, else the first pinned dashboard,
      else the last opened note in that vault. */
  const openVaultByTitle = useCallback(
    (hostId: string, vaultId: string) => {
      const existing = openTabsRef.current.find(
        (t) => t.id === tabIdFor({ name: 'notes-vault', vaultId }, hostId),
      );
      const openedNotePath =
        existing?.route.name === 'notes-vault' ? (existing.route.notePath ?? null) : null;
      const lastOpenedNotePath = getLastOpenedNotePath(hostId, vaultId);
      const hostApi = clientFor(nav.endpointFor(hostId));

      void (async () => {
        let rawDashboards: unknown;
        try {
          const cfg = await hostApi.getVaultConfig(vaultId);
          rawDashboards = cfg.config.dashboards;
        } catch {
          // Non-fatal: fall back to opened/recent note if vault config fails to load.
        }
        const targetPath = resolveVaultTitleNotePath({
          rawDashboards,
          openedNotePath,
          lastOpenedNotePath,
        });
        openPermanentTab(
          hostId,
          targetPath
            ? { name: 'notes-vault', vaultId, notePath: targetPath }
            : { name: 'notes-vault', vaultId },
        );
      })();
    },
    [nav, openPermanentTab],
  );

  /** Replaces an existing tab in place with a new route (e.g. promoting a preview
      tab or superseded session to a newly created session). */
  const replaceTab = useCallback(
    (id: string, hostId: string, tabRoute: TabRoute) => {
      const wasPinned = openTabsRef.current.some((t) => t.id === id && t.pinned);
      openTabsRef.current = tabListReducer(openTabsRef.current, {
        type: 'replace',
        id,
        route: tabRoute,
        hostId,
        ...(wasPinned ? { pinned: true } : {}),
      });
      dispatch({
        type: 'replace',
        id,
        route: tabRoute,
        hostId,
        ...(wasPinned ? { pinned: true } : {}),
      });
      routeRef.current = tabRoute;
      navOn(hostId, tabRoute);
      if (wasPinned && tabRoute.name === 'terminal') {
        void clientFor(nav.endpointFor(hostId))
          .setChatPin({ kind: 'session', id: tabRoute.sessionId, pinned: true })
          .catch(() => {
            /* best effort: server may already carry the conversation pin */
          });
      }
    },
    [nav, navOn],
  );

  const onReplaceSession = useCallback(
    (hostId: string, oldSessionId: string, newSessionId: string) => {
      // Built through `tabIdFor` rather than by hand: the id format is
      // host-qualified since PA-67, and a second copy of the formula here is
      // exactly how a session gets promoted into a tab that does not exist.
      const oldTabId = tabIdFor({ name: 'terminal', sessionId: oldSessionId }, hostId);
      const tabRoute: TabRoute = { name: 'terminal', sessionId: newSessionId };
      replaceTab(oldTabId, hostId, tabRoute);
    },
    [replaceTab],
  );

  // Single click from the sidebar previews; double click keeps. Anything
  // that opens a chat some other way (compose, resuming from a chat preview,
  // the tab-list dropdown, Agents fleet) calls `onNavigate` directly and
  // always lands as a normal permanent tab via the plain `sync` merge below.
  //
  // One fleet, every host (PA-67): a tab keeps streaming while you browse
  // another machine, so the poller cannot be scoped to the host currently
  // selected — `tabHostIds` below is what puts a background tab's host on the
  // foreground tier.
  const tabHostIds = useMemo(() => [...new Set(openTabs.map((tab) => tab.hostId))], [openTabs]);

  const fleet = useHostFleet({
    hosts,
    poll: {
      selectedHostId,
      collapsedHostIds: collapsed,
      tabHostIds,
      singleHost,
    },
    onOpen: (hostId, sessionId, opts) => {
      const tabRoute: TabRoute = { name: 'terminal', sessionId };
      if (opts?.preview) openPreviewTab(hostId, tabRoute);
      else openPermanentTab(hostId, tabRoute);
    },
    onOpenChat: (hostId, conversationId, opts) => {
      const tabRoute: TabRoute = { name: 'chat', conversationId };
      if (opts?.preview) openPreviewTab(hostId, tabRoute);
      else openPermanentTab(hostId, tabRoute);
    },
    onApiError,
    onReplaceSession,
  });

  /** The host the chrome reads from: whichever one `here` names. */
  const hereState = fleet.stateFor(here);
  const standaloneHostLabel =
    hereState.host?.name ?? hosts.find((candidate) => candidate.endpoint.id === here)?.label ?? null;

  const openFirstPendingApproval = useCallback(async () => {
    const target = await resolveFirstPendingApproval({
      hosts,
      hubData: agentSummary.hubData,
      standaloneData: agentSummary.standaloneData,
      fleet,
    });
    if (target) {
      openPermanentTab(target.hostId, target.route);
      return;
    }
    const fallbackHost = firstHostWithNeed(
      hosts,
      agentSummary.hubData,
      agentSummary.standaloneData,
    );
    if (fallbackHost) {
      openPermanentTab(fallbackHost, { name: 'agents' });
    } else if (hubMode) {
      onNavigate({ name: 'hub-agents' }, { hostId: null });
    } else {
      openPermanentTab(here, { name: 'agents' });
    }
  }, [
    hosts,
    agentSummary.hubData,
    agentSummary.standaloneData,
    fleet,
    openPermanentTab,
    hubMode,
    here,
    onNavigate,
  ]);

  // Title and live status for the tab strip come from the same polled project
  // lists the sidebar already renders from — no separate fetch per tab. Keyed
  // by *tab id*, which is host-qualified, so two hosts' identically-titled
  // chats (or identical session ids) cannot overwrite each other's entry.
  const { chatById, pinnedByTabId, pinMetaByTabId } = useMemo(() => {
    const map = new Map<
      string,
      { title: string; status: ChatDotState | null; statusLabel?: string | undefined }
    >();
    const pinnedMap = new Map<string, boolean>();
    const metaMap = new Map<string, { sessionId: string | null; conversationId: string | null }>();
    for (const host of hosts) {
      const hostId = host.endpoint.id;
      const state = fleet.stateFor(hostId);
      const planner = fleet.plannerFor(hostId);
      // Shells are folded in alongside the project tree's own chats. They left
      // `projects` when they became their own category (PA-25), and a shell is
      // very much tabbable — without this every open terminal tab decayed to
      // its raw session id, which is the exact failure `knownTitles` below
      // exists to soften and has no reason to be hit deliberately.
      const rows = [...allChats(state.projects ?? []), ...(state.shells ?? [])];
      for (const chat of rows) {
        const isPinned = Boolean(chat.pinned);
        const meta = { sessionId: chat.sessionId, conversationId: chat.conversationId };
        if (chat.sessionId) {
          const tid = tabIdFor({ name: 'terminal', sessionId: chat.sessionId }, hostId);
          map.set(tid, {
            title: chat.title,
            status: chatDotState(chat),
          });
          pinnedMap.set(tid, isPinned);
          metaMap.set(tid, meta);
        }
        if (chat.conversationId) {
          const cid = tabIdFor({ name: 'chat', conversationId: chat.conversationId }, hostId);
          map.set(cid, {
            title: chat.title,
            status: chatDotState(chat),
          });
          pinnedMap.set(cid, isPinned);
          metaMap.set(cid, meta);
        }
      }
      // A planner chat has no process, so no "live but idle" state; it gets
      // the running/approval/unread dot its sidebar row draws (PA-165).
      // Unlike `state.projects` (bounded to the 60 most recently touched
      // conversations), `listPlannerChats()` returns every chat, so a planner
      // tab's title never ages out of this map the way an old project chat's
      // can — see `knownTitles` below for that case.
      for (const chat of planner.chats) {
        const pid = tabIdFor({ name: 'planner-chat', chatId: chat.id }, hostId);
        map.set(pid, {
          title: chat.title ?? 'Untitled chat',
          status: plannerChatDotState(chat),
          statusLabel: plannerChatDotLabel(chat),
        });
        pinnedMap.set(pid, Boolean(chat.pinned));
      }
      for (const vault of fleet.vaultsFor(hostId)) {
        const vid = tabIdFor({ name: 'notes-vault', vaultId: vault.id }, hostId);
        pinnedMap.set(vid, Boolean(vault.pinned));
      }
    }
    return { chatById: map, pinnedByTabId: pinnedMap, pinMetaByTabId: metaMap };
  }, [hosts, fleet]);

  pinnedByTabIdRef.current = pinnedByTabId;
  pinMetaByTabIdRef.current = pinMetaByTabId;

  // Keep open tabs' pinned state synchronized with server-persisted tree pins
  // (e.g. toggled from another device, phone, or left tree). Skips any tab
  // currently in flight inside `togglePinTab` so stale poll ticks never revert.
  useEffect(() => {
    if (pinnedByTabId.size === 0) return;
    const updates = new Map<string, boolean>();
    for (const tab of openTabsRef.current) {
      if (pendingPinOpsRef.current.has(tab.id)) continue;
      const serverPinned = pinnedByTabId.get(tab.id);
      if (serverPinned !== undefined && serverPinned !== Boolean(tab.pinned)) {
        updates.set(tab.id, serverPinned);
      }
    }
    if (updates.size > 0) {
      openTabsRef.current = tabListReducer(openTabsRef.current, { type: 'syncPinned', updates });
      dispatch({ type: 'syncPinned', updates });
    }
  }, [pinnedByTabId]);

  const togglePinTab = useCallback(
    (id: string) => {
      const target = openTabsRef.current.find((t) => t.id === id);
      if (!target) return;
      const nextPinned = !target.pinned;
      openTabsRef.current = tabListReducer(openTabsRef.current, {
        type: 'setPinned',
        id,
        pinned: nextPinned,
      });
      dispatch({ type: 'setPinned', id, pinned: nextPinned });

      let req: SetChatPinRequest | null = null;
      const companionIds: string[] = [id];
      if (target.route.name === 'terminal') {
        const meta = pinMetaByTabIdRef.current.get(id);
        req = {
          kind: 'session',
          id: target.route.sessionId,
          pinned: nextPinned,
          ...(meta?.conversationId ? { conversationId: meta.conversationId } : {}),
        };
        if (meta?.conversationId) {
          companionIds.push(
            tabIdFor({ name: 'chat', conversationId: meta.conversationId }, target.hostId),
          );
        }
      } else if (target.route.name === 'chat') {
        const meta = pinMetaByTabIdRef.current.get(id);
        req = {
          kind: 'conversation',
          id: target.route.conversationId,
          pinned: nextPinned,
          ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
        };
        if (meta?.sessionId) {
          companionIds.push(
            tabIdFor({ name: 'terminal', sessionId: meta.sessionId }, target.hostId),
          );
        }
      } else if (target.route.name === 'planner-chat') {
        req = { kind: 'planner', id: target.route.chatId, pinned: nextPinned };
      } else if (target.route.name === 'notes-vault') {
        req = { kind: 'vault', id: target.route.vaultId, pinned: nextPinned };
      }

      if (!req) return;
      const pinRequest = req;
      for (const cid of companionIds) pendingPinOpsRef.current.add(cid);
      void (async () => {
        try {
          await clientFor(nav.endpointFor(target.hostId)).setChatPin(pinRequest);
          await fleet.refreshHost(target.hostId);
        } catch (err) {
          onApiError(err);
        } finally {
          for (const cid of companionIds) pendingPinOpsRef.current.delete(cid);
        }
      })();
    },
    [nav, fleet, onApiError],
  );

  const handleTreeChatPinChanged = useCallback(
    (hostId: string, chat: ChatSummary, pinned: boolean) => {
      const ids: string[] = [];
      if (chat.sessionId) ids.push(tabIdFor({ name: 'terminal', sessionId: chat.sessionId }, hostId));
      if (chat.conversationId) {
        ids.push(tabIdFor({ name: 'chat', conversationId: chat.conversationId }, hostId));
      }
      if (ids.length > 0) syncOpenTabPin(ids, pinned);
    },
    [syncOpenTabPin],
  );

  // Every title/live pair this tab bar has ever seen for a given id, kept
  // around after `chatById` stops carrying it. `ProjectService.list` only
  // loads the `conversationLimit` (60) most recently touched transcripts —
  // an intentional bound on a long-lived install's disk-scan cost, not a
  // bug — so a tab left open on an old, otherwise-idle chat is expected to
  // silently age out of every future poll once enough newer chats pile up
  // elsewhere. Without this cache that tab's title decayed to its raw
  // session/conversation id and stayed that way, because nothing about an
  // idle chat ever bumps it back into the top 60. A `Map` ref, not state:
  // updating it must never itself trigger a render, only make the next one
  // (already scheduled by the `state.projects` change that fed `chatById`)
  // more informed.
  const knownTitles = useRef(
    new Map<string, { title: string; status: ChatDotState | null; statusLabel?: string | undefined }>(),
  );
  // PA-178: a browser tab is titled with what it belongs to (a project folder
  // or a Pocket Agent), which only its own page learns from the server.
  const [browserLabels, setBrowserLabels] = useState<ReadonlyMap<string, string>>(() => new Map());
  const setBrowserLabel = useCallback((tabId: string, label: string) => {
    setBrowserLabels((prev) => (prev.get(tabId) === label ? prev : new Map(prev).set(tabId, label)));
  }, []);
  useEffect(() => {
    for (const [id, entry] of chatById) knownTitles.current.set(id, entry);
  }, [chatById]);

  // Only informative once two hosts have tabs open at the same time; before
  // that a label on every tab is noise repeating what the rail already says.
  const showTabHosts = tabHostIds.length > 1;
  const hostLabelFor = (hostId: string): string | null => {
    if (!showTabHosts) return null;
    return hosts.find((host) => host.endpoint.id === hostId)?.label ?? hostId;
  };

  // PA-205: Re-render tab bar icons whenever an open `notes-vault` tab's vault
  // icons cache updates.
  const [, setVaultIconTabTick] = useState(0);
  const openVaultTabKeys = openTabs
    .filter((t): t is typeof t & { route: { name: 'notes-vault'; vaultId: string; notePath?: string } } =>
      t.route.name === 'notes-vault',
    )
    .map((t) => `${t.hostId}\0${t.route.vaultId}`)
    .join('\n');
  useEffect(() => {
    if (!openVaultTabKeys) return;
    const unsubs: Array<() => void> = [];
    const seen = new Set<string>();
    for (const pair of openVaultTabKeys.split('\n')) {
      if (!pair || seen.has(pair)) continue;
      seen.add(pair);
      const [hId, vId] = pair.split('\0');
      if (hId && vId) {
        unsubs.push(subscribeVaultIcons(hId, vId, () => setVaultIconTabTick((n) => n + 1)));
      }
    }
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [openVaultTabKeys]);

  const tabsForBar: Tab[] = openTabs.map((tab) => {
    const pinned = Boolean(tab.pinned);
    // The shared admin-page tab (settings/cron/webhooks/planner and each
    // one's own detail route, PA-36 round 2) has a fixed title per
    // sub-route and no live concept — never sourced from `chatById`, so
    // it is special-cased before that lookup rather than needing a fake
    // row injected into that map.
    if (isUtilityTabRoute(tab.route)) {
      return {
        id: tab.id,
        title: utilityTabTitle(tab.route),
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
      };
    }
    if (tab.route.name === 'agents') {
      return {
        id: tab.id,
        title: 'Agents',
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
      };
    }
    if (tab.route.name === 'search-chats') {
      return {
        id: tab.id,
        title: tab.route.query ? `Search: ${tab.route.query}` : 'Search chats',
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
        icon: <Icon name="search" size={14} className="tab-icon" />,
      };
    }
    if (tab.route.name === 'trash') {
      return {
        id: tab.id,
        title: 'Recycle bin',
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
        icon: <Icon name="trash" size={14} className="tab-icon" />,
      };
    }
    if (tab.route.name === 'browser') {
      return {
        id: tab.id,
        title: `Browser · ${browserLabels.get(tab.id) ?? tab.route.browserId}`,
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
      };
    }
    if (tab.route.name === 'notes-vault') {
      const vaultId = tab.route.vaultId;
      const vaultInfo = fleet.vaultsFor(tab.hostId).find((v) => v.id === vaultId);
      const vaultTitle = vaultInfo?.name ?? vaultId;
      const notePath = tab.route.notePath;
      const isCalendar = notePath === CALENDAR_VIRTUAL_PATH;
      const isKnowledgeHub = notePath === KNOWLEDGE_HUB_VIRTUAL_PATH;
      const isVaultSettings = notePath === VAULT_SETTINGS_VIRTUAL_PATH;
      const cachedIcons = getCachedVaultIcons(tab.hostId, vaultId);
      const noteIcon =
        notePath && !isCalendar && !isKnowledgeHub && !isVaultSettings
          ? (cachedIcons?.icons[notePath] ?? null)
          : null;
      return {
        id: tab.id,
        title: isCalendar
          ? `Calendar · ${vaultTitle}`
          : isKnowledgeHub
            ? `Knowledge Hub · ${vaultTitle}`
            : isVaultSettings
              ? `Settings · ${vaultTitle}`
              : `Notes · ${vaultTitle}`,
        status: null,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
        icon: isCalendar ? (
          <Icon name="calendar" size={14} className="tab-icon" />
        ) : isKnowledgeHub ? (
          <Icon name="brain" size={14} className="tab-icon" />
        ) : isVaultSettings ? (
          <Icon name="settings" size={14} className="tab-icon" />
        ) : noteIcon ? (
          <VaultIcon
            icon={noteIcon}
            svgs={cachedIcons?.svgs}
            fallback="file"
            size={14}
            className="tab-icon"
          />
        ) : null,
      };
    }
    const found = chatById.get(tab.id) ?? knownTitles.current.get(tab.id);
    if (found) {
      return {
        id: tab.id,
        title: found.title,
        // A cached entry's dot is however old the cache is, so only a chat in
        // the current poll draws one.
        status: chatById.has(tab.id) ? found.status : null,
        statusLabel: chatById.has(tab.id) ? found.statusLabel : undefined,
        preview: tab.preview ?? false,
        pinned,
        hostLabel: hostLabelFor(tab.hostId),
      };
    }
    // Never seen at all — a tab restored from `open-tabs-pref` whose chat had
    // already aged out of the poll window before this tab bar ever mounted
    // (or, for a planner chat, whose chat was deleted outright — see the
    // comment on `chatById` above for why that map can't simply be missing
    // it any other way). Same fallback `AgentPage`'s own topbar uses
    // (`session?.title ?? sessionId`); the tab closes itself via the "this
    // session/chat no longer exists" screen if it really is gone rather than
    // just unpolled.
    const fallback =
      tab.route.name === 'terminal'
        ? tab.route.sessionId
        : tab.route.name === 'chat'
          ? tab.route.conversationId
          : tab.route.chatId;
    return {
      id: tab.id,
      title: fallback,
      status: tab.route.name === 'terminal' ? 'idle' : null,
      preview: tab.preview ?? false,
      pinned,
      hostLabel: hostLabelFor(tab.hostId),
    };
  });

  const activeSessionId = route.name === 'terminal' ? route.sessionId : null;
  const activeConversationId = route.name === 'chat' ? route.conversationId : null;
  // Shells count too — see the same fix in `ProjectsPage` (PA-25). Summed
  // across the hosts on screen, which is what the badge is about.
  const runningCount = visible.reduce((total, host) => {
    const hostState = fleet.stateFor(host.endpoint.id);
    return (
      total +
      (hostState.projects?.reduce((n, p) => n + p.chats.filter((c) => c.live).length, 0) ?? 0) +
      (hostState.shells?.filter((s) => s.live).length ?? 0)
    );
  }, 0);

  const canDockSidebar = useCanDockSidebar();
  const [layoutMode, setLayoutMode] = useLayoutMode();
  const [sidebarWidth, setSidebarWidth] = useState<number>(getSidebarWidthPref);
  const [sidebarCollapsedPref, setSidebarCollapsedPrefState] = useState<boolean>(getSidebarCollapsedPref);
  const [floatingSidebarMinimized, setFloatingSidebarMinimizedState] = useState<boolean>(
    getFloatingSidebarMinimizedPref,
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [snapCollapsePreview, setSnapCollapsePreview] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const isResizingRef = useRef(false);

  const setSidebarCollapsed = useCallback((collapsedNext: boolean) => {
    setSidebarCollapsedPrefState(collapsedNext);
    setSidebarCollapsedPref(collapsedNext);
    if (collapsedNext) setMenuOpen(false);
  }, []);

  const setFloatingSidebarMinimized = useCallback((minimizedNext: boolean) => {
    setFloatingSidebarMinimizedState(minimizedNext);
    setFloatingSidebarMinimizedPref(minimizedNext);
  }, []);

  // Widening back past the dock threshold clears any temporary narrow overlay drawer
  // and restores the user's wide-screen docked/collapsed preference.
  useEffect(() => {
    if (canDockSidebar) setDrawerOpen(false);
  }, [canDockSidebar]);

  // Selecting a chat/note/view from the narrow overlay drawer dismisses the drawer
  // immediately so the newly opened pane isn't left behind it.
  useEffect(() => {
    if (!canDockSidebar) setDrawerOpen(false);
  }, [canDockSidebar, route]);

  const isDockedSidebar = canDockSidebar && !sidebarCollapsedPref;
  const isDrawerSidebar = !canDockSidebar && drawerOpen;
  const showSidebar = isDockedSidebar || isDrawerSidebar;
  const showSidebarDock = !showSidebar && floatingSidebarMinimized;
  const showFloatingPanel = !showSidebar && !floatingSidebarMinimized;

  const sidebarRunningCount = useMemo(
    () => (hubView ? 0 : countFloatingSidebarRunning(visible, fleet)),
    [hubView, visible, fleet],
  );

  useEffect(() => {
    if (!isDrawerSidebar) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !menuOpen) setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isDrawerSidebar, menuOpen]);

  // PA-323 / PA-324: Desktop keyboard shortcut Cmd/Ctrl+Shift+F opens Chat Transcript Search
  // (Hub-wide `#/hub/chats` when in Hub view, per-host tab otherwise) without hijacking
  // CodeMirror editors, terminals, or focused inputs.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!shouldTriggerTranscriptSearchShortcut(e)) return;
      e.preventDefault();
      if (hubView && directory.source === 'hub') {
        const existingHubQuery =
          routeRef.current.name === 'hub-chats-search' ? routeRef.current.query : undefined;
        openHubChatsSearch(existingHubQuery);
        return;
      }
      const existingSearchTab =
        routeRef.current.name === 'search-chats' ? routeRef.current.query : undefined;
      openSearchChats(existingSearchTab ?? (search.trim() || undefined));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [directory.source, hubView, openHubChatsSearch, openSearchChats, search]);

  const handleCollapseOrCloseSidebar = useCallback(() => {
    setMenuOpen(false);
    if (canDockSidebar) setSidebarCollapsed(true);
    else setDrawerOpen(false);
  }, [canDockSidebar, setSidebarCollapsed]);

  const handleExpandSidebar = useCallback(() => {
    if (canDockSidebar) setSidebarCollapsed(false);
    else setDrawerOpen(true);
  }, [canDockSidebar, setSidebarCollapsed]);

  const handleResizerMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      isResizingRef.current = true;
      setIsResizing(true);
      setSnapCollapsePreview(false);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const sidebarLeft =
        e.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
      const widthBeforeDrag = sidebarWidth;

      const onMouseMove = (moveEvent: MouseEvent) => {
        if (!isResizingRef.current) return;
        const rawWidth = moveEvent.clientX - sidebarLeft;
        if (shouldCollapseSidebarOnDrag(rawWidth)) {
          setSnapCollapsePreview(true);
          setSidebarWidth(MIN_SIDEBAR_WIDTH);
        } else {
          setSnapCollapsePreview(false);
          setSidebarWidth(clampSidebarWidth(rawWidth));
        }
      };

      const onMouseUp = (upEvent: MouseEvent) => {
        if (!isResizingRef.current) return;
        isResizingRef.current = false;
        setIsResizing(false);
        setSnapCollapsePreview(false);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);

        const rawWidth = upEvent.clientX - sidebarLeft;
        if (shouldCollapseSidebarOnDrag(rawWidth)) {
          setSidebarWidth(widthBeforeDrag);
          setSidebarCollapsed(true);
          return;
        }
        const finalWidth = clampSidebarWidth(rawWidth);
        setSidebarWidth(finalWidth);
        setSidebarWidthPref(finalWidth);
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [sidebarWidth, setSidebarCollapsed],
  );

  const handleResizerDoubleClick = useCallback(() => {
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    setSidebarWidthPref(DEFAULT_SIDEBAR_WIDTH);
  }, []);

  const handleResizerKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? 32 : 16;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = clampSidebarWidth(sidebarWidth - step);
        setSidebarWidth(next);
        setSidebarWidthPref(next);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = clampSidebarWidth(sidebarWidth + step);
        setSidebarWidth(next);
        setSidebarWidthPref(next);
      } else if (e.key === 'Home') {
        e.preventDefault();
        setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
        setSidebarWidthPref(DEFAULT_SIDEBAR_WIDTH);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const next = sidebarWidth > DEFAULT_SIDEBAR_WIDTH + 50 ? DEFAULT_SIDEBAR_WIDTH : 450;
        setSidebarWidth(next);
        setSidebarWidthPref(next);
      }
    },
    [sidebarWidth],
  );

  // The rail is chrome, not a category, so it is a *third grid column* rather
  // than anything inside the sidebar — which is what lets the three shared
  // home-screen categories stay identical to the phone's, in the same order,
  // with a host switcher that the phone expresses as a sheet instead. Hidden
  // entirely with a single host: a 56px column holding one tile is clutter,
  // and its absence is half of what keeps a standalone desktop unchanged.
  const showRail = !singleHost || directory.source === 'hub';

  const tabActionsRef = useRef<DesktopTabActions>({
    closeTab: () => {},
    forceCloseTab: () => {},
    replaceTab: () => {},
    openOn: () => {},
    openPermanentTab: () => {},
    openSearchHit: () => {},
    navOn: () => {},
    refreshHost: () => {},
    setBrowserLabel: () => {},
    registerTabCloseGuard: () => {},
    onApiError: () => {},
  });
  tabActionsRef.current = {
    closeTab,
    forceCloseTab,
    replaceTab,
    openOn: (hostId, target) => nav.openOn(hostId, target),
    openPermanentTab,
    openSearchHit,
    navOn,
    refreshHost: (hostId) => {
      void fleet.refreshHost(hostId);
    },
    setBrowserLabel,
    registerTabCloseGuard,
    onApiError,
  };
  const desktopTabActions = useMemo<DesktopTabActions>(
    () => ({
      closeTab: (id) => tabActionsRef.current.closeTab(id),
      forceCloseTab: (id) => tabActionsRef.current.forceCloseTab(id),
      replaceTab: (tabId, hostId, nextRoute) => tabActionsRef.current.replaceTab(tabId, hostId, nextRoute),
      openOn: (hostId, target) => tabActionsRef.current.openOn(hostId, target),
      openPermanentTab: (hostId, tabRoute) => tabActionsRef.current.openPermanentTab(hostId, tabRoute),
      openSearchHit: (hostId, targetRoute) => tabActionsRef.current.openSearchHit(hostId, targetRoute),
      navOn: (hostId, target) => tabActionsRef.current.navOn(hostId, target),
      refreshHost: (hostId) => tabActionsRef.current.refreshHost(hostId),
      setBrowserLabel: (tabId, label) => tabActionsRef.current.setBrowserLabel(tabId, label),
      registerTabCloseGuard: (tabId, guard) => tabActionsRef.current.registerTabCloseGuard(tabId, guard),
      onApiError: (error) => tabActionsRef.current.onApiError(error),
    }),
    [],
  );

  return (
    <div
      className={`desktop-shell${showRail ? ' with-rail' : ''}${!isDockedSidebar ? ' sidebar-collapsed' : ''}`}
      style={{
        gridTemplateColumns: !isDockedSidebar
          ? showRail
            ? 'var(--host-rail-width) minmax(0, 1fr)'
            : 'minmax(0, 1fr)'
          : showRail
            ? `var(--host-rail-width) ${sidebarWidth}px minmax(0, 1fr)`
            : `${sidebarWidth}px minmax(0, 1fr)`,
      }}
    >
      {showRail && (
        <HostRail
          hosts={hosts}
          selectedHostId={selectedHostId}
          onSelectAll={() => nav.goToHost(null)}
          onSelect={(hostId) => nav.goToHost(hostId)}
          onAdd={() => setShowAddHost(true)}
          canManage={directory.canManage}
          hub={hubMode ? { active: hubView, onSelect: openHub } : null}
          liveDock={
            !statusPanelOpen
              ? {
                  totals: agentSummary.totals,
                  ciDock,
                  onRestore: () => setStatusPanelOpen(true),
                }
              : null
          }
          sidebarDock={
            showSidebarDock
              ? {
                  runningCount: sidebarRunningCount,
                  onRestore: () => setFloatingSidebarMinimized(false),
                }
              : null
          }
        />
      )}
      {isDrawerSidebar && (
        <div
          className="sidebar-drawer-backdrop"
          role="presentation"
          onClick={() => setDrawerOpen(false)}
        />
      )}
      {showSidebar && (
      <aside
        className={`sidebar${isDrawerSidebar ? ' sidebar--drawer' : ''}${isDockedSidebar && isCompactSidebarWidth(sidebarWidth) ? ' sidebar--compact' : ''}${snapCollapsePreview ? ' will-collapse' : ''}`}
      >
        {isDockedSidebar && (
          <div
            className={`sidebar-resizer${isResizing ? ' resizing' : ''}${snapCollapsePreview ? ' will-collapse' : ''}`}
            onMouseDown={handleResizerMouseDown}
            onDoubleClick={handleResizerDoubleClick}
            onKeyDown={handleResizerKeyDown}
            tabIndex={0}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuenow={sidebarWidth}
            aria-valuemin={MIN_SIDEBAR_WIDTH}
            aria-valuemax={MAX_SIDEBAR_WIDTH}
            title="Drag to resize or pull far left to collapse (double-click or Home to reset)"
          />
        )}
        <div className="sidebar-info">
          <header className="sidebar-head">
          <div className="sidebar-brand">
            <strong>Remote</strong>
            {/* No `onClick`: the rail is the desktop switcher, and a second
                affordance for the same action in the brand line is one too
                many. */}
            {hubView ? (
              <span className="host-chip">
                <Icon name="hub" />
                <span className="host-name">Hub</span>
              </span>
            ) : (
              <HostChip
                host={hereState.host}
                record={hosts.find((candidate) => candidate.endpoint.id === here) ?? null}
                compatibility={hereState.hostCompatibility}
                allHosts={nav.selection.mode === 'all' && !singleHost}
              />
            )}
            {/* Which exact builds are running, at a glance and labelled by
                component (PA-107) — see `BuildVersions`. Desktop-only: the
                phone header's `.home-title` reuses the same `HostChip` but
                has no room for more lines; the phone's host sheet carries
                the Hub line instead. */}
            {(() => {
              const allView = nav.selection.mode === 'all' && !singleHost;
              const selectedRecord = allView
                ? null
                : (hosts.find((candidate) => candidate.endpoint.id === here) ?? null);
              const line = serverVersionLine(hosts, selectedRecord);
              return (
                <BuildVersions
                  className="sidebar-version"
                  // The Hub view is about no one server (PA-110).
                  showServer={!hubView}
                  server={line.text}
                  serverDetail={line.detail}
                  drift={selectedRecord ? hostDriftMessage(selectedRecord) : null}
                  hubVersion={directory.hubVersion}
                />
              );
            })()}
          </div>
          <PushToggle compact />
          <button
            type="button"
            className="round-btn plain sidebar-collapse-btn"
            onClick={handleCollapseOrCloseSidebar}
            aria-label={isDrawerSidebar ? 'Close sidebar' : 'Collapse sidebar'}
            title={isDrawerSidebar ? 'Close sidebar' : 'Collapse sidebar'}
          >
            <Icon name={isDrawerSidebar ? 'close' : 'dock-left'} size={18} />
          </button>
          <button
            type="button"
            className="round-btn plain"
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="More"
            aria-expanded={menuOpen}
          >
            <Icon name="ellipsis" size={20} />
          </button>
          {menuOpen && (
            <OverflowMenu
              onClose={() => setMenuOpen(false)}
              // PA-110: disjoint sets — Hub items with the Hub selected,
              // server items with a host selected. `overflowMenuItems` decides.
              items={overflowMenuItems({
                view: hubView ? 'hub' : 'host',
                source: directory.source,
                layout: 'desktop',
                layoutMode,
                runningCount,
              })}
              handlers={menuHandlers(
                (action) => {
                  setMenuOpen(false);
                  action();
                },
                hubView
                  ? {
                      refresh: () => directory.refresh(),
                      'approve-device': () => {
                        setDrawerOpen(false);
                        setShowApproveDevice(true);
                      },
                      'hub-overview': openHub,
                      'hub-agents': openHubAgents,
                      'hub-add-host': () => setShowAddHost(true),
                      'hub-templates': () => onNavigate({ name: 'hub-templates' }, { hostId: null }),
                      'hub-notes-search': () => openHubNotesSearch(),
                      'hub-chats-search': () => openHubChatsSearch(),
                      layout: () => setLayoutMode(toggledLayoutMode(layoutMode, 'desktop')),
                      signout: onLogout,
                    }
                  : {
                      refresh: () => {
                        void fleet.refreshAll();
                        directory.refresh();
                      },
                      'approve-device': () => {
                        setDrawerOpen(false);
                        setShowApproveDevice(true);
                      },
                      'search-chats': () => {
                        setDrawerOpen(false);
                        openSearchChats();
                      },
                      shell: () => {
                        setDrawerOpen(false);
                        setShowShell(here);
                      },
                      hidden: () => {
                        setDrawerOpen(false);
                        setShowHidden(here);
                      },
                      running: () => {
                        setDrawerOpen(false);
                        setShowRunning(here);
                      },
                      hosts: () => {
                        setDrawerOpen(false);
                        setShowHostSheet(true);
                      },
                      // PA-36: Settings is a singleton tab — `openPermanentTab`
                      // dedups by `tabIdFor`'s id, so opening it again from here
                      // just switches to the one already open rather than adding a
                      // second. Since PA-67 that id is per host, because a cron job
                      // or a webhook belongs to one machine and one global admin tab
                      // would show the wrong one's rows under the right title.
                      settings: () => openPermanentTab(here, { name: 'settings' }),
                      cron: () => onNavigate({ name: 'cron' }),
                      webhooks: () => onNavigate({ name: 'webhooks' }),
                      browsers: () => onNavigate({ name: 'browsers' }),
                      planner: () => onNavigate({ name: 'planner' }),
                      providers: () => onNavigate({ name: 'providers' }),
                      advanced: () => {
                        setDrawerOpen(false);
                        setShowAdvanced(here);
                      },
                      layout: () => setLayoutMode(toggledLayoutMode(layoutMode, 'desktop')),
                      signout: onLogout,
                    },
              )}
            />
          )}
        </header>
        {!showRail && !statusPanelOpen && (
          <div className="sidebar-live-row">
            <AgentLivePill
              totals={agentSummary.totals}
              ciDock={ciDock}
              variant="sidebar"
              onClick={() => setStatusPanelOpen(true)}
            />
          </div>
        )}
        {!hubView && (
          <>
            <div className="sidebar-actions">
              <button
                type="button"
                className="new-chat-btn"
                onClick={() => nav.openOn(here, { name: 'compose' })}
              >
                <Icon name="compose" size={18} />
                New chat
              </button>
              <button
                type="button"
                className="shell-nav-btn"
                onClick={() => setShowShell(here)}
              >
                <Icon name="agent-shell" size={16} />
                Shell
              </button>
              <button
                type="button"
                className={route.name === 'agents' ? 'agents-nav-btn active' : 'agents-nav-btn'}
                onClick={() => openPermanentTab(here, { name: 'agents' })}
                aria-pressed={route.name === 'agents'}
              >
                <Icon name="agents" size={16} />
                Agents
              </button>
            </div>

            <div className="sidebar-search">
              <SearchField
                value={search}
                onChange={setSearch}
                onSearchTranscripts={(q) => openSearchChats(q)}
                {...(hubMode && hosts.length > 1
                  ? { onSearchAllHosts: (q) => openHubChatsSearch(q) }
                  : {})}
              />
              {hubMode && visible.length > 1 && (
                <HubAllHostsChatsLink query={search} onOpen={(q) => openHubChatsSearch(q)} />
              )}
              <HomeFilterToggles
                liveOnly={liveOnly}
                onLiveOnlyChange={setLiveOnly}
                pinnedOnly={pinnedOnly}
                onPinnedOnlyChange={setPinnedOnly}
                onOpenTrash={() => {
                  setDrawerOpen(false);
                  if (routeRef.current.name === 'trash' && hereRef.current === here) {
                    setTrashRefreshSeq((seq) => seq + 1);
                  }
                  openPermanentTab(here, { name: 'trash' });
                }}
                trashActive={route.name === 'trash'}
                {...(!singleHost
                  ? {
                      trashTitle: `Recycle bin (${hosts.find((h) => h.endpoint.id === here)?.label ?? here})`,
                    }
                  : {})}
              />
            </div>
          </>
        )}
        </div>

        {hubView ? (
          <HubSidebar
            route={route}
            hosts={hosts}
            fleet={fleetProp}
            onOverview={openHub}
            onAgentsDashboard={openHubAgents}
            onTemplates={() => onNavigate({ name: 'hub-templates' }, { hostId: null })}
            onNotesSearch={() => openHubNotesSearch()}
            onChatsSearch={() => openHubChatsSearch()}
            onOpenHost={(hostId) => nav.goToHost(hostId)}
            onAddHost={() => setShowAddHost(true)}
            canManage={directory.canManage}
          />
        ) : (
        <>
        <div className="sidebar-scroll">
          {hubMode && visible.length > 1 && !liveOnly && !pinnedOnly && (
            <div className="hub-notes-home-card">
              <HubNotesSearch
                compact
                hosts={hosts}
                onOpenNote={(routingHostId, vaultId, notePath) => {
                  emitVaultNoteOpenIntent({
                    hostId: routingHostId,
                    vaultId,
                    path: notePath,
                    mode: 'permanent',
                  });
                  openPermanentTab(routingHostId, { name: 'notes-vault', vaultId, notePath });
                }}
                onExpand={(q) => openHubNotesSearch(q)}
                onApiError={onApiError}
              />
            </div>
          )}
          {visible.map((host) => {
            const hostId = host.endpoint.id;
            const hostState = fleet.stateFor(hostId);
            const planner = fleet.plannerFor(hostId);
            // The active highlight only applies to the host the route is on:
            // two hosts can share a session id, and highlighting both rows
            // would claim the other machine's chat is the one on screen.
            const activeHere = hostId === here;
            const hostCiBuilds = hubMode
              ? ciBuildsForHubHost(hubCiBuilds.items, host.hubHostId ?? hostId)
              : activeHere
                ? ciBuilds.items
                : undefined;
            return (
              <HostProvider
                key={hostId}
                endpoint={host.endpoint}
                {...(host.hubHostId ? { hubHostId: host.hubHostId } : {})}
              >
                <HostGroup
                  host={host}
                  show={!singleHost}
                  collapsed={collapsed.includes(hostId)}
                  onToggle={() => setCollapsed((prev) => toggleCollapsedHost(prev, hostId))}
                  onSelect={() => nav.goToHost(hostId)}
                  actions={
                    <button
                      type="button"
                      className="round-btn plain"
                      onClick={() => nav.openOn(hostId, { name: 'compose' })}
                      aria-label={`New chat on ${host.label}`}
                      title={`New chat on ${host.label}`}
                    >
                      <Icon name="compose" size={16} />
                    </button>
                  }
                >
                  {hostState.error && (
                    <div className="error-box" role="alert">
                      {hostState.error}
                    </div>
                  )}
                  {/* PA-61 — see `ProjectsPage` for why this sits above the categories. */}
                  <HostCompatibilityNotice compatibility={hostState.hostCompatibility} />
                  <PocketAgentsSection
                    workspaces={planner.workspaces}
                    chats={planner.chats}
                    docWorkspaces={planner.docWorkspaces}
                    refresh={planner.refresh}
                    pinnedOnly={pinnedOnly}
                    // PA-36: a Pocket Agent chat row has no click/double-click
                    // distinction of its own today (unlike `ProjectList`'s chat
                    // rows), so this always opens a normal permanent tab rather than
                    // a preview one — nothing in this section currently produces the
                    // second click that would ever "promote" a preview anyway.
                    onOpenChat={(chatId) => openPermanentTab(hostId, { name: 'planner-chat', chatId })}
                    onCloseChat={(chatId) =>
                      closeTab(tabIdFor({ name: 'planner-chat', chatId }, hostId))
                    }
                    onChatPinChanged={(chatId, pinned) =>
                      syncOpenTabPin([tabIdFor({ name: 'planner-chat', chatId }, hostId)], pinned)
                    }
                    onApiError={onApiError}
                    activeChatId={
                      activeHere && route.name === 'planner-chat' ? route.chatId : null
                    }
                    codeServerBaseUrl={hostState.host?.codeServerBaseUrl}
                    browsers={hostState.browsers}
                    {...(hostCiBuilds ? { ciBuilds: hostCiBuilds } : {})}
                  />
                  {/* Between the other two categories, same order as the phone page
                      (PA-25) — the two layouts must not disagree about where a
                      category lives. */}
                  <ShellSection
                    state={hostState}
                    open={hostState.open}
                    onNewShell={() => setShowShell(hostId)}
                    activeSessionId={activeHere ? activeSessionId : null}
                    search={search}
                    liveOnly={liveOnly}
                    pinnedOnly={pinnedOnly}
                    onShellPinChanged={(shell, pinned) =>
                      handleTreeChatPinChanged(hostId, shell, pinned)
                    }
                  />
                  {/* PA-188: "Notes" sits as the fourth home category in the exact
                      same order as the phone layout (Pocket Agents → Shell → Notes → Projects). */}
                  <NotesSection
                    vaults={fleet.vaultsFor(hostId)}
                    plannerWorkspaces={planner.workspaces}
                    activeVaultId={activeHere && route.name === 'notes-vault' ? route.vaultId : null}
                    activeNotePath={
                      activeHere && route.name === 'notes-vault' ? (route.notePath ?? null) : null
                    }
                    inlineVaultExplorer
                    search={search}
                    liveOnly={liveOnly}
                    pinnedOnly={pinnedOnly}
                    codeServerBaseUrl={hostState.host?.codeServerBaseUrl}
                    hubMode={hubMode}
                    showHubSearchBox={hubMode && visible.length === 1}
                    hubHosts={hosts}
                    onOpenHubNote={(routingHostId, vaultId, notePath) => {
                      emitVaultNoteOpenIntent({
                        hostId: routingHostId,
                        vaultId,
                        path: notePath,
                        mode: 'permanent',
                      });
                      openPermanentTab(routingHostId, { name: 'notes-vault', vaultId, notePath });
                    }}
                    onOpenHubNotesSearch={openHubNotesSearch}
                    onOpenVault={(vaultId, notePath) =>
                      openPermanentTab(
                        hostId,
                        notePath ? { name: 'notes-vault', vaultId, notePath } : { name: 'notes-vault', vaultId },
                      )
                    }
                    onOpenVaultTitle={(vaultId) => openVaultByTitle(hostId, vaultId)}
                    onVaultPinChanged={(vaultId, pinned) =>
                      syncOpenTabPin([tabIdFor({ name: 'notes-vault', vaultId }, hostId)], pinned)
                    }
                    onComposeInVault={(cwd) => nav.openOn(hostId, { name: 'compose', cwd })}
                    onOpenPlannerChat={(chatId) => openPermanentTab(hostId, { name: 'planner-chat', chatId })}
                    onRefresh={() => fleet.refreshHost(hostId)}
                    onApiError={onApiError}
                  />
                  <ProjectList
                    state={hostState}
                    search={search}
                    liveOnly={liveOnly}
                    pinnedOnly={pinnedOnly}
                    onChatPinChanged={(chat, pinned) => handleTreeChatPinChanged(hostId, chat, pinned)}
                    onCompose={(cwd) => nav.openOn(hostId, { name: 'compose', cwd })}
                    onAddProject={() => setShowAdd(hostId)}
                    activeSessionId={activeHere ? activeSessionId : null}
                    activeConversationId={activeHere ? activeConversationId : null}
                    onOpenCronJob={(jobId) => nav.openOn(hostId, { name: 'cron-job', jobId })}
                    onOpenWebhook={(webhookId) => nav.openOn(hostId, { name: 'webhook', webhookId })}
                    onOpenPlannerChat={(chatId) => openPermanentTab(hostId, { name: 'planner-chat', chatId })}
                    {...(hostCiBuilds ? { ciBuilds: hostCiBuilds } : {})}
                    onApiError={onApiError}
                    emptyHint="Nothing here yet. Start a chat to see it listed."
                  />
                </HostGroup>
              </HostProvider>
            );
          })}
        </div>

        {/* Usage is per machine, so the bar belongs to one host: the selected one,
            or the default host in the all-hosts view. It used to sit outside every
            HostProvider and so always showed the default host, whichever was selected. */}
        <HostProvider key={here} endpoint={nav.endpointFor(here)}>
          <UsageBar hostLabel={singleHost ? null : (hosts.find((h) => h.endpoint.id === here)?.label ?? here)} />
        </HostProvider>
        </>
        )}
      </aside>
      )}

      {showFloatingPanel && (
        <FloatingSidebarPanel
          hubView={hubView}
          route={route}
          here={here}
          hosts={hosts}
          visible={visible}
          singleHost={singleHost}
          showRail={showRail}
          fleet={fleet}
          onExpandSidebar={handleExpandSidebar}
          onCompose={(hostId) => nav.openOn(hostId, { name: 'compose' })}
          onNewShell={(hostId) => setShowShell(hostId)}
          onOpenAgents={(hostId) => openPermanentTab(hostId, { name: 'agents' })}
          onOpenSession={(hostId, sessionId) =>
            openPermanentTab(hostId, { name: 'terminal', sessionId })
          }
          onOpenPlannerChat={(hostId, chatId) =>
            openPermanentTab(hostId, { name: 'planner-chat', chatId })
          }
          onOpenVaultTitle={openVaultByTitle}
          onHubOverview={openHub}
          onHubAgentsDashboard={openHubAgents}
          onHubTemplates={() => onNavigate({ name: 'hub-templates' }, { hostId: null })}
          onHubNotesSearch={() => openHubNotesSearch()}
          onHubChatsSearch={() => openHubChatsSearch()}
          onOpenHost={(hostId) => nav.goToHost(hostId)}
          onMinimize={() => setFloatingSidebarMinimized(true)}
          liveDock={
            !showRail && !statusPanelOpen
              ? {
                  totals: agentSummary.totals,
                  ciDock,
                  onRestore: () => setStatusPanelOpen(true),
                }
              : null
          }
        />
      )}

      <main className="workspace">
        {(() => {
          const standaloneDockControls =
            !showRail && showSidebarDock ? (
              <>
                <SidebarDockButton
                  runningCount={sidebarRunningCount}
                  onRestore={() => setFloatingSidebarMinimized(false)}
                />
                {!statusPanelOpen && (
                  <AgentLivePill
                    totals={agentSummary.totals}
                    ciDock={ciDock}
                    variant="sidebar"
                    onClick={() => setStatusPanelOpen(true)}
                  />
                )}
              </>
            ) : null;
          if (tabsAvailable && openTabs.length > 0) {
            return (
              <TabBar
                tabs={tabsForBar}
                activeId={activeTabId}
                leadingSlot={standaloneDockControls}
                onSelect={(id) => {
                  const tab = openTabs.find((t) => t.id === id);
                  // Selecting a tab on another host switches the selected host
                  // with it — that is what makes "a live session on host A keeps
                  // streaming while you browse host B" reachable in both
                  // directions rather than a one-way trip.
                  if (tab) navOn(tab.hostId, tab.route);
                }}
                onClose={closeTab}
                onReorder={reorderTabs}
                onTogglePin={togglePinTab}
                onCloseAll={closeAllTabs}
                onCloseOthers={closeOtherTabs}
              />
            );
          }
          if (standaloneDockControls) {
            return <div className="standalone-dock-bar">{standaloneDockControls}</div>;
          }
          return null;
        })()}

        {tabsAvailable && openTabs.length > 0 && (
          <div className={`tab-panels${activeTabId === null ? ' collapsed' : ''}`}>
            {openTabs.map((tab) => {
              const tabHostRecord = hosts.find((candidate) => candidate.endpoint.id === tab.hostId);
              const tabEndpoint = nav.endpointFor(tab.hostId);
              const needsProjects = tab.route.name === 'terminal' || tab.route.name === 'search-chats';
              const needsWorkspaces = tab.route.name === 'search-chats';
              const needsRemoteHosts = tab.route.name === 'webhooks' || tab.route.name === 'webhook';
              return (
                /* Every panel stays mounted (only the active one is visible),
                   and each is bound to its own host — which is what keeps a live
                   session on host A streaming while the sidebar shows host B:
                   the pane's client and socket come from this provider, not from
                   whichever host is currently selected. */
                <DesktopTabPanel
                  key={tab.id}
                  tab={tab}
                  active={tab.id === activeTabId}
                  endpointId={tabEndpoint.id}
                  endpointBasePath={tabEndpoint.basePath}
                  {...(tabHostRecord?.hubHostId ? { hubHostId: tabHostRecord.hubHostId } : {})}
                  {...(jumpNonceByTabId[tab.id] !== undefined ? { jumpNonce: jumpNonceByTabId[tab.id] } : {})}
                  {...(needsProjects ? { projects: fleet.stateFor(tab.hostId).projects } : {})}
                  {...(needsWorkspaces ? { plannerWorkspaces: fleet.plannerFor(tab.hostId).workspaces } : {})}
                  {...(tab.route.name === 'search-chats'
                    ? {
                        searchHostSegment: hostSegmentFor(hosts, tab.hostId, tab.route),
                        searchChatsFocusSeq,
                      }
                    : {})}
                  {...(tab.route.name === 'trash'
                    ? {
                        trashRefreshSeq,
                        trashHostLabel: singleHost ? null : (tabHostRecord?.label ?? tab.hostId),
                      }
                    : {})}
                  {...(tab.route.name === 'settings' ? { hubVersion: directory.hubVersion } : {})}
                  {...(needsRemoteHosts ? { remoteHosts } : {})}
                  actions={desktopTabActions}
                />
              );
            })}
          </div>
        )}

        {route.name === 'hub-notes-search' && directory.source === 'hub' ? (
          <ErrorBoundary boundary="desktop-pane:hub-notes-search" resetKey={route.query ?? ''} variant="inline">
          <Suspense fallback={<PageFallback />}>
            <HubNotesSearchPage
              hosts={hosts}
              {...(route.query !== undefined ? { initialQuery: route.query } : {})}
              onOpenNote={(routingHostId, vaultId, notePath) => {
                emitVaultNoteOpenIntent({
                  hostId: routingHostId,
                  vaultId,
                  path: notePath,
                  mode: 'permanent',
                });
                openPermanentTab(routingHostId, { name: 'notes-vault', vaultId, notePath });
              }}
              onQuerySubmitted={(nextQuery) => openHubNotesSearch(nextQuery)}
              onApiError={onApiError}
            />
          </Suspense>
          </ErrorBoundary>
        ) : route.name === 'hub-chats-search' && directory.source === 'hub' ? (
          <ErrorBoundary boundary="desktop-pane:hub-chats-search" resetKey={route.query ?? ''} variant="inline">
          <Suspense fallback={<PageFallback />}>
            <HubTranscriptSearchPage
              hosts={hosts}
              {...(route.query !== undefined ? { initialQuery: route.query } : {})}
              onOpenHit={(routingHostId, targetRoute) => openSearchHit(routingHostId, targetRoute)}
              onQuerySubmitted={(nextQuery) => openHubChatsSearch(nextQuery)}
              focusSignal={searchChatsFocusSeq}
              onApiError={onApiError}
            />
          </Suspense>
          </ErrorBoundary>
        ) : route.name === 'hub-agents' && directory.source === 'hub' ? (
          <ErrorBoundary boundary="desktop-pane:hub-agents" variant="inline">
          <Suspense fallback={<PageFallback />}>
            <HubAgentsDashboardPage
              onOpenHostAgents={(hostId) => onNavigate({ name: 'agents' }, { hostId })}
              onOpenBuildChat={openBuildChat}
              onSendBuildFailure={sendBuildFailure}
              onApiError={onApiError}
            />
          </Suspense>
          </ErrorBoundary>
        ) : hubView && !isHubTemplateRoute(route) ? (
          /* PA-110. Host-less, like the template pane below: nothing here is
             any one machine's, and with no host there is no provider to give. */
          <ErrorBoundary boundary="desktop-pane:hub" variant="inline">
          <Suspense fallback={<PageFallback />}>
            <HubPage
              directory={directory}
              onOpenHost={(hostId) => nav.goToHost(hostId)}
              onOpenTemplates={() => onNavigate({ name: 'hub-templates' }, { hostId: null })}
              onOpenTemplate={(templateId) => onNavigate({ name: 'hub-template', templateId }, { hostId: null })}
              onOpenNotesSearch={() => openHubNotesSearch()}
              onOpenChatsSearch={() => openHubChatsSearch()}
              onOpenFleetChat={(hostId, chatId) => nav.openOn(hostId, { name: 'planner-chat', chatId })}
              onApiError={onApiError}
            />
          </Suspense>
          </ErrorBoundary>
        ) : route.name === 'compose' ? (
          <HostProvider endpoint={nav.endpointFor(here)}>
            <ErrorBoundary
              boundary="desktop-pane:compose"
              resetKey={`${here}:${route.cwd ?? ''}`}
              variant="inline"
              onBack={() => onNavigate({ name: 'list' })}
              backLabel="Close"
            >
            <Suspense fallback={<div className="spinner">Loading…</div>}>
            <ComposerPage
              // Keyed on cwd *and host* so picking a different project's "new
              // chat" — or the same directory on another machine — remounts
              // instead of reusing the old instance's `cwd` state (composer
              // and list are on screen together here, unlike the mobile flow).
              key={`${here}:${route.cwd ?? ''}`}
              {...(route.cwd !== undefined ? { initialCwd: route.cwd } : {})}
              onBack={() => onNavigate({ name: 'list' })}
              onCreated={(sessionId) => {
                void fleet.refreshHost(here);
                nav.openOn(here, { name: 'terminal', sessionId });
              }}
              onApiError={onApiError}
            />
            </Suspense>
            </ErrorBoundary>
          </HostProvider>
        ) : isHubTemplateRoute(route) && directory.source === 'hub' ? (
          /* PA-70. A full pane like `compose` and the fleet view rather than a
             tab, and deliberately *not* inside a `HostProvider`: a template
             belongs to the Hub, and putting it in the per-host admin tab —
             whose id is host-qualified since PA-67 — would file it under a
             machine it is not about. */
          <Suspense fallback={<PageFallback />}>
            {route.name === 'hub-templates' ? (
              <HubTemplatesPage
                onOpenTemplate={(templateId) =>
                  onNavigate({ name: 'hub-template', templateId }, { hostId: null })
                }
                onApiError={onApiError}
              />
            ) : (
              <HubTemplateEditorPage
                key={route.templateId}
                templateId={route.templateId}
                onCreated={(templateId) =>
                  onNavigate({ name: 'hub-template', templateId }, { hostId: null })
                }
                onBack={() => onNavigate({ name: 'hub-templates' }, { hostId: null })}
                onDone={() => onNavigate({ name: 'hub-templates' }, { hostId: null })}
                onApiError={onApiError}
              />
            )}
          </Suspense>
        ) : activeTabId === null ? (
          <WelcomePane onCompose={() => nav.openOn(here, { name: 'compose' })} />
        ) : null}
      </main>

      {showHostSheet && (
        <HostSheet
          hosts={hosts}
          hubVersion={directory.hubVersion}
          hub={hubMode ? { active: route.name === 'hub', onSelect: openHub } : null}
          hubAgents={hubMode ? { active: route.name === 'hub-agents', onSelect: openHubAgents } : null}
          fleet={fleetProp}
          selectedHostId={selectedHostId}
          onSelectAll={() => nav.goToHost(null)}
          onSelect={(hostId) => nav.goToHost(hostId)}
          onAdd={() => setShowAddHost(true)}
          onRemove={(hostId) => {
            // `hostId` here is a *management* id (see `HostSheet`'s prop doc
            // comment), which for a Hub's default host differs from the
            // routing id `selectedHostId` is compared against — resolve the
            // record first rather than comparing the two ids directly.
            const record = findHostByManageId(hosts, hostId);
            void directory.remove(hostId);
            if (record && selectedHostId === record.endpoint.id) nav.goToHost(null);
          }}
          onBind={(hostId) => setBindHostId(hostId)}
          onEdit={(hostId) => setEditHostId(hostId)}
          onClose={() => setShowHostSheet(false)}
          canManage={directory.canManage}
        />
      )}

      {showAddHost && (
        <AddHostDialog directory={directory} onClose={() => setShowAddHost(false)} />
      )}

      {showApproveDevice && (
        <ApproveDeviceDialog
          onApiError={onApiError}
          scope={directory.source === 'hub' ? 'hub' : 'server'}
          onClose={() => setShowApproveDevice(false)}
        />
      )}

      {bindHostId !== null && (
        <BindHostDialog
          directory={directory}
          hostId={bindHostId}
          hostLabel={findHostByManageId(hosts, bindHostId)?.label ?? bindHostId}
          alreadyBound={findHostByManageId(hosts, bindHostId)?.hubBound === true}
          onClose={() => setBindHostId(null)}
        />
      )}

      {editHostId !== null &&
        (() => {
          const record = findHostByManageId(hosts, editHostId);
          return record ? (
            <EditHostDialog directory={directory} host={record} onClose={() => setEditHostId(null)} />
          ) : null;
        })()}

      {showAdd !== null && (
        <HostProvider endpoint={nav.endpointFor(showAdd)}>
          <AddProject
            onClose={() => setShowAdd(null)}
            onAdded={() => void fleet.refreshHost(showAdd)}
            onApiError={onApiError}
          />
        </HostProvider>
      )}

      {showHidden !== null && (
        <HostProvider endpoint={nav.endpointFor(showHidden)}>
          <HiddenProjects
            onClose={() => setShowHidden(null)}
            onChanged={() => void fleet.refreshHost(showHidden)}
            onApiError={onApiError}
          />
        </HostProvider>
      )}

      {showRunning !== null && (
        <HostProvider endpoint={nav.endpointFor(showRunning)}>
          <RunningSessions
            onClose={() => setShowRunning(null)}
            onOpen={(sessionId) => nav.openOn(showRunning, { name: 'terminal', sessionId })}
            onApiError={onApiError}
          />
        </HostProvider>
      )}

      {showAdvanced !== null && (
        <HostProvider endpoint={nav.endpointFor(showAdvanced)}>
          <NewSessionDialog
            onCancel={() => setShowAdvanced(null)}
            onApiError={onApiError}
            onCreated={(id) => {
              const hostId = showAdvanced;
              setShowAdvanced(null);
              void fleet.refreshHost(hostId);
              nav.openOn(hostId, { name: 'terminal', sessionId: id });
            }}
          />
        </HostProvider>
      )}

      {showShell !== null && (
        <HostProvider endpoint={nav.endpointFor(showShell)}>
          <ShellDialog
            onClose={() => setShowShell(null)}
            onApiError={onApiError}
            onCreated={(id) => {
              const hostId = showShell;
              setShowShell(null);
              void fleet.refreshHost(hostId);
              nav.openOn(hostId, { name: 'terminal', sessionId: id });
            }}
          />
        </HostProvider>
      )}

      {statusPanelOpen && (
        <AgentStatusMiniPanel
          mode={hubMode ? 'hub' : 'standalone'}
          hubData={agentSummary.hubData}
          standaloneData={agentSummary.standaloneData}
          totals={agentSummary.totals}
          loading={agentSummary.loading}
          error={agentSummary.error}
          hostLabel={standaloneHostLabel}
          ciBuilds={hubMode ? hubCiBuilds.items : ciBuilds.items}
          {...(hubMode ? { ciBuildsHosts: hubCiBuilds.hosts } : {})}
          onOpenBuildChat={openBuildChat}
          onSendBuildFailure={sendBuildFailure}
          onMarkBuildsSeen={(ids: string[]) =>
            void (hubMode ? hubCiBuilds.markSeen(ids) : ciBuilds.markSeen(ids))
          }
          onExpand={() => {
            if (hubMode) openHubAgents();
            else openPermanentTab(here, { name: 'agents' });
          }}
          onMinimize={() => setStatusPanelOpen(false)}
          onOpenHostAgents={(hostId) => onNavigate({ name: 'agents' }, { hostId })}
          onOpenStandaloneAgents={() => openPermanentTab(here, { name: 'agents' })}
          onOpenFirstNeed={() => void openFirstPendingApproval()}
        />
      )}
    </div>
  );
}

/** What fills the pane before a chat is chosen. */
function WelcomePane({ onCompose }: { onCompose: () => void }): JSX.Element {
  return (
    <div className="welcome">
      <Icon name="terminal" size={38} />
      <h2>Pick up where you left off</h2>
      <p>
        Choose a chat on the left to read it, or start a new one. Sessions keep running when
        you close this tab.
      </p>
      <button type="button" className="primary" onClick={onCompose}>
        New chat
      </button>
    </div>
  );
}

/**
 * The sidebar while the Hub is selected (PA-110).
 *
 * Replaces "New chat", "Shell", "Agents", search and the host groups — every
 * one of which acts on a host, and none of which has a host to act on here.
 * What it offers instead is the Hub's own two pages and the host list as a
 * way *out* of the Hub view: choosing a host goes to that host, exactly as its
 * rail tile does.
 */
export function HubSidebar({
  route,
  hosts,
  fleet,
  onOverview,
  onAgentsDashboard,
  onTemplates,
  onNotesSearch,
  onChatsSearch,
  onOpenHost,
  onAddHost,
  canManage,
}: {
  route: Route;
  hosts: readonly HostRecord[];
  /** PA-134: the Fleet agent's entry, when the fleet is enabled. */
  fleet: { problem: string | null; onOpen: () => void; onProblem: () => void } | null;
  onOverview: () => void;
  onAgentsDashboard: () => void;
  onTemplates: () => void;
  onNotesSearch: () => void;
  onChatsSearch: () => void;
  onOpenHost: (hostId: string) => void;
  onAddHost: () => void;
  canManage: boolean;
}): JSX.Element {
  const [hostMenu, setHostMenu] = useState<{
    host: HostRecord;
    pos: ContextMenuPosition;
  } | null>(null);
  const agentsDashboard = route.name === 'hub-agents';
  const templates = route.name === 'hub-templates' || route.name === 'hub-template';
  const notesSearch = route.name === 'hub-notes-search';
  const chatsSearch = route.name === 'hub-chats-search';
  // Anything else is the overview — including a host route on a Hub with no
  // hosts, which renders the Hub page whatever the URL said.
  const overview = !agentsDashboard && !templates && !notesSearch && !chatsSearch;
  return (
    <div className="sidebar-scroll hub-sidebar">
      <nav className="hub-nav" aria-label="Hub">
        <button type="button" className={`hub-nav-item${overview ? ' active' : ''}`} onClick={onOverview}>
          <Icon name="hub" size={17} />
          Overview
        </button>
        <button
          type="button"
          className={`hub-nav-item${agentsDashboard ? ' active' : ''}`}
          onClick={onAgentsDashboard}
        >
          <Icon name="dashboard" size={17} />
          Agents dashboard
        </button>
        <button type="button" className={`hub-nav-item${templates ? ' active' : ''}`} onClick={onTemplates}>
          <Icon name="template" size={17} />
          Config templates
        </button>
        <button type="button" className={`hub-nav-item${notesSearch ? ' active' : ''}`} onClick={onNotesSearch}>
          <Icon name="search" size={17} />
          Search notes
        </button>
        <button
          type="button"
          className={`hub-nav-item${chatsSearch ? ' active' : ''}`}
          data-testid="hub-nav-search-chats"
          onClick={onChatsSearch}
        >
          <Icon name="search" size={17} />
          Search chats
        </button>
        {fleet && (
          <button
            type="button"
            className={`hub-nav-item${fleet.problem ? ' warn' : ''}`}
            onClick={fleet.problem ? fleet.onProblem : fleet.onOpen}
            title={fleet.problem ?? 'Open the Fleet agent’s chat on its coordinator'}
          >
            <Icon name="agents" size={17} />
            Fleet
            {fleet.problem && <span className="hub-nav-note">{fleet.problem}</span>}
          </button>
        )}
      </nav>
      <div className="hub-sidebar-hosts">
        <div className="hub-sidebar-label">Hosts</div>
        {hosts.length === 0 && <p className="hub-muted">None yet.</p>}
        {hosts.map((host) => (
          <button
            key={host.endpoint.id}
            type="button"
            className="hub-sidebar-host"
            onClick={() => onOpenHost(host.endpoint.id)}
            onContextMenu={(e) => {
              const pos = positionFromContextMenuEvent(e, 56, 176);
              setHostMenu({ host, pos });
            }}
            title={host.message ?? `Open ${host.label}`}
          >
            <span className={hostDotClass(host.status)} aria-hidden="true" />
            <span className="hub-sidebar-host-name">{host.label}</span>
            <span className="hub-sidebar-host-status">{hostStatusSummary(host)}</span>
          </button>
        ))}
        {hostMenu && (
          <PortalContextMenu
            pos={hostMenu.pos}
            onClose={() => setHostMenu(null)}
            ariaLabel={`Actions for ${hostMenu.host.label}`}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const id = hostMenu.host.endpoint.id;
                setHostMenu(null);
                onOpenHost(id);
              }}
            >
              Open {hostMenu.host.label}
            </button>
          </PortalContextMenu>
        )}
        {canManage && (
          <button type="button" className="hub-sidebar-host add" onClick={onAddHost}>
            <Icon name="plus" size={15} />
            <span className="hub-sidebar-host-name">Add host</span>
          </button>
        )}
      </div>
    </div>
  );
}
