import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentModeInfo, ProjectInfo, SessionInfo } from '@pocketagent/protocol';

vi.mock('../terminal/create-terminal.js', () => ({
  createTerminal: vi.fn(),
}));

import { AgentPane } from './AgentPane.js';
import { AgentModePicker, SKIP_PERMISSIONS_MODE_NOTE } from './AgentModePicker.js';
import { TerminalPage } from '../pages/TerminalPage.js';
import {
  formatSessionGitTooltip,
  mergeSessionGitMeta,
  resolveSessionGitContext,
  SessionHeaderSubtitle,
} from './SessionHeaderSubtitle.js';

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 'sess-1',
    title: 'Fix session header',
    agent: 'claude',
    agentDisplayName: 'Claude Code',
    cwd: '/data/repos/pocketagent/.worktrees/epic-pa-309',
    workspaceLabel: 'pocketagent/.worktrees/epic-pa-309',
    status: 'running',
    cols: 80,
    rows: 24,
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    endedAt: null,
    lastActivityAt: 1_700_000_000_000,
    attachedClients: 1,
    epoch: 'e1',
    backend: 'direct',
    transport: 'structured',
    agentSessionId: 'conv-1',
    durable: true,
    adopted: false,
    adoptTargetId: null,
    skipPermissionsEnabled: false,
    providerDisclosure: null,
    voiceModeEnabled: false,
    busy: false,
    busySince: null,
    rateLimit: null,
    pendingApprovalsCount: 0,
    model: 'Claude Opus 4.6 (1M context)',
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    cwd: '/data/repos/pocketagent',
    name: 'pocketagent',
    workspaceLabel: 'pocketagent',
    isGitRepo: true,
    gitBranch: 'master',
    gitStatus: 'clean',
    gitCommit: '3f8ac3d',
    hidden: false,
    isWorkspace: true,
    chats: [],
    subagents: [],
    cronJobs: [],
    webhooks: [],
    queued: [],
    worktrees: [],
    ...overrides,
  };
}

const SAMPLE_MODES: AgentModeInfo[] = [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands' },
  { id: 'accept-edits', name: 'Accept edits', description: 'Auto-approve file edits' },
  { id: 'auto', name: 'Auto', description: 'Auto-approve edits and safe commands' },
  { id: 'plan', name: 'Plan', description: 'Plan before editing' },
];

describe('PA-314 SessionHeaderSubtitle & git context resolution', () => {
  it('resolves git context from desktop projects (main checkout, folded worktree, subdirectory) and falls back to SessionInfo on mobile', () => {
    const worktree = makeProject({
      cwd: '/data/repos/pocketagent/.worktrees/epic-pa-309',
      name: 'epic-pa-309',
      workspaceLabel: 'pocketagent/.worktrees/epic-pa-309',
      gitBranch: 'epic/pa-309',
      gitStatus: 'dirty',
      gitCommit: 'abc1234',
    });
    const nonGit = makeProject({
      cwd: '/data/repos/notes-plain',
      name: 'notes-plain',
      workspaceLabel: 'notes-plain',
      isGitRepo: false,
      gitBranch: null,
      gitStatus: null,
      gitCommit: null,
    });
    const main = makeProject({ worktrees: [worktree] });
    const projects = [main, nonGit];

    // 1. Folded worktree match from desktop `projects`.
    const wtSession = makeSession();
    expect(resolveSessionGitContext(wtSession, projects)).toEqual({
      projectName: 'pocketagent',
      worktreeName: 'epic-pa-309',
      gitBranch: 'epic/pa-309',
      gitStatus: 'dirty',
      gitCommit: 'abc1234',
    });

    // 2. Main checkout match from desktop `projects`.
    const mainSession = makeSession({
      cwd: '/data/repos/pocketagent',
      workspaceLabel: 'pocketagent',
    });
    expect(resolveSessionGitContext(mainSession, projects)).toEqual({
      projectName: 'pocketagent',
      worktreeName: null,
      gitBranch: 'master',
      gitStatus: 'clean',
      gitCommit: '3f8ac3d',
    });

    // 3. Subdirectory inside worktree rolls up to the worktree entry.
    const subSession = makeSession({
      cwd: '/data/repos/pocketagent/.worktrees/epic-pa-309/apps/web',
      workspaceLabel: 'pocketagent/.worktrees/epic-pa-309/apps/web',
    });
    expect(resolveSessionGitContext(subSession, projects)).toEqual({
      projectName: 'pocketagent',
      worktreeName: 'epic-pa-309',
      gitBranch: 'epic/pa-309',
      gitStatus: 'dirty',
      gitCommit: 'abc1234',
    });

    // 4. Matched non-git project returns null.
    const nonGitSession = makeSession({
      cwd: '/data/repos/notes-plain',
      workspaceLabel: 'notes-plain',
    });
    expect(resolveSessionGitContext(nonGitSession, projects)).toBeNull();

    // 5. Mobile / standalone (no `projects` prop): uses optional `SessionInfo` git fields.
    const mobileSession = makeSession({
      gitBranch: 'feature/mobile',
      gitStatus: 'unpushed',
      gitCommit: 'deadbee',
      worktreeName: 'epic-pa-309',
    });
    expect(resolveSessionGitContext(mobileSession, undefined)).toEqual({
      projectName: 'pocketagent',
      worktreeName: 'epic-pa-309',
      gitBranch: 'feature/mobile',
      gitStatus: 'unpushed',
      gitCommit: 'deadbee',
    });

    // 6. Older backend without optional git fields gracefully returns null.
    expect(resolveSessionGitContext(makeSession(), undefined)).toBeNull();
  });

  it('preserves REST-fetched git fields across WS attached/status frames that omit them', () => {
    const restInfo = makeSession({
      gitBranch: 'main',
      gitStatus: 'dirty',
      gitCommit: '1234567',
      worktreeName: null,
    });
    const wsInfo = makeSession({ busy: true });

    const merged = mergeSessionGitMeta(restInfo, wsInfo);
    expect(merged.busy).toBe(true);
    expect(merged.gitBranch).toBe('main');
    expect(merged.gitStatus).toBe('dirty');
    expect(merged.gitCommit).toBe('1234567');
    expect(merged.worktreeName).toBeNull();

    // Switching to another session never leaks previous git metadata.
    const otherSession = makeSession({ id: 'sess-2', cwd: '/tmp/other' });
    expect(mergeSessionGitMeta(restInfo, otherSession).gitBranch).toBeUndefined();
  });

  it('formats git tooltip with project, worktree, branch, commit, status, and full workspaceLabel', () => {
    const session = makeSession();
    const tooltip = formatSessionGitTooltip(session, {
      projectName: 'pocketagent',
      worktreeName: 'epic-pa-309',
      gitBranch: 'epic/pa-309',
      gitStatus: 'dirty',
      gitCommit: 'abc1234999',
    });
    expect(tooltip).toBe(
      'pocketagent / epic-pa-309 · epic/pa-309 · abc1234 · Uncommitted changes · pocketagent/.worktrees/epic-pa-309',
    );
  });

  it('renders custom Claude provider and unknown agent inline tags beside the mascot icon', () => {
    const customSession = makeSession({
      agent: 'custom-claude:deepseek-1',
      agentDisplayName: 'Claude (DeepSeek)',
    });
    const customHtml = renderToStaticMarkup(
      <SessionHeaderSubtitle session={customSession} git={null} modelLabel="deepseek-reasoner" />,
    );
    expect(customHtml).toContain('agent-mascot--claude');
    expect(customHtml).toContain('title="Claude (DeepSeek)"');
    expect(customHtml).toContain('aria-label="Claude (DeepSeek)"');
    expect(customHtml).toContain('class="topbar-agent-tag"');
    expect(customHtml).toContain('>Claude (DeepSeek)</span>');
    expect(customHtml).toContain('class="agent-chip agent-chip--model"');

    const genericSession = makeSession({
      agent: 'mystery-agent',
      agentDisplayName: 'Mystery Bot',
    });
    const genericHtml = renderToStaticMarkup(
      <SessionHeaderSubtitle session={genericSession} git={null} />,
    );
    expect(genericHtml).toContain('class="topbar-agent-tag"');
    expect(genericHtml).toContain('>Mystery Bot</span>');
  });

  it('does not duplicate worktreeName inside the git pill when it matches gitBranch', () => {
    const session = makeSession();
    const sameNameHtml = renderToStaticMarkup(
      <SessionHeaderSubtitle
        session={session}
        git={{
          projectName: 'pocketagent',
          worktreeName: 'epic-pa-309',
          gitBranch: 'epic-pa-309',
          gitStatus: 'clean',
          gitCommit: 'abc1234',
        }}
      />,
    );
    expect(sameNameHtml).toContain('project-git-badge');
    expect(sameNameHtml).not.toContain('topbar-git-worktree');
    expect(sameNameHtml).toContain('project-git-status--clean');
  });
});

describe('PA-314 AgentPane compact header, single mode picker, and auto-approve note', () => {
  it('renders compact agent icon, git badge with status dot, full workspaceLabel tooltip, model pill, and single mode picker on desktop', () => {
    const worktree = makeProject({
      cwd: '/data/repos/pocketagent/.worktrees/epic-pa-309',
      name: 'epic-pa-309',
      workspaceLabel: 'pocketagent/.worktrees/epic-pa-309',
      gitBranch: 'epic/pa-309',
      gitStatus: 'dirty',
      gitCommit: 'abc1234',
    });
    const projects = [makeProject({ worktrees: [worktree] })];
    const session = makeSession();

    const html = renderToStaticMarkup(
      <AgentPane
        sessionId={session.id}
        initialSession={session}
        initialModes={SAMPLE_MODES}
        projects={projects}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );

    // Compact subtitle: icon + git pill + model pill, without raw path text.
    expect(html).toContain('class="topbar-subtitle"');
    expect(html).toContain('agent-mascot topbar-agent-icon agent-mascot--claude');
    expect(html).toContain('aria-label="Claude Code"');
    expect(html).not.toContain('class="topbar-agent-tag"');
    expect(html).toContain('project-git-badge');
    expect(html).toContain('project-git-status--dirty');
    expect(html).toContain('epic/pa-309');
    expect(html).toContain('topbar-git-worktree');
    expect(html).toContain('epic-pa-309');
    // Full workspaceLabel is in tooltip rather than rendered as plain subtitle text.
    expect(html).toContain(
      'title="pocketagent / epic-pa-309 · epic/pa-309 · abc1234 · Uncommitted changes · pocketagent/.worktrees/epic-pa-309"',
    );
    expect(html).not.toContain('Claude Code · pocketagent/.worktrees/epic-pa-309');
    expect(html).toContain('class="agent-chip agent-chip--model"');
    expect(html).toContain('title="Model: Claude Opus 4.6 (1M context)"');
    expect(html).toContain('<span>Claude Opus 4.6 (1M context)</span>');

    // Single mode picker in .agent-strip; no duplicate .mode-chip in PromptBox.
    expect(html).toContain('class="chip mode-header-chip"');
    expect(html).toContain('<span>Mode: Default</span>');
    expect(html).not.toContain('class="mode-chip');
  });

  it('omits the git badge when embedded (Vault chat) or for non-git sessions while preserving workspaceLabel in tooltip', () => {
    const gitSession = makeSession({
      gitBranch: 'main',
      gitStatus: 'clean',
      gitCommit: '1234567',
    });
    const embeddedHtml = renderToStaticMarkup(
      <AgentPane
        sessionId={gitSession.id}
        initialSession={gitSession}
        embedded
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(embeddedHtml).toContain('agent-pane-topbar--embedded');
    expect(embeddedHtml).not.toContain('project-git-badge');
    expect(embeddedHtml).toContain('class="agent-chip agent-chip--model"');

    const nonGitSession = makeSession({
      cwd: '/data/scratch/notes',
      workspaceLabel: 'scratch/notes',
    });
    const nonGitHtml = renderToStaticMarkup(
      <AgentPane
        sessionId={nonGitSession.id}
        initialSession={nonGitSession}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(nonGitHtml).not.toContain('project-git-badge');
    expect(nonGitHtml).toContain('title="scratch/notes"');
  });

  it('displays the session-wide auto-approve note in the mode picker only when skipPermissionsEnabled is true', () => {
    const withSkip = makeSession({ skipPermissionsEnabled: true });
    const htmlWithSkip = renderToStaticMarkup(
      <AgentPane
        sessionId={withSkip.id}
        initialSession={withSkip}
        initialModes={SAMPLE_MODES}
        initialPickingMode
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(htmlWithSkip).toContain(SKIP_PERMISSIONS_MODE_NOTE);
    // Standing DisclosurePillButton stays present and separate in the topbar.
    expect(htmlWithSkip).toContain('disclosure-pill--danger');
    expect(htmlWithSkip).toContain('Auto-approve');

    const withoutSkip = makeSession({ skipPermissionsEnabled: false });
    const htmlWithoutSkip = renderToStaticMarkup(
      <AgentPane
        sessionId={withoutSkip.id}
        initialSession={withoutSkip}
        initialModes={SAMPLE_MODES}
        initialPickingMode
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(htmlWithoutSkip).not.toContain(SKIP_PERMISSIONS_MODE_NOTE);

    // Also verify the desktop anchored popover path directly.
    const desktopPopoverHtml = renderToStaticMarkup(
      <AgentModePicker
        modes={SAMPLE_MODES}
        currentModeId="default"
        skipPermissionsEnabled
        anchorRect={{ left: 120, bottom: 96, width: 110 }}
        coarsePointer={false}
        onPick={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(desktopPopoverHtml).toContain('mode-popover');
    expect(desktopPopoverHtml).toContain(SKIP_PERMISSIONS_MODE_NOTE);
    expect(desktopPopoverHtml).toContain('Ask before edits and commands');
  });
});

describe('PA-314 TerminalPage compact header subtitle', () => {
  it('renders tinted agent icon and git badge with status dot (and omits model pill and non-git badge)', () => {
    const projects = [
      makeProject({
        cwd: '/data/repos/pocketagent',
        gitBranch: 'master',
        gitStatus: 'unpushed',
        gitCommit: '9988776',
      }),
    ];
    const shellSession = makeSession({
      id: 'term-1',
      title: 'bash · pocketagent',
      agent: 'shell',
      agentDisplayName: 'Shell',
      cwd: '/data/repos/pocketagent',
      workspaceLabel: 'src/pocketagent',
      transport: 'terminal',
      model: null,
    });

    const gitHtml = renderToStaticMarkup(
      <TerminalPage
        sessionId={shellSession.id}
        initialSession={shellSession}
        projects={projects}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(gitHtml).toContain('class="topbar-subtitle"');
    expect(gitHtml).toContain('agent-mascot topbar-agent-icon agent-mascot--shell');
    expect(gitHtml).toContain('aria-label="Shell"');
    expect(gitHtml).toContain('project-git-badge');
    expect(gitHtml).toContain('project-git-status--unpushed');
    expect(gitHtml).toContain('master');
    expect(gitHtml).toContain('src/pocketagent');
    expect(gitHtml).not.toContain('agent-chip--model');
    expect(gitHtml).not.toContain('Shell · src/pocketagent');

    const nonGitShell = makeSession({
      id: 'term-2',
      title: 'bash · tmp',
      agent: 'shell',
      agentDisplayName: 'Shell',
      cwd: '/tmp/scratch',
      workspaceLabel: '/tmp/scratch',
      transport: 'terminal',
      model: null,
    });
    const nonGitHtml = renderToStaticMarkup(
      <TerminalPage
        sessionId={nonGitShell.id}
        initialSession={nonGitShell}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(nonGitHtml).not.toContain('project-git-badge');
    expect(nonGitHtml).toContain('title="/tmp/scratch"');
  });
});
