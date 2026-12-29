import { loadLiveOnly, loadPinnedOnly, saveLiveOnly, savePinnedOnly } from '../hosts/tree-pref.js';
import type { CiDockSummary } from '../agent/ci-dock.js';
import type { AgentStatusCounts } from '@pocketagent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AgentLivePill } from '../components/AgentLiveDock.js';
import { NewSessionDialog } from '../components/NewSessionDialog.js';
import { HiddenProjects } from '../components/HiddenProjects.js';
import { AddProject } from '../components/AddProject.js';
import { PushToggle } from '../components/PushToggle.js';
import { RunningSessions } from '../components/RunningSessions.js';
import { ShellDialog } from '../components/ShellDialog.js';
import { Icon } from '../components/Icon.js';
import {
  HostChip,
  HostCompatibilityNotice,
  HubAllHostsChatsLink,
  ProjectList,
  SearchField,
  SearchTranscriptsAction,
  HomeFilterToggles,
} from '../components/ProjectList.js';
import { UsageBar } from '../components/UsageBar.js';
import { PocketAgentsSection } from '../components/PocketAgentsSection.js';
import { ShellSection } from '../components/ShellSection.js';
import { NotesSection } from '../components/NotesSection.js';
import { HubNotesSearch } from '../components/HubNotesSearch.js';
import { HostGroup } from '../components/HostGroup.js';
import { HostSheet } from '../components/HostSheet.js';
import { AddHostDialog } from '../components/AddHostDialog.js';
import { ApproveDeviceDialog } from '../components/ApproveDeviceDialog.js';
import { BindHostDialog } from '../components/BindHostDialog.js';
import { EditHostDialog } from '../components/EditHostDialog.js';
import { findHostByManageId } from '../hosts/host-status.js';
import { HostProvider } from '../hosts/HostContext.js';
import { useHostFleet } from '../hosts/useHostFleet.js';
import { useCiBuilds } from '../hosts/useCiBuilds.js';
import { ciBuildsForHubHost, useHubCiBuilds } from '../hosts/useHubCiBuilds.js';
import { useFleetEntry, useOpenFleetChat } from '../hosts/fleet.js';
import { currentHostId, visibleHosts } from '../hosts/selected-host.js';
import { loadCollapsedHosts, toggleCollapsedHost } from '../hosts/collapsed-pref.js';
import type { HostDirectory } from '../hosts/directory.js';
import type { HostNav } from '../hosts/HostNav.js';
import { overflowMenuItems, type MenuItem, type MenuItemId } from '../hosts/hub-view.js';
import { useLayoutMode } from '../hooks/useMediaQuery.js';
import { toggledLayoutMode } from '../agent/layout-mode-pref.js';

interface Props {
  nav: HostNav;
  directory: HostDirectory;
  onOpen: (hostId: string, sessionId: string) => void;
  /** A finished chat, opened to read before deciding to continue it. */
  onOpenChat: (hostId: string, conversationId: string) => void;
  onCompose: (hostId: string, cwd?: string) => void;
  onOpenAgents: () => void;
  onOpenSettings: () => void;
  onOpenCron: () => void;
  /** Opens one job's editor, from its row in the project tree. */
  onOpenCronJob: (hostId: string, jobId: string) => void;
  onOpenWebhooks: () => void;
  /** PA-178: the list of shared browsers. Optional so a caller without one simply has no menu item. */
  onOpenBrowsers?: () => void;
  /** Opens one webhook's editor, from its row in the project tree. */
  onOpenWebhook: (hostId: string, webhookId: string) => void;
  /** PA-6: opens the Pocket Agent settings page (agents, skills, tools). */
  onOpenPlanner: () => void;
  /** PA-132: opens the Providers and Models settings page (LLM endpoint, models, TTS/STT, Gemini Live). */
  onOpenProviders: () => void;
  /** PA-6: opens one Pocket Agent chat, from the home screen's own "Pocket Agents" section. */
  onOpenPlannerChat: (hostId: string, chatId: string) => void;
  /** PA-188 / PA-195: opens a Notes vault (and optionally a specific note) from the Notes home section. */
  onOpenVault: (hostId: string, vaultId: string, notePath?: string) => void;
  /** PA-255: opens a Notes vault in distraction-free breakout view in-place on phone (no new window). */
  onOpenBreakout?: (hostId: string, vaultId: string, notePath?: string) => void;
  /** PA-196: opens a specific note on a host (from Hub cross-machine Notes search). */
  onOpenNote?: (hostId: string, vaultId: string, notePath: string) => void;
  /** PA-196: opens the full Hub Notes search page (`#/hub/notes`). */
  onOpenHubNotesSearch?: (query?: string) => void;
  /** PA-324: opens the full Hub chat transcript search page (`#/hub/chats[/<query>]`). */
  onOpenHubChatsSearch?: (query?: string) => void;
  /** PA-323: opens standalone Chat Transcript Search (`#/search/chats[/<query>]`). */
  onOpenSearchChats?: (query?: string) => void;
  /** Opens the per-host chat recycle bin (`#/trash`). */
  onOpenTrash?: () => void;
  onApiError: (error: unknown) => void;
  onLogout: () => void;
  /** PA-110: the Hub's own view, offered from the host sheet when a Hub serves this page. */
  onOpenHub?: () => void;
  /** PA-251: the Hub's live Agents dashboard (`#/hub/agents`), offered under Hub in `HostSheet`. */
  onOpenHubAgents?: () => void;
  /** PA-252: phone header LIVE pill opening the live-agents bottom sheet. */
  liveStatus?: { totals: AgentStatusCounts | null; ciDock?: CiDockSummary | null; onOpen: () => void } | null;
}

/**
 * Home screen on a phone: a folder per workspace directory, the chats inside
 * it, and one button to start another.
 *
 * The grouping is the point. A flat list of sessions answers "what is running",
 * which is a server's question; the thing you actually want on a phone is
 * "what was I doing on this project", and a chat that has finished is still an
 * answer to that. So live sessions and finished conversations sit in one list,
 * distinguished by a dot rather than by being filed somewhere else.
 *
 * Since PA-67 there is one more grouping level above the three categories: the
 * **host**. It is a heading, never a badge per row, so the "no metadata per
 * row" convention survives — and with one registered host the heading is not
 * rendered at all, which is what keeps a standalone install's home screen
 * exactly as it was. The switcher is the header chip, which opens `HostSheet`;
 * a permanent rail is the desktop's answer and would cost scarce width here.
 */
export function ProjectsPage({
  nav,
  directory,
  onOpen,
  onOpenChat,
  onCompose,
  onOpenAgents,
  onOpenSettings,
  onOpenCron,
  onOpenCronJob,
  onOpenWebhooks,
  onOpenBrowsers,
  onOpenWebhook,
  onOpenPlanner,
  onOpenProviders,
  onOpenPlannerChat,
  onOpenVault,
  onOpenBreakout,
  onOpenNote,
  onOpenHubNotesSearch,
  onOpenHubChatsSearch,
  onOpenSearchChats,
  onOpenTrash,
  onApiError,
  onLogout,
  onOpenHub,
  onOpenHubAgents,
  liveStatus = null,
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
  const [layoutMode, setLayoutMode] = useLayoutMode();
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

  const hosts = directory.hosts;
  const selected = nav.selection.mode === 'one' ? nav.selection.hostId : null;
  const here = currentHostId(nav.selection, hosts);
  const visible = useMemo(() => visibleHosts(nav.selection, hosts), [nav.selection, hosts]);
  const singleHost = hosts.length <= 1;

  // PA-134: the Fleet *agent* (one Pocket Agent dispatching across hosts) —
  // not to be confused with `useHostFleet` below, which is the set of hosts.
  const fleetAgent = useFleetEntry(directory);
  const openFleetAgent = useOpenFleetChat(
    fleetAgent,
    useCallback((hostId: string, chatId: string) => nav.openOn(hostId, { name: 'planner-chat', chatId }), [nav]),
    onApiError,
  );

  const fleet = useHostFleet({
    hosts,
    poll: {
      selectedHostId: selected,
      collapsedHostIds: collapsed,
      // The phone layout has no tab strip, so nothing forces a host onto the
      // foreground tier beyond the one being looked at.
      tabHostIds: [],
      singleHost,
    },
    onOpen,
    onOpenChat,
    onApiError,
  });

  // Counts shells too: they left `projects` when they became their own
  // category (PA-25), and a badge that stopped counting live terminals would
  // read as "nothing running" with three of them open. Summed across every
  // host on screen, since that is what the screen is showing.
  const runningCount = visible.reduce((total, host) => {
    const state = fleet.stateFor(host.endpoint.id);
    return (
      total +
      (state.projects?.reduce((n, p) => n + p.chats.filter((c) => c.live).length, 0) ?? 0) +
      (state.shells?.filter((s) => s.live).length ?? 0)
    );
  }, 0);

  const hubMode = directory.source === 'hub';
  const hereEndpoint = nav.endpointFor(here);
  const hereCiBuilds = useCiBuilds({
    endpoint: hereEndpoint,
    enabled: !hubMode && hosts.length > 0,
    onApiError,
  });
  const hubCiBuilds = useHubCiBuilds({
    enabled: hubMode && hosts.length > 0,
    onApiError,
  });

  const hereState = fleet.stateFor(here);

  return (
    <div className="app projects-page">
      <header className="home-bar">
        <div className="home-title">
          <strong>Remote</strong>
          {/* The chip is the switcher on a phone (PA-67). With one host it
              still opens the sheet, which is the only way to add a second. */}
          <HostChip
            host={hereState.host}
            record={hosts.find((candidate) => candidate.endpoint.id === here) ?? null}
            compatibility={hereState.hostCompatibility}
            allHosts={nav.selection.mode === 'all' && !singleHost}
            onClick={() => setShowHostSheet(true)}
          />
        </div>
        <span className="spacer" />
        {liveStatus && (
          <AgentLivePill
            totals={liveStatus.totals}
            {...(liveStatus.ciDock ? { ciDock: liveStatus.ciDock } : {})}
            variant="phone"
            onClick={liveStatus.onOpen}
          />
        )}
        <button
          type="button"
          className="round-btn"
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="More"
          aria-expanded={menuOpen}
        >
          <Icon name="ellipsis" size={20} />
        </button>
        {menuOpen && (
          <OverflowMenu
            onClose={() => setMenuOpen(false)}
            items={overflowMenuItems({
              view: 'host',
              source: directory.source,
              layout: 'phone',
              layoutMode,
              runningCount,
            })}
            handlers={menuHandlers((action) => {
              setMenuOpen(false);
              action();
            }, {
              refresh: () => {
                void fleet.refreshAll();
                directory.refresh();
              },
              'approve-device': () => setShowApproveDevice(true),
              ...(onOpenSearchChats ? { 'search-chats': () => onOpenSearchChats() } : {}),
              shell: () => setShowShell(here),
              hidden: () => setShowHidden(here),
              running: () => setShowRunning(here),
              hosts: () => setShowHostSheet(true),
              agents: onOpenAgents,
              cron: onOpenCron,
              webhooks: onOpenWebhooks,
              ...(onOpenBrowsers ? { browsers: onOpenBrowsers } : {}),
              planner: onOpenPlanner,
              providers: onOpenProviders,
              advanced: () => setShowAdvanced(here),
              settings: onOpenSettings,
              layout: () => setLayoutMode(toggledLayoutMode(layoutMode, 'phone')),
              signout: onLogout,
            })}
          />
        )}
      </header>

      <div className="home-scroll">
        <HomeFilterToggles
          liveOnly={liveOnly}
          onLiveOnlyChange={setLiveOnly}
          pinnedOnly={pinnedOnly}
          onPinnedOnlyChange={setPinnedOnly}
          {...(onOpenTrash ? { onOpenTrash } : {})}
          {...(!singleHost
            ? {
                trashTitle: `Recycle bin (${hosts.find((h) => h.endpoint.id === here)?.label ?? here})`,
              }
            : {})}
        />
        {directory.source === 'hub' && visible.length > 1 && onOpenHubChatsSearch && !liveOnly && !pinnedOnly && (
          <div className="hub-home-chats-entry">
            <HubAllHostsChatsLink query={search} onOpen={onOpenHubChatsSearch} />
          </div>
        )}
        {directory.source === 'hub' && visible.length > 1 && onOpenNote && !liveOnly && !pinnedOnly && (
          <div className="hub-notes-home-card">
            <HubNotesSearch
              compact
              hosts={hosts}
              onOpenNote={onOpenNote}
              {...(onOpenHubNotesSearch ? { onExpand: (q) => onOpenHubNotesSearch(q) } : {})}
              onApiError={onApiError}
            />
          </div>
        )}
        {visible.map((host) => {
          const hostId = host.endpoint.id;
          const state = fleet.stateFor(hostId);
          const planner = fleet.plannerFor(hostId);
          const hostCiBuilds = hubMode
            ? ciBuildsForHubHost(hubCiBuilds.items, host.hubHostId ?? hostId)
            : hostId === here
              ? hereCiBuilds.items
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
                    onClick={() => onCompose(hostId)}
                    aria-label={`New chat on ${host.label}`}
                    title={`New chat on ${host.label}`}
                  >
                    <Icon name="compose" size={18} />
                  </button>
                }
              >
                {/* Per host, so one failing machine says so in its own group
                    rather than above everybody's rows. */}
                {state.error && (
                  <div className="error-box" role="alert">
                    {state.error}
                  </div>
                )}
                <HostCompatibilityNotice compatibility={state.hostCompatibility} />
                <PocketAgentsSection
                  workspaces={planner.workspaces}
                  chats={planner.chats}
                  docWorkspaces={planner.docWorkspaces}
                  refresh={planner.refresh}
                  pinnedOnly={pinnedOnly}
                  onOpenChat={(chatId) => onOpenPlannerChat(hostId, chatId)}
                  onApiError={onApiError}
                  codeServerBaseUrl={state.host?.codeServerBaseUrl}
                  browsers={state.browsers}
                  {...(hostCiBuilds ? { ciBuilds: hostCiBuilds } : {})}
                />
                {/* "Shell" sits between the other two categories (PA-25): a terminal is
                    more likely to be what you came back for than a project folder, but
                    Pocket Agents keeps the top spot it already had. */}
                <ShellSection
                  state={state}
                  open={state.open}
                  onNewShell={() => setShowShell(hostId)}
                  search={search}
                  liveOnly={liveOnly}
                  pinnedOnly={pinnedOnly}
                />
                {/* PA-188: "Notes" sits as the fourth home category in the exact
                    same position on phone and desktop (Pocket Agents → Shell → Notes → Projects). */}
                <NotesSection
                  vaults={fleet.vaultsFor(hostId)}
                  plannerWorkspaces={planner.workspaces}
                  search={search}
                  liveOnly={liveOnly}
                  pinnedOnly={pinnedOnly}
                  codeServerBaseUrl={state.host?.codeServerBaseUrl}
                  hubMode={directory.source === 'hub'}
                  showHubSearchBox={directory.source === 'hub' && visible.length === 1}
                  hubHosts={hosts}
                  {...(onOpenNote ? { onOpenHubNote: onOpenNote } : {})}
                  {...(onOpenHubNotesSearch ? { onOpenHubNotesSearch } : {})}
                  onOpenVault={(vaultId, notePath) => onOpenVault(hostId, vaultId, notePath)}
                  {...(onOpenBreakout
                    ? {
                        onOpenBreakout: (vaultId: string, notePath?: string) =>
                          onOpenBreakout(hostId, vaultId, notePath),
                      }
                    : {})}
                  onComposeInVault={(cwd) => onCompose(hostId, cwd)}
                  onOpenPlannerChat={(chatId) => onOpenPlannerChat(hostId, chatId)}
                  onRefresh={() => fleet.refreshHost(hostId)}
                  onApiError={onApiError}
                />
                <ProjectList
                  state={state}
                  search={search}
                  liveOnly={liveOnly}
                  pinnedOnly={pinnedOnly}
                  onCompose={(cwd) => onCompose(hostId, cwd)}
                  onAddProject={() => setShowAdd(hostId)}
                  onOpenCronJob={(jobId) => onOpenCronJob(hostId, jobId)}
                  onOpenWebhook={(webhookId) => onOpenWebhook(hostId, webhookId)}
                  onOpenPlannerChat={(chatId) => onOpenPlannerChat(hostId, chatId)}
                  {...(hostCiBuilds ? { ciBuilds: hostCiBuilds } : {})}
                  onApiError={onApiError}
                  emptyHint="Nothing here yet. Tap the compose button to start a chat."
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

      {onOpenSearchChats && (
        <SearchTranscriptsAction
          query={search}
          onSelect={(q) => onOpenSearchChats(q)}
          {...(directory.source === 'hub' && hosts.length > 1 && onOpenHubChatsSearch
            ? { onSearchAllHosts: (q) => onOpenHubChatsSearch(q) }
            : {})}
          className="home-dock-search-action"
        />
      )}

      <div className="home-dock">
        <SearchField
          value={search}
          onChange={setSearch}
          {...(onOpenSearchChats ? { onSearchTranscripts: (q) => onOpenSearchChats(q), hideActionRow: true } : {})}
        />
        <PushToggle compact />
        <button
          type="button"
          className="round-btn plain"
          onClick={() => setShowShell(here)}
          aria-label="Shell"
          title="Shell tmux sessions"
          style={{ width: 38, height: 38, flexShrink: 0 }}
        >
          <Icon name="agent-shell" size={20} />
        </button>
        <button
          type="button"
          className="compose-fab"
          onClick={() => onCompose(here)}
          aria-label="New chat"
        >
          <Icon name="compose" size={23} />
        </button>
      </div>

      {showHostSheet && (
        <HostSheet
          hosts={hosts}
          hubVersion={directory.hubVersion}
          selectedHostId={selected}
          hub={directory.source === 'hub' && onOpenHub ? { active: false, onSelect: onOpenHub } : null}
          hubAgents={
            directory.source === 'hub' && onOpenHubAgents
              ? { active: false, onSelect: onOpenHubAgents }
              : null
          }
          fleet={
            fleetAgent
              ? { problem: fleetAgent.problem, onOpen: openFleetAgent, onProblem: onOpenHub ?? (() => undefined) }
              : null
          }
          onSelectAll={() => nav.goToHost(null)}
          onSelect={(hostId) => nav.goToHost(hostId)}
          onAdd={() => setShowAddHost(true)}
          onRemove={(hostId) => {
            // `hostId` here is a *management* id (see `HostSheet`'s prop doc
            // comment), which for a Hub's default host differs from the
            // routing id `selected` is compared against — resolve the record
            // first rather than comparing the two ids directly.
            const record = findHostByManageId(hosts, hostId);
            void directory.remove(hostId);
            // A removed host cannot stay selected, or the very next render is
            // the "no such host" screen for a host the user just deleted.
            if (record && selected === record.endpoint.id) nav.goToHost(null);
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

      {/* Every dialog below acts on exactly one host, so each is mounted inside
          that host's provider and its open-state *is* the host id. Reached
          either from a host group's own row (unambiguous) or from the chrome,
          which targets the current host. */}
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
            onOpen={(sessionId) => onOpen(showRunning, sessionId)}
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
              onOpen(hostId, id);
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
              onOpen(hostId, id);
            }}
          />
        </HostProvider>
      )}

      {showApproveDevice && (
        <ApproveDeviceDialog
          onApiError={onApiError}
          scope={directory.source === 'hub' ? 'hub' : 'server'}
          onClose={() => setShowApproveDevice(false)}
        />
      )}
    </div>
  );
}

/**
 * The header's overflow menu, in both layouts.
 *
 * Which items appear is `overflowMenuItems`' decision, not this component's
 * (PA-110): the Hub view and a host view offer disjoint sets, and the rule
 * lives in one tested function so the phone and desktop cannot drift apart
 * on it. This only renders the list and wires each id to its handler — an id
 * with no handler is skipped rather than rendered dead, so a caller that
 * cannot offer something (the phone has no tab strip to open Settings in, say)
 * simply omits it.
 */
export function OverflowMenu({
  items,
  handlers,
  onClose,
}: {
  items: readonly MenuItem[];
  handlers: Partial<Record<MenuItemId, () => void>>;
  onClose: () => void;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <>
      {/* A full-page click-away target. It must not be `.menu`'s DOM parent:
          `.menu-backdrop` is `position: fixed`, which would become the
          containing block for an absolutely-positioned child and place it
          against the *viewport's* edge instead of the trigger button's own
          header — exactly right on the phone's full-width bar, wildly wrong
          in the desktop sidebar, which sits far from that edge. Siblings let
          `.menu` anchor to `.home-bar`/`.sidebar-head` (both already
          `position: relative`) instead. */}
      <div className="menu-backdrop" onClick={onClose} role="presentation" />
      <div className="menu" ref={ref} role="menu">
        {items.map((item) => {
          const handler = handlers[item.id];
          if (!handler) return null;
          return (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={item.danger ? 'danger' : undefined}
              onClick={handler}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </>
  );
}

/**
 * Wraps every handler so choosing an item closes the menu first — the one
 * thing all of them share, written once rather than in fifteen closures.
 */
export function menuHandlers(
  wrap: (action: () => void) => void,
  actions: Partial<Record<MenuItemId, () => void>>,
): Partial<Record<MenuItemId, () => void>> {
  const out: Partial<Record<MenuItemId, () => void>> = {};
  for (const [id, action] of Object.entries(actions) as [MenuItemId, (() => void) | undefined][]) {
    if (action) out[id] = () => wrap(action);
  }
  return out;
}
