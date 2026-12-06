import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo, PlannerChat, ProjectInfo, ShellSessionSummary } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import type { HostRecord } from '../hosts/host-status.js';
import type { ProjectsState } from './ProjectList.js';
import { FloatingSidebarPanel } from './FloatingSidebarPanel.js';

function makeHost(id = 'local', label = 'Local'): HostRecord {
  return {
    endpoint: hostEndpoint(id, ''),
    label,
    status: 'online',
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
      />,
    );

    expect(html).toContain('Overview');
    expect(html).toContain('Config templates');
    expect(html).toContain('Search notes');
    expect(html).toContain('Local');
  });

  it('renders only the title bar with restore-from-mini and re-attach buttons when minimized', () => {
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
        initialMinimized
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
      />,
    );

    expect(html).toContain('is-minimized');
    expect(html).toContain('Chief of Staff');
    expect(html).toContain('aria-label="Restore from mini"');
    expect(html).toContain('aria-label="Re-attach left sidebar"');
    expect(html).not.toContain('floating-sidebar-body');
    expect(html).not.toContain('Personal Notes');
  });

  it('applies translucent idle class when idle timeout has elapsed', () => {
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
      />,
    );

    expect(html).toContain('floating-sidebar-panel is-idle');
  });
});
