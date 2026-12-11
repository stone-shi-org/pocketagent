import { describe, expect, it, vi } from 'vitest';
import { EMPTY_CI_DOCK } from '../agent/ci-dock.js';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentBuildWatch,
  AgentStatusCounts,
  AgentStatusSummary,
  CiBuildState,
  PlannerChat,
  PlannerWorkspace,
  ProjectInfo,
} from '@pocketagent/protocol';
import { DEFAULT_HOST } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import {
  formatCiBuildTime,
  latestBuildForPlannerChat,
  latestBuildForSession,
  safeExternalCiUrl,
  summarizeCiBuilds,
} from '../hosts/useCiBuilds.js';
import { AgentLiveDockTile, AgentLivePill } from './AgentLiveDock.js';
import { AgentStatusPanelBody } from './AgentStatusMiniPanel.js';
import { CiBuildMark } from './CiBuildMark.js';
import { CiBuildFailureBanner } from './CiBuildFailureBanner.js';
import { PocketAgentsSection } from './PocketAgentsSection.js';
import { ProjectList, type ProjectsState } from './ProjectList.js';

const NOW = 1_765_400_120_000;

function makeWatch(overrides: Partial<AgentBuildWatch> = {}): AgentBuildWatch {
  return {
    id: 'ciw-1',
    repoPath: '/repo/pocketagent',
    repoName: 'pocketagent',
    remote: 'origin',
    remoteUrl: 'ssh://git@git.example.com/org/pocketagent.git',
    branch: 'feat/ci-watch',
    sha: 'dd5b45a2a80e0e06e3f5ee960234b77589ea30a1',
    pushedAt: NOW - 80_000,
    chatKind: 'session',
    sessionId: 'sess-1',
    conversationId: 'conv-1',
    chatId: null,
    chatTitle: 'PA-259 CI build watch',
    state: 'running',
    builds: [
      {
        connectionId: 'ci-bamboo-1',
        kind: 'bamboo',
        ciBaseUrl: 'https://bamboo.example.com',
        buildKey: 'PA-PD-242',
        planKey: 'PA-PD',
        buildNumber: 242,
        state: 'running',
        ciUrl: 'https://bamboo.example.com/browse/PA-PD-242',
        startedAt: NOW - 72_000,
        finishedAt: null,
        durationMs: null,
      },
    ],
    primaryBuildKey: 'PA-PD-242',
    primaryCiUrl: 'https://bamboo.example.com/browse/PA-PD-242',
    startedAt: NOW - 72_000,
    finishedAt: null,
    seenAt: null,
    unseen: false,
    ...overrides,
  };
}

const STANDALONE_SUMMARY: AgentStatusSummary = {
  needYou: 1,
  running: 2,
  unread: 1,
  idle: 1,
  queued: 0,
  byKind: {
    coding: { needYou: 1, running: 1, unread: 1, idle: 1 },
    pocket: { needYou: 0, running: 1, unread: 0 },
  },
  computedAt: NOW,
};

describe('PA-259: CiBuildMark & Live Panel Builds section', () => {
  it('renders distinct accessible shapes for every state and places unseen pip off the corner', () => {
    const cases: {
      state: AgentBuildWatch['state'];
      shape: string;
      expectedLabel: string;
      pulsing: boolean;
    }[] = [
      { state: 'passed', shape: 'passed', expectedLabel: 'CI build passed', pulsing: false },
      { state: 'failed', shape: 'failed', expectedLabel: 'CI build failed', pulsing: false },
      { state: 'running', shape: 'running', expectedLabel: 'CI build running', pulsing: true },
      { state: 'queued', shape: 'pending', expectedLabel: 'CI build queued', pulsing: false },
      { state: 'waiting', shape: 'pending', expectedLabel: 'Waiting for CI build', pulsing: false },
      { state: 'cancelled', shape: 'neutral', expectedLabel: 'CI build cancelled', pulsing: false },
      { state: 'no-build', shape: 'neutral', expectedLabel: 'No CI build found', pulsing: false },
    ];

    for (const c of cases) {
      const html = renderToStaticMarkup(<CiBuildMark state={c.state} />);
      expect(html).toContain(`data-ci-state="${c.state}"`);
      expect(html).toContain(`data-ci-shape="${c.shape}"`);
      expect(html).toContain('role="img"');
      expect(html).toContain(`aria-label="${c.expectedLabel}"`);
      expect(html).not.toContain('ci-build-mark-pip');
      if (c.pulsing) expect(html).toContain('is-pulsing');
      else expect(html).not.toContain('is-pulsing');
    }

    // Hollow pending triangle uses fill="none" stroke="currentColor"
    const hollowHtml = renderToStaticMarkup(<CiBuildMark state="queued" />);
    expect(hollowHtml).toContain('fill="none"');
    expect(hollowHtml).toContain('stroke="currentColor"');

    // Unseen renders the corner pip and appends "(unseen)" to the accessible label
    const unseenHtml = renderToStaticMarkup(<CiBuildMark state="failed" unseen />);
    expect(unseenHtml).toContain('ci-build-mark-pip');
    expect(unseenHtml).toContain('data-ci-unseen="true"');
    expect(unseenHtml).toContain('aria-label="CI build failed (unseen)"');
  });

  it('hides the Builds section in AgentStatusPanelBody when there are no build items', () => {
    const html = renderToStaticMarkup(
      <AgentStatusPanelBody
        mode="standalone"
        hubData={null}
        standaloneData={STANDALONE_SUMMARY}
        totals={STANDALONE_SUMMARY}
        loading={false}
        error={null}
        hostLabel="dev01"
        ciBuilds={[]}
        onExpand={vi.fn()}
      />,
    );
    expect(html).not.toContain('agent-status-builds');
    expect(html).not.toContain('Builds');
  });

  it('renders the Builds section with summary strip, build rows, CI external links, and earlier-today collapse', () => {
    const builds: AgentBuildWatch[] = [
      makeWatch({
        id: 'ciw-run',
        state: 'running',
        primaryBuildKey: 'PA-PD-242',
        branch: 'feat/ci-watch',
        chatTitle: 'PA-259 CI build watch',
      }),
      makeWatch({
        id: 'ciw-fail',
        state: 'failed',
        unseen: true,
        primaryBuildKey: 'PA-PT-88',
        primaryCiUrl: 'https://bamboo.example.com/browse/PA-PT-88',
        branch: 'fix/tmux',
        chatTitle: 'Fix tmux re-adopt race',
        finishedAt: NOW - 4 * 60 * 1000,
      }),
      makeWatch({
        id: 'ciw-queued',
        state: 'queued',
        primaryBuildKey: 'PA-PD-243',
        primaryCiUrl: 'javascript:alert(1)', // unsafe URL MUST be rejected
        branch: 'main',
        chatTitle: 'Bump runner image',
      }),
      makeWatch({
        id: 'ciw-pass',
        state: 'passed',
        primaryBuildKey: 'PA-PD-241',
        primaryCiUrl: 'https://bamboo.example.com/browse/PA-PD-241',
        branch: 'master',
        chatTitle: 'Autocomplete dictionary',
        finishedAt: NOW - 22 * 60 * 1000,
      }),
      makeWatch({
        id: 'ciw-older',
        state: 'passed',
        primaryBuildKey: 'PA-PD-240',
        branch: 'master',
        chatTitle: 'Earlier build',
        finishedAt: NOW - 2 * 60 * 60 * 1000,
      }),
    ];

    const html = renderToStaticMarkup(
      <AgentStatusPanelBody
        mode="standalone"
        hubData={null}
        standaloneData={STANDALONE_SUMMARY}
        totals={STANDALONE_SUMMARY}
        loading={false}
        error={null}
        hostLabel="dev01"
        ciBuilds={builds}
        now={NOW}
        onExpand={vi.fn()}
      />,
    );

    expect(html).toContain('agent-status-builds');
    expect(html).toContain('>Builds<');
    // Summary strip shows failed=1, running=1, queued=1
    expect(html).toContain('data-builds-summary="failed"');
    expect(html).toContain('data-builds-summary="running"');
    expect(html).toContain('data-builds-summary="queued"');
    // Row contents: build key, branch, elapsed/finished time, chat title
    expect(html).toContain('PA-PD-242');
    expect(html).toContain('feat/ci-watch');
    expect(html).toContain('1:12');
    expect(html).toContain('PA-259 CI build watch');
    expect(html).toContain('PA-PT-88');
    expect(html).toContain('4m');
    expect(html).toContain('Fix tmux re-adopt race');
    // Valid external CI URL opens in a new tab; unsafe javascript: URL is dropped
    expect(html).toContain('href="https://bamboo.example.com/browse/PA-PT-88"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain('javascript:');
    // 5th item collapsed behind "1 earlier today"
    expect(html).toContain('1 earlier today');
    expect(html).not.toContain('PA-PD-240');
  });

  it('shows failed build marker ▼ on LIVE pill and LIVE dock tile when unseen failed builds exist', () => {
    const emptyCounts: AgentStatusCounts = {
      needYou: 0,
      running: 0,
      unread: 0,
      idle: 0,
      queued: 0,
    };

    const pillNoFail = renderToStaticMarkup(
      <AgentLivePill totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, unseenFailed: 0 }} variant="sidebar" onClick={vi.fn()} />,
    );
    expect(pillNoFail).toContain('data-live-state="empty"');
    expect(pillNoFail).not.toContain('agent-live-ci-chip--failed');

    const pillWithFail = renderToStaticMarkup(
      <AgentLivePill totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, unseenFailed: 2 }} variant="sidebar" onClick={vi.fn()} />,
    );
    expect(pillWithFail).toContain('data-live-state="active"');
    expect(pillWithFail).toContain('data-ci-unseen-failed="2"');
    expect(pillWithFail).toContain('agent-live-ci-chip--failed');
    expect(pillWithFail).toContain('data-ci-state="failed"');
    expect(pillWithFail).toContain('2 failed CI builds');

    const dockWithFail = renderToStaticMarkup(
      <AgentLiveDockTile totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, unseenFailed: 1 }} onRestore={vi.fn()} />,
    );
    expect(dockWithFail).toContain('data-live-state="active"');
    expect(dockWithFail).toContain('data-ci-unseen-failed="1"');
    expect(dockWithFail).toContain('1 failed CI build');
  });

  it('computes pure CI build summary, latest-per-chat lookup, time formatting, and URL sanitization', () => {
    const w1 = makeWatch({ id: 'w1', sessionId: 's1', pushedAt: NOW - 60_000, state: 'passed' });
    const w2 = makeWatch({ id: 'w2', sessionId: 's1', pushedAt: NOW - 10_000, state: 'failed', unseen: true });
    const w3 = makeWatch({
      id: 'w3',
      chatKind: 'planner',
      sessionId: null,
      conversationId: null,
      chatId: 'p1',
      pushedAt: NOW - 5_000,
      state: 'waiting',
    });

    expect(latestBuildForSession([w1, w2, w3], 's1')?.id).toBe('w2');
    expect(latestBuildForPlannerChat([w1, w2, w3], 'p1')?.id).toBe('w3');
    expect(latestBuildForPlannerChat([w1, w2, w3], 'missing')).toBeNull();

    expect(summarizeCiBuilds([w1, w2, w3])).toEqual({
      failed: 1,
      running: 0,
      queued: 1,
      passed: 1,
      cancelled: 0,
      unseenFailed: 1,
      unseenTotal: 1,
    });

    expect(formatCiBuildTime(makeWatch({ state: 'waiting' }), NOW)).toBe('waiting');
    expect(formatCiBuildTime(makeWatch({ state: 'queued' }), NOW)).toBe('queued');
    expect(formatCiBuildTime(makeWatch({ state: 'no-build' }), NOW)).toBe('no build');
    expect(formatCiBuildTime(makeWatch({ state: 'running', startedAt: NOW - 72_000 }), NOW)).toBe('1:12');
    expect(formatCiBuildTime(makeWatch({ state: 'passed', finishedAt: NOW - 4 * 60_000 }), NOW)).toBe('4m');

    expect(safeExternalCiUrl('https://bamboo.example.com/browse/PA-PD-1')).toBe(
      'https://bamboo.example.com/browse/PA-PD-1',
    );
    expect(safeExternalCiUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalCiUrl(null)).toBeNull();
  });

  it('renders a small CI build marker on chat rows in ProjectList and PocketAgentsSection', () => {
    const project = {
      name: 'pocketagent',
      cwd: '/repo/pocketagent',
      chats: [
        {
          id: 'chat-1',
          sessionId: 'sess-1',
          conversationId: 'conv-1',
          title: 'Fix tmux re-adopt race',
          agent: 'claude',
          agentDisplayName: 'Claude Code',
          transport: 'structured',
          status: null,
          live: false,
          updatedAt: NOW,
          messageCount: 3,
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

    const state = {
      projects: [project],
      shells: [],
      host: null,
      hostCompatibility: null,
      error: null,
      refresh: async () => {},
      open: () => {},
    } as unknown as ProjectsState;

    const projectHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <ProjectList
          state={state}
          search=""
          emptyHint="Empty"
          onAddProject={() => {}}
          onCompose={() => {}}
          onApiError={() => {}}
          ciBuilds={[
            makeWatch({
              id: 'ciw-row',
              sessionId: 'sess-1',
              state: 'failed',
              unseen: true,
              primaryBuildKey: 'PA-PT-88',
              branch: 'fix/tmux',
            }),
          ]}
        />
      </HostProvider>,
    );
    expect(projectHtml).toContain('Fix tmux re-adopt race');
    expect(projectHtml).toContain('chat-ci-mark');
    expect(projectHtml).toContain('data-ci-state="failed"');
    expect(projectHtml).toContain('ci-build-mark-pip');

    const workspaces: PlannerWorkspace[] = [
      {
        id: 'ws-1',
        name: 'Release Agent',
        path: '/planner/release',
        isDefault: true,
        createdAt: NOW,
        defaultModelId: null,
        memoryEnabled: false,
        lastConsolidatedAt: null,
        mcpEnabled: false,
        identityPrompt: null,
        liveProvider: 'pipeline',
      },
    ];
    const plannerChats: PlannerChat[] = [
      {
        id: 'pchat-1',
        workspaceId: 'ws-1',
        workspaceName: 'Release Agent',
        title: 'Ship build watch',
        lastModelId: null,
        createdAt: NOW,
        lastActivityAt: NOW,
        skipToolApprovalsEnabled: false,
        busy: false,
        thinkingEnabled: true,
      },
    ];

    const plannerHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <PocketAgentsSection
          workspaces={workspaces}
          chats={plannerChats}
          refresh={async () => {}}
          onOpenChat={() => {}}
          onApiError={() => {}}
          ciBuilds={[
            makeWatch({
              id: 'ciw-planner',
              chatKind: 'planner',
              sessionId: null,
              conversationId: null,
              chatId: 'pchat-1',
              state: 'passed',
              unseen: false,
              primaryBuildKey: 'PA-PD-241',
              branch: 'master',
            }),
          ]}
        />
      </HostProvider>,
    );
    expect(plannerHtml).toContain('Ship build watch');
    expect(plannerHtml).toContain('chat-ci-mark');
    expect(plannerHtml).toContain('data-ci-state="passed"');
  });

  it('PA-262: renders "Send failure to agent" ONLY on failed watch items in the Live Panel and in-chat banner', () => {
    const failedWatch = makeWatch({
      id: 'ciw-fail-btn',
      state: 'failed',
      unseen: true,
      primaryBuildKey: 'PA-PD-231',
      branch: 'feat/pa-262',
    });
    const nonFailedStates: CiBuildState[] = [
      'waiting',
      'queued',
      'running',
      'passed',
      'cancelled',
      'no-build',
    ];
    const nonFailedWatches = nonFailedStates.map((state, idx) =>
      makeWatch({
        id: `ciw-nonfail-${idx}`,
        state,
        unseen: false,
        primaryBuildKey: `PA-OK-${idx}`,
        branch: 'main',
        pushedAt: NOW - (idx + 2) * 60_000,
      }),
    );

    // Live Panel: button appears strictly on the failed watch row (1 button total)
    const panelHtml = renderToStaticMarkup(
      <AgentStatusPanelBody
        mode="standalone"
        hubData={null}
        standaloneData={null}
        totals={null}
        loading={false}
        error={null}
        onExpand={() => {}}
        ciBuilds={[failedWatch, ...nonFailedWatches.slice(0, 3)]}
        onSendBuildFailure={() => {}}
        now={NOW}
      />,
    );
    expect(panelHtml.match(/Send failure to agent/g)).toHaveLength(1);
    expect(panelHtml).toContain('data-send-failure-watch-id="ciw-fail-btn"');
    for (const w of nonFailedWatches.slice(0, 3)) {
      expect(panelHtml).not.toContain(`data-send-failure-watch-id="${w.id}"`);
    }

    // In-chat banner: renders ONLY on failed watch items
    const failedBannerHtml = renderToStaticMarkup(
      <CiBuildFailureBanner watch={failedWatch} onSendFailure={() => {}} />,
    );
    expect(failedBannerHtml).toContain('Send failure to agent');
    expect(failedBannerHtml).toContain('PA-PD-231');
    expect(failedBannerHtml).toContain('feat/pa-262');
    expect(failedBannerHtml).toContain('data-send-failure-watch-id="ciw-fail-btn"');

    // In-chat banner returns empty markup for null and every non-failed state
    expect(
      renderToStaticMarkup(<CiBuildFailureBanner watch={null} onSendFailure={() => {}} />),
    ).toBe('');
    for (const w of nonFailedWatches) {
      expect(
        renderToStaticMarkup(<CiBuildFailureBanner watch={w} onSendFailure={() => {}} />),
        `banner must be hidden for state=${w.state}`,
      ).toBe('');
    }
  });
});
