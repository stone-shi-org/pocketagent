import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ProjectInfo } from '@pocketagent/protocol';
import {
  isShortGitBranch,
  limitProjects,
  ProjectList,
  resolveChatOpenTarget,
  SearchField,
  SearchTranscriptsAction,
  type ProjectsState,
} from './ProjectList.js';
import { HostProvider } from '../hosts/HostContext.js';
import { hostEndpoint } from '../api/host.js';
import { saveCollapsedProjects, saveProjectsCollapsed } from '../hosts/tree-pref.js';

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

describe('ProjectList tree status (PA-117)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const dummyProject = {
    name: 'my-project',
    cwd: '/data/repo/my-project',
    chats: [
      {
        id: 'chat-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        title: 'Project Chat 1',
        agent: 'claude',
        agentDisplayName: 'Claude Code',
        transport: 'structured',
        status: null,
        live: false,
        updatedAt: 1000,
        messageCount: 5,
        directoryBusy: false,
        busySince: null,
        adoptTargetId: null,
        cronJobId: null,
        webhookId: null,
        rateLimit: null,
        plannerChatId: null,
      },
    ],
    worktrees: [],
    cronJobs: [],
    webhooks: [],
    queued: [],
  } as unknown as ProjectInfo;

  const dummyState = {
    projects: [dummyProject],
    shells: [],
    host: null,
    hostCompatibility: null,
    error: null,
    refresh: async () => {},
    open: () => {},
  } as unknown as ProjectsState;

  it('renders project chats by default when no collapse preference exists', () => {
    vi.stubGlobal('localStorage', fakeStorage());

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={dummyState}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('Project Chat 1');
    expect(html).not.toContain('project-caret closed');
  });

  it('renders project collapsed when saved in tree preferences for this host', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    saveCollapsedProjects('host-1', ['/data/repo/my-project']);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={dummyState}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).not.toContain('Project Chat 1');
    expect(html).toContain('project-caret closed');
  });

  it('preserves host isolation for collapsed project folders', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    saveCollapsedProjects('host-1', ['/data/repo/my-project']);

    const htmlHost2 = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-2', '/h/host-2')}>
        <ProjectList
          state={dummyState}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(htmlHost2).toContain('Project Chat 1');
    expect(htmlHost2).not.toContain('project-caret closed');
  });

  // PA-131: on a phone a long list put "Add a project folder" a full scroll
  // away, so it is the + on the Projects heading — and the old bottom row is gone.
  function render(search: string): string {
    return renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={dummyState}
          search={search}
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );
  }

  it('puts the add-folder action on the Projects heading, before any project', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const html = render('');
    const add = html.indexOf('aria-label="Add a project folder"');
    expect(add).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(html.indexOf('>Projects<'));
    expect(add).toBeLessThan(html.indexOf('Project Chat 1'));
    expect(html).not.toContain('>Add a project folder<');
    expect(html).toContain('aria-expanded="true"');
  });

  it('collapses the entire Projects segment when saved in tree preferences and auto-expands on search', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    saveProjectsCollapsed('host-1', true);

    const collapsedHtml = render('');
    expect(collapsedHtml).toContain('sidebar-segment');
    expect(collapsedHtml).toContain('aria-expanded="false"');
    expect(collapsedHtml).toContain('project-caret closed');
    expect(collapsedHtml).toContain('<span class="project-count">1</span>');
    expect(collapsedHtml).not.toContain('Project Chat 1');
    expect(collapsedHtml).toContain('aria-label="Add a project folder"');

    // Searching auto-expands results
    const searchHtml = render('Project');
    expect(searchHtml).toContain('>Results</h2>');
    expect(searchHtml).toContain('Project Chat 1');
  });

  it('hides the add-folder action while the heading reads "Results"', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const html = render('Project');
    expect(html).toContain('>Results</h2>');
    expect(html).not.toContain('Add a project folder');
  });

  it('renders git icon, current branch, and git status badge for git projects (PA-173)', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const gitState = {
      ...dummyState,
      projects: [
        {
          ...dummyProject,
          name: 'git-repo',
          cwd: '/data/repo/git-repo',
          isGitRepo: true,
          gitBranch: 'feature/pa-173',
          gitStatus: 'dirty',
          gitCommit: '9cea2cf03ea30dbb9a554e77cfed2700acdf1170',
          worktrees: [
            {
              ...dummyProject,
              name: 'wt-1',
              cwd: '/data/repo/git-repo/.worktrees/wt-1',
              isGitRepo: true,
              gitBranch: 'worktree-branch',
              gitStatus: 'clean',
              gitCommit: '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f',
              worktrees: [],
            },
          ],
        },
        {
          ...dummyProject,
          name: 'plain-folder',
          cwd: '/data/repo/plain-folder',
          isGitRepo: false,
          gitBranch: null,
          gitStatus: null,
        },
      ],
    } as unknown as ProjectsState;

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={gitState}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('project-git-badge--dirty');
    expect(html).toContain('project-git-icon');
    expect(html).toContain('>feature/pa-173</span>');
    expect(html).toContain('project-git-status--dirty');
    expect(html).toContain('title="feature/pa-173 · 9cea2cf · Uncommitted changes"');
    expect(html).toContain('title="worktree-branch · 1a2b3c4 · Clean"');

    // Non-git project does not render a git badge, and nested worktree uses its own branch row without duplicating the badge
    const badgeMatches = html.match(/class="project-git-badge/g) ?? [];
    expect(badgeMatches).toHaveLength(1);
    // Long branch names do not carry the non-shrinking short modifier
    expect(html).not.toContain('project-git-badge--short');
  });

  it('marks short primary branches ("master", "main", "HEAD") with project-git-badge--short so "master" never truncates to "m…" (PA-180)', () => {
    expect(isShortGitBranch('master')).toBe(true);
    expect(isShortGitBranch('main')).toBe(true);
    expect(isShortGitBranch('HEAD')).toBe(true);
    expect(isShortGitBranch('develop')).toBe(true);
    expect(isShortGitBranch('feature/pa-180')).toBe(false);

    vi.stubGlobal('localStorage', fakeStorage());
    const state = {
      ...dummyState,
      projects: [
        {
          ...dummyProject,
          name: 'agents-remote-control',
          cwd: '/data/repo/agents-remote-control',
          isGitRepo: true,
          gitBranch: 'master',
          gitStatus: 'clean',
          gitCommit: 'a077fbc000000000000000000000000000000000',
          worktrees: [],
        },
        {
          ...dummyProject,
          name: 'interview-question-bank',
          cwd: '/data/repo/interview-question-bank',
          isGitRepo: true,
          gitBranch: 'main',
          gitStatus: 'unpushed',
          gitCommit: 'b188cde000000000000000000000000000000000',
          worktrees: [],
        },
        {
          ...dummyProject,
          name: 'long-branch-repo',
          cwd: '/data/repo/long-branch-repo',
          isGitRepo: true,
          gitBranch: 'feature/pa-180-ui-fix',
          gitStatus: 'dirty',
          gitCommit: 'c299def000000000000000000000000000000000',
          worktrees: [],
        },
      ],
    } as unknown as ProjectsState;

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={state}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('class="project-git-badge project-git-badge--short project-git-badge--clean"');
    expect(html).toContain('<span class="project-git-branch">master</span>');
    expect(html).toContain('class="project-git-badge project-git-badge--short project-git-badge--unpushed"');
    expect(html).toContain('<span class="project-git-branch">main</span>');
    expect(html).toContain('class="project-git-badge project-git-badge--dirty"');
    expect(html).toContain('<span class="project-git-branch">feature/pa-180-ui-fix</span>');
    expect(html).toContain('project-head--has-meta');
    expect(html).toContain('<span class="project-meta-row">');
    expect(html).toContain('class="project-head-actions"');
  });

  it('labels deferred queued prompts as waiting for session to resume (PA-199 R3-1)', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const state = {
      ...dummyState,
      projects: [
        {
          ...dummyProject,
          queued: [
            {
              id: 'prompt-deferred-1',
              kind: 'prompt',
              title: 'Cap-held session',
              webhookId: null,
              webhookName: null,
              sessionId: 'sess-1',
              agent: 'claude',
              agentDisplayName: 'Claude Code',
              position: 1,
              queuedAt: 1000,
              skipPermissionsEnabled: false,
              resumesConversationId: null,
              waitingForResume: true,
            },
          ],
        },
      ],
    } as unknown as ProjectsState;

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={state}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('waiting for session to resume');
  });

  it('shows resuming status reason on project chat rows still inside the boot gate (PA-199 Round 4)', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const state = {
      ...dummyState,
      projects: [
        {
          ...dummyProject,
          chats: [
            {
              ...dummyProject.chats[0],
              status: 'interrupted',
              resuming: true,
              resumingReason: 'Resuming — waiting for a free session slot',
            },
          ],
        },
      ],
    } as unknown as ProjectsState;

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={state}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('Resuming — waiting for a free session slot');
  });

  it('opens a resuming Claude chat in AgentPane rather than ChatPreview (PA-199 Round 5 A1)', () => {
    const resumingClaudeChat = {
      ...dummyProject.chats[0]!,
      agent: 'claude',
      sessionId: 'sess-resuming',
      conversationId: 'conv-claude-resuming',
      status: 'interrupted' as const,
      live: false,
      resuming: true,
    };
    expect(resolveChatOpenTarget(resumingClaudeChat)).toEqual({
      kind: 'session',
      sessionId: 'sess-resuming',
    });

    const finishedClaudeChat = {
      ...dummyProject.chats[0]!,
      agent: 'claude',
      sessionId: 'sess-finished',
      conversationId: 'conv-claude-finished',
      status: 'exited' as const,
      live: false,
    };
    expect(resolveChatOpenTarget(finishedClaudeChat)).toEqual({
      kind: 'conversation',
      conversationId: 'conv-claude-finished',
    });
  });

  it('labels queued prompts kept after failed boot re-activation (PA-199 Round 5 B1)', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    const state = {
      ...dummyState,
      projects: [
        {
          ...dummyProject,
          queued: [
            {
              id: 'prompt-failed-1',
              kind: 'prompt',
              title: 'Failed resume session',
              webhookId: null,
              webhookName: null,
              sessionId: 'sess-1',
              agent: 'claude',
              agentDisplayName: 'Claude Code',
              position: 1,
              queuedAt: 1000,
              skipPermissionsEnabled: false,
              resumesConversationId: null,
              failedReason: 'interrupted repeatedly; not resumed',
            },
          ],
        },
      ],
    } as unknown as ProjectsState;

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('host-1', '/h/host-1')}>
        <ProjectList
          state={state}
          search=""
          emptyHint="Nothing here"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('resume failed — open to continue or cancel');
  });

  it('resolves /code/ links to /h/<hubHostId>/code/ on Hub default and named hosts while preserving standalone /code/ (PA-238)', () => {
    const state = {
      host: {
        id: 'h-1',
        name: 'Alpha',
        codeServerBaseUrl: '/code/',
      },
      projects: [
        {
          name: 'demo-repo',
          cwd: '/data/repos/demo-repo',
          isDeleted: false,
          chats: [],
          subagents: [],
          worktrees: [],
          cronJobs: [],
          webhooks: [],
          queued: [],
        },
      ],
    } as unknown as ProjectsState;

    const render = (endpoint: ReturnType<typeof hostEndpoint>, hubHostId?: string) =>
      renderToStaticMarkup(
        <HostProvider endpoint={endpoint} {...(hubHostId ? { hubHostId } : {})}>
          <ProjectList
            state={state}
            search=""
            emptyHint="Nothing here"
            onAddProject={() => {}}
            onCompose={() => {}}
            onApiError={() => {}}
          />
        </HostProvider>,
      );

    expect(render(hostEndpoint('local', ''))).toContain(
      'href="/code/?folder=%2Fdata%2Frepos%2Fdemo-repo"',
    );
    expect(render(hostEndpoint('local', ''), 'alpha')).toContain(
      'href="/h/alpha/code/?folder=%2Fdata%2Frepos%2Fdemo-repo"',
    );
    expect(render(hostEndpoint('beta', '/h/beta'), 'beta')).toContain(
      'href="/h/beta/code/?folder=%2Fdata%2Frepos%2Fdemo-repo"',
    );
  });
});

describe('limitProjects', () => {
  const chat = (live: boolean, extra: Record<string, unknown> = {}) => ({
    live,
    busySince: null,
    ...extra,
  });
  const project = (name: string, chats: unknown[] = [], worktrees: ProjectInfo[] = []): ProjectInfo =>
    ({ name, cwd: `/r/${name}`, chats, subagents: [], worktrees, cronJobs: [], webhooks: [], queued: [] }) as unknown as ProjectInfo;
  const names = (ps: ProjectInfo[]) => ps.map((p) => p.name);

  it('shows everything when there are five or fewer', () => {
    const ps = ['a', 'b', 'c', 'd', 'e'].map((n) => project(n));
    expect(limitProjects(ps)).toEqual({ shown: ps, hidden: 0 });
  });

  it('caps idle folders at five, keeping order', () => {
    const ps = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => project(n));
    const { shown, hidden } = limitProjects(ps);
    expect(names(shown)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(hidden).toBe(2);
  });

  it('always includes active folders, filling the rest with idle ones', () => {
    const ps = [
      project('a'),
      project('b'),
      project('c'),
      project('d'),
      project('e'),
      project('f', [chat(true)]),
      project('g', [], [project('g-wt', [chat(true, { busySince: 1 })])]),
    ];
    expect(names(limitProjects(ps).shown)).toEqual(['a', 'b', 'c', 'f', 'g']);
  });

  it('shows every active folder even past five', () => {
    const ps = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => project(n, [chat(true)]));
    ps.push(project('idle'));
    const { shown, hidden } = limitProjects(ps);
    expect(names(shown)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(hidden).toBe(1);
  });
});

describe('SearchField & SearchTranscriptsAction (PA-323)', () => {
  it('keeps instant client-side filtering and shows the compact transcript search row when a query is typed', () => {
    const emptyHtml = renderToStaticMarkup(
      <SearchField value="" onChange={() => {}} onSearchTranscripts={() => {}} />,
    );
    expect(emptyHtml).toContain('placeholder="Search chats"');
    expect(emptyHtml).not.toContain('data-testid="search-transcripts-action"');

    const queryHtml = renderToStaticMarkup(
      <SearchField value="oauth bug" onChange={() => {}} onSearchTranscripts={() => {}} />,
    );
    expect(queryHtml).toContain('data-testid="search-transcripts-action"');
    expect(queryHtml).toContain('Search inside transcripts for “oauth bug”');
  });

  it('triggers onSearchTranscripts on Enter and on clicking the action row without disturbing onChange', () => {
    const onChange = vi.fn();
    const onSearchTranscripts = vi.fn();

    const tree = SearchField({
      value: '  sqlite fts  ',
      onChange,
      onSearchTranscripts,
    }) as { props: { children: Array<{ props: Record<string, unknown> }> } };

    // First child is `.search-pill` containing `<input>`
    const pillChildren = tree.props.children[0]!.props.children as Array<{
      type?: unknown;
      props?: Record<string, unknown>;
    }>;
    const input = pillChildren.find((child) => child?.type === 'input');
    expect(input).toBeDefined();

    // Typing still triggers instant client-side onChange
    (input!.props!.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'next' },
    });
    expect(onChange).toHaveBeenCalledWith('next');

    // Pressing Enter submits the trimmed query to full transcript search
    const preventDefault = vi.fn();
    (input!.props!.onKeyDown as (e: { key: string; preventDefault: () => void }) => void)({
      key: 'Enter',
      preventDefault,
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSearchTranscripts).toHaveBeenCalledWith('sqlite fts');

    // Clicking the compact action row also opens full transcript search
    const actionEl = SearchTranscriptsAction({
      query: '  sqlite fts  ',
      onSelect: onSearchTranscripts,
    }) as { props: { onClick: () => void } };
    actionEl.props.onClick();
    expect(onSearchTranscripts).toHaveBeenCalledTimes(2);
    expect(onSearchTranscripts).toHaveBeenLastCalledWith('sqlite fts');
  });
});
