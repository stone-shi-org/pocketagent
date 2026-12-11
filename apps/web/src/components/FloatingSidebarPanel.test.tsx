import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo, PlannerChat, ProjectInfo, ShellSessionSummary } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import type { HostRecord } from '../hosts/host-status.js';
import type { ProjectsState } from './ProjectList.js';
import { countFloatingSidebarRunning, FloatingSidebarPanel } from './FloatingSidebarPanel.js';
import { HostRail } from './HostRail.js';
import { SidebarDockButton, SidebarDockTile } from './SidebarDock.js';
import { TabBar } from './TabBar.js';
import { AgentLivePill } from './AgentLiveDock.js';

function makeHost(id = 'local', label = 'Local'): HostRecord {
  return {
    endpoint: hostEndpoint(id, ''),
    label,
    status: 'online',
    compatibility: null,
    drift: null,
    runningSessions: null,
    message: null,
    info: null,
    source: 'default',
  } as unknown as HostRecord;
}

function makeVault(overrides?: Partial<NoteVaultInfo>): NoteVaultInfo {
  return {
    id: 'vault-1',
    name: 'Personal Notes',
    path: '/data/vaults/personal',
    workspaceLabel: 'vaults / personal',
    createdAt: 1_700_000_000_000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
    defaultWorktreeMode: 'none',
    isGitRepo: false,
    gitBranch: null,
    gitStatus: null,
    obsidianConfig: {
      attachmentFolderPath: '',
      newFileLocation: 'root',
      newFileFolderPath: '',
      linkStyle: 'wikilink',
      dailyNotes: null,
    },
    ...overrides,
  };
}

describe('FloatingSidebarPanel (PA-219)', () => {
  const host = makeHost();

  const runningProjectChat = {
    id: 'sess-1',
    sessionId: 'sess-1',
    conversationId: null,
    title: 'Implement collapsible sidebar',
    agent: 'claude',
    agentDisplayName: 'Claude',
    transport: 'structured',
    status: 'running',
    live: true,
    updatedAt: 1000,
    messageCount: 2,
    directoryBusy: true,
    busySince: 900,
    adoptTargetId: null,
    cronJobId: null,
    webhookId: null,
    plannerChatId: null,
  };

  const runningShell = {
    id: 'shell-1',
    sessionId: 'shell-1',
    conversationId: null,
    title: 'zsh',
    cwd: '/data/repo',
    cwdLabel: 'repo',
    live: true,
    adopted: false,
    adoptTargetId: null,
    updatedAt: 1000,
    agentDisplayName: 'Shell',
    status: 'running',
  } as unknown as ShellSessionSummary;

  const project = {
    cwd: '/data/repo',
    name: 'my-repo',
    chats: [runningProjectChat],
    worktrees: [],
  } as unknown as ProjectInfo;

  const busyPlannerChat = {
    id: 'pchat-1',
    workspaceId: 'ws-1',
    workspaceName: 'Chief of Staff',
    title: 'Daily triage',
    lastModelId: null,
    createdAt: 1000,
    lastActivityAt: 2000,
    skipToolApprovalsEnabled: false,
    busy: true,
  } as unknown as PlannerChat;

  const fleet = {
    stateFor: () =>
      ({
        projects: [project],
        shells: [runningShell],
      }) as unknown as ProjectsState,
    plannerFor: () => ({
      workspaces: [],
      chats: [busyPlannerChat],
      docWorkspaces: [],
      loading: false,
      error: null,
      refresh: async () => {},
    }),
    vaultsFor: () => [makeVault()],
  };

  const noop = () => {};

  it('renders current agent context, icon-only actions, running items, and vault title without explorer detail', () => {
    const html = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView={false}
        route={{ name: 'planner-chat', chatId: 'pchat-1' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail={false}
        fleet={fleet}
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );

    expect(html).toContain('Chief of Staff');
    expect(html).toContain('aria-label="Minimize panel"');
    expect(html).toContain('aria-label="Re-attach left sidebar"');
    expect(html).toContain('aria-label="New chat"');
    expect(html).toContain('aria-label="New shell"');
    expect(html).toContain('aria-label="Agents"');
    // Icon-only quick action buttons have no visible text labels inside toolbar
    expect(html).not.toContain('>New chat<');
    expect(html).toContain('Daily triage');
    expect(html).toContain('Implement collapsible sidebar');
    expect(html).toContain('zsh');
    expect(html).toContain('Personal Notes');
    expect(html).not.toContain('vault-sidebar-explorer');
  });

  it('renders empty running state cleanly when no sessions are active', () => {
    const emptyFleet = {
      stateFor: () => ({ projects: [], shells: [] }) as unknown as ProjectsState,
      plannerFor: () => ({
        workspaces: [],
        chats: [],
        docWorkspaces: [],
        loading: false,
        error: null,
        refresh: async () => {},
      }),
      vaultsFor: () => [],
    };

    const html = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView={false}
        route={{ name: 'list' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail={false}
        fleet={emptyFleet}
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );

    expect(html).toContain('Nothing running');
  });

  it('renders Hub navigation links when hubView is active', () => {
    const html = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView
        route={{ name: 'hub' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail
        fleet={fleet}
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );

    expect(html).toContain('Overview');
    expect(html).toContain('Config templates');
    expect(html).toContain('Search notes');
    expect(html).toContain('Local');
  });

  it('docks the minimized sidebar tile beside LIVE in HostRail above the host divider', () => {
    const html = renderToStaticMarkup(
      <HostRail
        hosts={[host]}
        selectedHostId={null}
        onSelectAll={noop}
        onSelect={noop}
        onAdd={noop}
        canManage={false}
        hub={{ active: false, onSelect: noop }}
        liveDock={{
          totals: { needYou: 0, running: 2, unread: 0, idle: 0, queued: 0 },
          onRestore: noop,
        }}
        sidebarDock={{
          runningCount: 3,
          onRestore: noop,
        }}
      />,
    );

    const hubIdx = html.indexOf('host-tile hub');
    const liveIdx = html.indexOf('agent-live-tile');
    const sidebarIdx = html.indexOf('sidebar-dock-tile');
    const dividerIdx = html.indexOf('host-rail-divider');
    const allIdx = html.indexOf('title="All hosts"');
    expect(hubIdx).toBeGreaterThan(-1);
    expect(liveIdx).toBeGreaterThan(hubIdx);
    expect(sidebarIdx).toBeGreaterThan(liveIdx);
    expect(dividerIdx).toBeGreaterThan(sidebarIdx);
    expect(allIdx).toBeGreaterThan(dividerIdx);
    expect(html).toContain('aria-label="Restore sidebar panel (3 running)"');
    expect(html).toContain('>Sidebar<');
    expect(html).toContain('<span class="host-tile-count" aria-hidden="true">3</span>');

    const idleTileHtml = renderToStaticMarkup(
      <SidebarDockTile runningCount={0} onRestore={noop} />,
    );
    expect(idleTileHtml).toContain('aria-label="Restore sidebar panel"');
    expect(idleTileHtml).not.toContain('host-tile-count');
  });

  it('renders standalone minimized sidebar button and LIVE pill in TabBar leading slot', () => {
    const html = renderToStaticMarkup(
      <TabBar
        tabs={[
          {
            id: 'tab-1',
            title: 'Main chat',
            status: 'running',
            preview: false,
            pinned: false,
          },
        ]}
        activeId="tab-1"
        leadingSlot={
          <>
            <SidebarDockButton runningCount={2} onRestore={noop} />
            <AgentLivePill
              totals={{ needYou: 1, running: 1, unread: 0, idle: 0, queued: 0 }}
              variant="sidebar"
              onClick={noop}
            />
          </>
        }
        onSelect={noop}
        onClose={noop}
        onReorder={noop}
        onTogglePin={noop}
        onCloseAll={noop}
        onCloseOthers={noop}
      />,
    );

    const leadingIdx = html.indexOf('tab-bar-leading');
    const dockBtnIdx = html.indexOf('sidebar-dock-btn');
    const livePillIdx = html.indexOf('agent-live-pill--sidebar');
    const dropdownIdx = html.indexOf('tab-list-dropdown');
    expect(leadingIdx).toBeGreaterThan(-1);
    expect(dockBtnIdx).toBeGreaterThan(leadingIdx);
    expect(livePillIdx).toBeGreaterThan(dockBtnIdx);
    expect(dropdownIdx).toBeGreaterThan(livePillIdx);
    expect(html).toContain('aria-label="Restore sidebar panel (2 running)"');
    expect(html).toContain('sidebar-dock-btn-count');
  });

  it('excludes unread scheduled task outputs while keeping active/running scheduled runs and regular unread chats', () => {
    const unreadCronPlanner = {
      id: 'cron-planner-unread',
      workspaceId: 'ws-1',
      workspaceName: 'Ops',
      title: 'Hourly digest (unread)',
      lastModelId: null,
      createdAt: 1000,
      lastActivityAt: 2000,
      skipToolApprovalsEnabled: true,
      cronJobId: 'job-1',
      busy: false,
      unread: true,
    } as unknown as PlannerChat;

    const unreadCronSubagent = {
      id: 'cron-planner-sub-unread',
      parentChatId: 'cron-planner-unread',
      workspaceId: 'ws-1',
      workspaceName: 'Ops',
      title: 'Digest subagent (unread)',
      lastModelId: null,
      createdAt: 1000,
      lastActivityAt: 2000,
      skipToolApprovalsEnabled: true,
      busy: false,
      unread: true,
    } as unknown as PlannerChat;

    const runningCronPlanner = {
      id: 'cron-planner-running',
      workspaceId: 'ws-1',
      workspaceName: 'Ops',
      title: 'Nightly sync (running)',
      lastModelId: null,
      createdAt: 1000,
      lastActivityAt: 2000,
      skipToolApprovalsEnabled: true,
      cronJobId: 'job-2',
      busy: true,
      unread: false,
    } as unknown as PlannerChat;

    const regularUnreadPlanner = {
      id: 'regular-planner-unread',
      workspaceId: 'ws-1',
      workspaceName: 'Chief of Staff',
      title: 'Regular unread chat',
      lastModelId: null,
      createdAt: 1000,
      lastActivityAt: 2000,
      skipToolApprovalsEnabled: false,
      busy: false,
      unread: true,
    } as unknown as PlannerChat;

    const unreadCronCoding = {
      ...runningProjectChat,
      id: 'sess-cron-unread',
      sessionId: 'sess-cron-unread',
      title: 'Cron coding unread',
      busySince: null,
      unread: true,
      cronJobId: 'job-3',
    };

    const unreadCronSpawnedCoding = {
      ...runningProjectChat,
      id: 'sess-cron-child-unread',
      sessionId: 'sess-cron-child-unread',
      title: 'Cron-spawned coding unread',
      busySince: null,
      unread: true,
      cronJobId: null,
      plannerChatId: 'cron-planner-unread',
    };

    const runningCronCoding = {
      ...runningProjectChat,
      id: 'sess-cron-running',
      sessionId: 'sess-cron-running',
      title: 'Cron coding running',
      busySince: 900,
      unread: false,
      cronJobId: 'job-4',
    };

    const mixedFleet = {
      stateFor: () =>
        ({
          projects: [
            {
              cwd: '/data/repo',
              name: 'my-repo',
              chats: [unreadCronCoding, unreadCronSpawnedCoding, runningCronCoding],
              worktrees: [],
            } as unknown as ProjectInfo,
          ],
          shells: [],
        }) as unknown as ProjectsState,
      plannerFor: () => ({
        workspaces: [],
        chats: [unreadCronPlanner, unreadCronSubagent, runningCronPlanner, regularUnreadPlanner],
        docWorkspaces: [],
        loading: false,
        error: null,
        refresh: async () => {},
      }),
      vaultsFor: () => [],
    };

    const html = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView={false}
        route={{ name: 'list' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail={false}
        fleet={mixedFleet}
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );

    expect(html).not.toContain('Hourly digest (unread)');
    expect(html).not.toContain('Digest subagent (unread)');
    expect(html).not.toContain('Cron coding unread');
    expect(html).not.toContain('Cron-spawned coding unread');
    expect(html).toContain('Nightly sync (running)');
    expect(html).toContain('Regular unread chat');
    expect(html).toContain('Cron coding running');
    expect(countFloatingSidebarRunning([host], mixedFleet)).toBe(3);

    // Still shown when currently open in the active pane.
    const activeHtml = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView={false}
        route={{ name: 'planner-chat', chatId: 'cron-planner-unread' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail={false}
        fleet={mixedFleet}
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );
    expect(activeHtml).toContain('Hourly digest (unread)');
  });

  it('applies translucent idle class when idle timeout has elapsed on expanded panel', () => {
    const html = renderToStaticMarkup(
      <FloatingSidebarPanel
        hubView={false}
        route={{ name: 'list' }}
        here="local"
        hosts={[host]}
        visible={[host]}
        singleHost
        showRail={false}
        fleet={fleet}
        initialIdle
        onExpandSidebar={noop}
        onCompose={noop}
        onNewShell={noop}
        onOpenAgents={noop}
        onOpenSession={noop}
        onOpenPlannerChat={noop}
        onOpenVaultTitle={noop}
        onHubOverview={noop}
        onHubTemplates={noop}
        onHubNotesSearch={noop}
        onOpenHost={noop}
        onMinimize={noop}
      />,
    );

    expect(html).toContain('floating-sidebar-panel is-idle');
  });
});
