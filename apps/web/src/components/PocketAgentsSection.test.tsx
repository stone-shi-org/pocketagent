import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlannerChat, PlannerWorkspace } from '@pocketagent/protocol';
import { PocketAgentsSection } from './PocketAgentsSection.js';
import { codeServerLink } from './ProjectList.js';
import { DEFAULT_HOST, hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';

function fakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('PocketAgentsSection (PA-106)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const workspaces: PlannerWorkspace[] = [
    {
      id: 'ws-1',
      name: 'Agent Alpha',
      path: '/path/alpha',
      isDefault: true,
      createdAt: 1000,
      defaultModelId: null,
      memoryEnabled: false,
      lastConsolidatedAt: null,
      mcpEnabled: false,
      identityPrompt: null,
      liveProvider: 'pipeline',
    },
  ];

  it('renders regular chats directly and does not render scheduled jobs folder when none exist', () => {
    const chats: PlannerChat[] = [
      {
        id: 'chat-1',
        workspaceId: 'ws-1',
        workspaceName: 'Agent Alpha',
        title: 'Regular Chat 1',
        lastModelId: null,
        createdAt: 1000,
        lastActivityAt: 1000,
        skipToolApprovalsEnabled: false,
        busy: false,
        thinkingEnabled: true,
      },
    ];

    const html = renderToStaticMarkup(
      <PocketAgentsSection
        workspaces={workspaces}
        chats={chats}
        refresh={async () => {}}
        onOpenChat={() => {}}
        onApiError={() => {}}
      />,
    );

    expect(html).toContain('Regular Chat 1');
    expect(html).not.toContain('Scheduled jobs');
  });

  it('renders scheduled jobs in collapsible subfolder and limits to latest 10', () => {
    const chats: PlannerChat[] = [];

    // 1 regular chat
    chats.push({
      id: 'reg-1',
      workspaceId: 'ws-1',
      workspaceName: 'Agent Alpha',
      title: 'Interactive Chat',
      lastModelId: null,
      createdAt: 5000,
      lastActivityAt: 5000,
      skipToolApprovalsEnabled: false,
      busy: false,
      thinkingEnabled: true,
    });

    // 15 scheduled chats with timestamps
    for (let i = 1; i <= 15; i++) {
      chats.push({
        id: `cron-chat-${i}`,
        workspaceId: 'ws-1',
        workspaceName: 'Agent Alpha',
        title: `Nightly Sync #${i} (2026-09-26 00:${String(i).padStart(2, '0')})`,
        lastModelId: null,
        createdAt: 1000 + i * 10,
        lastActivityAt: 1000 + i * 10,
        skipToolApprovalsEnabled: false,
        cronJobId: 'job-1',
        busy: false,
        thinkingEnabled: true,
      });
    }

    // When rendered with activeChatId matching one of the cron chats, the group auto-expands
    const html = renderToStaticMarkup(
      <PocketAgentsSection
        workspaces={workspaces}
        chats={chats}
        activeChatId="cron-chat-1"
        refresh={async () => {}}
        onOpenChat={() => {}}
        onApiError={() => {}}
      />,
    );

    expect(html).toContain('Interactive Chat');
    expect(html).toContain('Scheduled jobs');
    // Count badge displays total (15)
    expect(html).toContain('15');
    // First 10 visible
    expect(html).toContain('Nightly Sync #1 (2026-09-26 00:01)');
    expect(html).toContain('Nightly Sync #10 (2026-09-26 00:10)');
    // 11th through 15th are omitted due to max 10 limit
    expect(html).not.toContain('Nightly Sync #11');
    expect(html).not.toContain('Nightly Sync #15');
    // Hint displayed
    expect(html).toContain('Showing latest 10 runs');
  });

  it('renders collapsed workspace when saved in tree preferences for this host', async () => {
    const { saveCollapsedPocketAgents } = await import('../hosts/tree-pref.js');
    const { HostProvider } = await import('../hosts/HostContext.js');
    const { hostEndpoint } = await import('../api/host.js');

    const chats: PlannerChat[] = [
      {
        id: 'chat-1',
        workspaceId: 'ws-1',
        workspaceName: 'Agent Alpha',
        title: 'Regular Chat 1',
        lastModelId: null,
        createdAt: 1000,
        lastActivityAt: 1000,
        skipToolApprovalsEnabled: false,
        busy: false,
        thinkingEnabled: true,
      },
    ];

    vi.stubGlobal('localStorage', fakeStorage());
    saveCollapsedPocketAgents('host-alpha', ['ws-1']);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-alpha', '/h/host-alpha')}>
        <PocketAgentsSection
          workspaces={workspaces}
          chats={chats}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    // Collapsed: shows caret closed and doesn't render chat rows
    expect(html).toContain('project-caret closed');
    expect(html).not.toContain('Regular Chat 1');

    // Another host is not collapsed
    const htmlBeta = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-beta', '/h/host-beta')}>
        <PocketAgentsSection
          workspaces={workspaces}
          chats={chats}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(htmlBeta).not.toContain('project-caret closed');
    expect(htmlBeta).toContain('Regular Chat 1');
  });

  it('renders code-server button pointing to workspace folder when codeServerBaseUrl is configured (PA-130)', () => {
    const htmlWithoutCodeServer = renderToStaticMarkup(
      <PocketAgentsSection
        workspaces={workspaces}
        chats={[]}
        refresh={async () => {}}
        onOpenChat={() => {}}
        onApiError={() => {}}
        codeServerBaseUrl={null}
      />,
    );
    expect(htmlWithoutCodeServer).not.toContain('Open Agent Alpha in code-server');

    const htmlWithCodeServer = renderToStaticMarkup(
      <PocketAgentsSection
        workspaces={workspaces}
        chats={[]}
        refresh={async () => {}}
        onOpenChat={() => {}}
        onApiError={() => {}}
        codeServerBaseUrl="https://code.example.com"
      />,
    );
    expect(htmlWithCodeServer).toContain('aria-label="Open Agent Alpha in code-server"');
    expect(htmlWithCodeServer).toContain('href="https://code.example.com/?folder=%2Fpath%2Falpha"');

    // PA-228 / PA-238: built-in SSO proxy `/code/` links work standalone, carry
    // the HostEndpoint prefix for named hosts, and resolve to `/h/<hubHostId>/code/`
    // for the Hub's default host too (whose `endpoint.basePath` is `''`).
    expect(codeServerLink('/code/', '/data/repos/app', DEFAULT_HOST)).toBe(
      '/code/?folder=%2Fdata%2Frepos%2Fapp',
    );
    expect(codeServerLink('/code', '/data/repos/app', DEFAULT_HOST)).toBe(
      '/code/?folder=%2Fdata%2Frepos%2Fapp',
    );
    expect(codeServerLink('/code/', '/data/repos/app', DEFAULT_HOST, 'alpha')).toBe(
      '/h/alpha/code/?folder=%2Fdata%2Frepos%2Fapp',
    );
    expect(codeServerLink('/code', '/data/repos/app', DEFAULT_HOST, 'alpha')).toBe(
      '/h/alpha/code/?folder=%2Fdata%2Frepos%2Fapp',
    );
    expect(
      codeServerLink('/code/', '/data/repos/app', hostEndpoint('dev01', '/h/dev01'), 'dev01'),
    ).toBe('/h/dev01/code/?folder=%2Fdata%2Frepos%2Fapp');
    expect(
      codeServerLink('/code/', '/data/repos/app', hostEndpoint('dev01', '/h/dev01')),
    ).toBe('/h/dev01/code/?folder=%2Fdata%2Frepos%2Fapp');
    expect(
      codeServerLink('https://code.example.com', '/data/repos/app', DEFAULT_HOST, 'alpha'),
    ).toBe('https://code.example.com/?folder=%2Fdata%2Frepos%2Fapp');
    expect(
      codeServerLink('https://code.example.com', '/data/repos/app', hostEndpoint('dev01', '/h/dev01'), 'dev01'),
    ).toBe('https://code.example.com/?folder=%2Fdata%2Frepos%2Fapp');

    // Named host behind Hub
    const htmlProxied = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('dev01', '/h/dev01')} hubHostId="dev01">
        <PocketAgentsSection
          workspaces={workspaces}
          chats={[]}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
          codeServerBaseUrl="/code/"
        />
      </HostProvider>,
    );
    expect(htmlProxied).toContain('href="/h/dev01/code/?folder=%2Fpath%2Falpha"');

    // Default host behind Hub (`endpoint = DEFAULT_HOST`, `hubHostId = 'alpha'`)
    const htmlHubDefault = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST} hubHostId="alpha">
        <PocketAgentsSection
          workspaces={workspaces}
          chats={[]}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
          codeServerBaseUrl="/code/"
        />
      </HostProvider>,
    );
    expect(htmlHubDefault).toContain('href="/h/alpha/code/?folder=%2Fpath%2Falpha"');
  });

  it('renders document workspaces group with attached chats nested underneath and does not duplicate them under Pocket Agents (PA-142, PA-166)', () => {
    const html = renderToStaticMarkup(
      <PocketAgentsSection
        workspaces={workspaces}
        docWorkspaces={[
          {
            id: 'dw-1',
            name: 'Legal Matter',
            path: '/data/matter',
            createdAt: 1000,
            indexEnabled: true,
            autoApproveEdits: false,
            inboxDir: 'inbox',
          },
        ]}
        chats={[
          {
            id: 'chat-doc-1',
            workspaceId: 'ws-1',
            workspaceName: 'Agent Alpha',
            docWorkspaceId: 'dw-1',
            docWorkspaceName: 'Legal Matter',
            title: 'Review Clause 4',
            lastModelId: null,
            createdAt: 1000,
            lastActivityAt: 1000,
            skipToolApprovalsEnabled: false,
            busy: false,
            thinkingEnabled: true,
          },
          {
            id: 'chat-doc-sub-1',
            workspaceId: 'ws-1',
            workspaceName: 'Agent Alpha',
            parentChatId: 'chat-doc-1',
            title: 'Subagent Clause Lookup',
            lastModelId: null,
            createdAt: 1100,
            lastActivityAt: 1100,
            skipToolApprovalsEnabled: false,
            busy: false,
            thinkingEnabled: true,
          },
        ]}
        refresh={async () => {}}
        onOpenChat={() => {}}
        onApiError={() => {}}
      />,
    );

    expect(html).toContain('<div class="section-head"><h2 class="section-heading">Workspaces</h2><button type="button" class="round-btn plain section-head-action" aria-label="Add document workspace"');
    expect(html).toContain('Legal Matter');
    expect(html).toContain('Review Clause 4');
    expect(html).toContain('Subagent Clause Lookup');
    expect(html).toContain('aria-label="New chat in Legal Matter"');
    // PA-166: "Review Clause 4" and its subagent must appear only under Workspaces -> Legal Matter,
    // and Agent Alpha (under Pocket Agents) must show "No chats yet" rather than a duplicate row.
    const [pocketAgentsPart, workspacesPart] = html.split('<div class="doc-workspaces-group">');
    expect(pocketAgentsPart).toContain('No chats yet');
    expect(pocketAgentsPart).not.toContain('Review Clause 4');
    expect(pocketAgentsPart).not.toContain('Subagent Clause Lookup');
    expect(workspacesPart).toContain('Review Clause 4');
    expect(workspacesPart).toContain('Subagent Clause Lookup');
  });

  it('collapses the entire Pocket Agents segment when saved in tree preferences for this host', async () => {
    const { savePocketAgentsCollapsed } = await import('../hosts/tree-pref.js');
    const { HostProvider } = await import('../hosts/HostContext.js');
    const { hostEndpoint } = await import('../api/host.js');

    vi.stubGlobal('localStorage', fakeStorage());
    savePocketAgentsCollapsed('host-alpha', true);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-alpha', '/h/host-alpha')}>
        <PocketAgentsSection
          workspaces={workspaces}
          docWorkspaces={[
            {
              id: 'dw-1',
              name: 'Legal Matter',
              path: '/data/matter',
              createdAt: 1000,
              indexEnabled: true,
              autoApproveEdits: false,
              inboxDir: 'inbox',
            },
          ]}
          chats={[]}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('sidebar-segment');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<span class="project-count">2</span>');
    expect(html).not.toContain('Agent Alpha');
    expect(html).not.toContain('Legal Matter');

    const htmlBeta = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-beta', '/h/host-beta')}>
        <PocketAgentsSection
          workspaces={workspaces}
          chats={[]}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );
    expect(htmlBeta).toContain('aria-expanded="true"');
    expect(htmlBeta).toContain('Agent Alpha');
  });
});

