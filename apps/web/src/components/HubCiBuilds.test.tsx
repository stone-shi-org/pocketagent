import { describe, expect, it, vi } from 'vitest';
import { EMPTY_CI_DOCK } from '../agent/ci-dock.js';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  aggregateHubAgentSummaries,
  type AgentStatusCounts,
  type HubAgentBuildWatch,
  type HubAgentBuildsHostEntry,
  type HubAgentBuildsResponse,
  type HubAgentSummaryHostEntry,
  type MarkHubAgentBuildsSeenRequest,
} from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import type { HostRecord } from '../hosts/host-status.js';
import {
  ciBuildsForHubHost,
  createHubCiBuildsStore,
  shouldPollHubCiBuilds,
} from '../hosts/useHubCiBuilds.js';
import { HubAgentsDashboardContent } from '../pages/HubAgentsDashboardPage.js';
import { AgentLiveDockTile, AgentLivePill } from './AgentLiveDock.js';
import { AgentStatusMiniPanel, AgentStatusPanelBody, AgentStatusSheet } from './AgentStatusMiniPanel.js';
import { HostRail } from './HostRail.js';

const NOW = 1_765_400_120_000;

function makeHubWatch(overrides: Partial<HubAgentBuildWatch> = {}): HubAgentBuildWatch {
  const hostId = overrides.hostId ?? 'dev01';
  const label = overrides.label ?? hostId;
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
    sessionId: 'sess-dev-1',
    conversationId: 'conv-dev-1',
    chatId: null,
    chatTitle: 'PA-261 Hub build watch',
    state: 'failed',
    builds: [
      {
        connectionId: 'ci-bamboo-1',
        kind: 'bamboo',
        ciBaseUrl: 'https://bamboo.example.com',
        buildKey: 'PA-PD-242',
        planKey: 'PA-PD',
        buildNumber: 242,
        state: 'failed',
        ciUrl: 'https://bamboo.example.com/browse/PA-PD-242',
        startedAt: NOW - 72_000,
        finishedAt: NOW - 15_000,
        durationMs: 57_000,
      },
    ],
    primaryBuildKey: 'PA-PD-242',
    primaryCiUrl: 'https://bamboo.example.com/browse/PA-PD-242',
    startedAt: NOW - 72_000,
    finishedAt: NOW - 15_000,
    seenAt: null,
    unseen: true,
    hostId,
    label,
    hostLabel: label,
    chatUrl: `/#/h/${encodeURIComponent(hostId)}/s/sess-dev-1`,
    sources: [{ hostId, watchId: overrides.id ?? 'ciw-1' }],
    ...overrides,
  };
}

function sampleSummaryHosts(): HubAgentSummaryHostEntry[] {
  return [
    {
      hostId: 'dev01',
      label: 'dev01',
      online: true,
      platform: 'linux',
      status: 'ok',
      fetchedAt: NOW - 1_000,
      summary: {
        needYou: 0,
        running: 2,
        unread: 1,
        idle: 1,
        queued: 0,
        byKind: {
          coding: { needYou: 0, running: 1, unread: 1, idle: 1 },
          pocket: { needYou: 0, running: 1, unread: 0 },
        },
        computedAt: NOW - 1_000,
      },
    },
    {
      hostId: 'mac01',
      label: 'mac01',
      online: true,
      platform: 'darwin',
      status: 'ok',
      fetchedAt: NOW - 1_000,
      summary: {
        needYou: 0,
        running: 1,
        unread: 0,
        idle: 0,
        queued: 0,
        byKind: {
          coding: { needYou: 0, running: 1, unread: 0, idle: 0 },
          pocket: { needYou: 0, running: 0, unread: 0 },
        },
        computedAt: NOW - 1_000,
      },
    },
  ];
}

function sampleCiHosts(): HubAgentBuildsHostEntry[] {
  return [
    {
      hostId: 'dev01',
      label: 'dev01',
      online: true,
      status: 'ok',
      itemCount: 1,
      unseenFailedCount: 1,
      unseenCount: 1,
      fetchedAt: NOW - 1_000,
    },
    {
      hostId: 'mac01',
      label: 'mac01',
      online: true,
      status: 'ok',
      itemCount: 1,
      unseenFailedCount: 0,
      unseenCount: 0,
      fetchedAt: NOW - 1_000,
    },
    {
      hostId: 'legacy01',
      label: 'legacy01',
      online: true,
      status: 'unavailable',
      fetchedAt: NOW - 3_000,
    },
    {
      hostId: 'gpu01',
      label: 'gpu01',
      online: false,
      status: 'unreachable',
      fetchedAt: NOW - 20_000,
    },
  ];
}

describe('PA-261: Hub Live Panel, LIVE dock badge, phone AgentStatusSheet, and Agents dashboard Builds card', () => {
  it('renders the Builds section across hosts in Hub Live Panel with host chips, Hub deep links, and degraded host notes', () => {
    const hubData = aggregateHubAgentSummaries(sampleSummaryHosts(), NOW);
    const items: HubAgentBuildWatch[] = [
      makeHubWatch({
        id: 'ciw-dev-fail',
        hostId: 'dev01',
        label: 'dev01',
        hostLabel: 'dev01',
        state: 'failed',
        unseen: true,
        primaryBuildKey: 'PA-PT-88',
        primaryCiUrl: 'https://bamboo.example.com/browse/PA-PT-88',
        branch: 'fix/tmux',
        chatTitle: 'Fix tmux re-adopt race',
        chatUrl: '/#/h/dev01/s/sess-dev-1',
      }),
      makeHubWatch({
        id: 'ciw-mac-run',
        hostId: 'mac01',
        label: 'mac01',
        hostLabel: 'mac01',
        chatKind: 'planner',
        sessionId: null,
        conversationId: null,
        chatId: 'pchat-mac-2',
        state: 'running',
        unseen: false,
        seenAt: null,
        primaryBuildKey: 'IOS-APP-14',
        primaryCiUrl: 'https://bamboo.example.com/browse/IOS-APP-14',
        branch: 'main',
        chatTitle: 'Build iOS release',
        chatUrl: '/#/h/mac01/planner/pchat-mac-2',
        startedAt: NOW - 65_000,
        finishedAt: null,
      }),
    ];

    const html = renderToStaticMarkup(
      <AgentStatusMiniPanel
        mode="hub"
        hubData={hubData}
        standaloneData={null}
        totals={hubData.totals}
        loading={false}
        error={null}
        initialPos={{ x: 20, y: 40 }}
        ciBuilds={items}
        ciBuildsHosts={sampleCiHosts()}
        now={NOW}
        onExpand={vi.fn()}
        onMinimize={vi.fn()}
      />,
    );

    expect(html).toContain('data-panel-mode="hub"');
    expect(html).toContain('agent-status-builds');
    expect(html).toContain('data-builds-summary="failed"');
    expect(html).toContain('data-builds-summary="running"');

    // Host chips on both rows + Hub-origin `/#/h/<hostId>/...` deep links.
    expect(html).toContain('data-build-host="dev01"');
    expect(html).toContain('data-build-host="mac01"');
    expect(html).toContain('href="/#/h/dev01/s/sess-dev-1"');
    expect(html).toContain('href="/#/h/mac01/planner/pchat-mac-2"');
    expect(html).toContain('PA-PT-88');
    expect(html).toContain('IOS-APP-14');
    expect(html).toContain('ci-build-mark-pip');

    // Degraded hosts report upgrade host / unreachable (never "no builds").
    expect(html).toContain('data-ci-host-id="legacy01"');
    expect(html).toContain('data-ci-host-status="unavailable"');
    expect(html).toContain('>upgrade host<');
    expect(html).toContain('data-ci-host-id="gpu01"');
    expect(html).toContain('data-ci-host-status="unreachable"');
    expect(html).toContain('>unreachable<');
    expect(html.toLowerCase()).not.toContain('no builds');
  });

  it('renders the Builds section in phone AgentStatusSheet (Hub mode) with host chips and degraded statuses even when 0 builds exist', () => {
    const hubData = aggregateHubAgentSummaries(sampleSummaryHosts(), NOW);
    const failWatch = makeHubWatch({
      id: 'ciw-phone-1',
      hostId: 'mac01',
      label: 'mac01',
      hostLabel: 'mac01',
      chatKind: 'planner',
      sessionId: null,
      chatId: 'pchat-9',
      chatUrl: '/#/h/mac01/planner/pchat-9',
      primaryBuildKey: 'PA-PD-99',
      chatTitle: 'Phone build watch test',
    });

    const sheetWithBuilds = renderToStaticMarkup(
      <AgentStatusSheet
        mode="hub"
        hubData={hubData}
        standaloneData={null}
        totals={hubData.totals}
        loading={false}
        error={null}
        ciBuilds={[failWatch]}
        ciBuildsHosts={sampleCiHosts()}
        now={NOW}
        onExpand={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(sheetWithBuilds).toContain('agent-status-sheet');
    expect(sheetWithBuilds).toContain('agent-status-builds');
    expect(sheetWithBuilds).toContain('PA-PD-99');
    expect(sheetWithBuilds).toContain('data-build-host="mac01"');
    expect(sheetWithBuilds).toContain('href="/#/h/mac01/planner/pchat-9"');
    expect(sheetWithBuilds).toContain('upgrade host');
    expect(sheetWithBuilds).toContain('unreachable');

    // When items is empty but a host is unavailable/unreachable, the sheet still
    // surfaces degraded hosts and never claims "no builds".
    const sheetDegradedOnly = renderToStaticMarkup(
      <AgentStatusSheet
        mode="hub"
        hubData={hubData}
        standaloneData={null}
        totals={hubData.totals}
        loading={false}
        error={null}
        ciBuilds={[]}
        ciBuildsHosts={sampleCiHosts()}
        now={NOW}
        onExpand={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(sheetDegradedOnly).toContain('agent-status-builds');
    expect(sheetDegradedOnly).toContain('upgrade host');
    expect(sheetDegradedOnly).toContain('unreachable');
    expect(sheetDegradedOnly.toLowerCase()).not.toContain('no builds');
  });

  it('renders the ▼ badge on Hub HostRail LIVE dock tile and phone LIVE pill while any build failed and is unseen', () => {
    const emptyCounts: AgentStatusCounts = {
      needYou: 0,
      running: 0,
      unread: 0,
      idle: 0,
      queued: 0,
    };
    const host = {
      endpoint: hostEndpoint('dev01', '/h/dev01'),
      label: 'dev01',
      reportedName: 'dev01',
      status: 'online',
      compatibility: null,
      message: null,
      runningSessions: 0,
      version: '1.9.0',
      aliases: [],
      isDefault: false,
      canRemove: true,
      hubBound: true,
      hubHostId: 'dev01',
      hubBaseUrl: 'http://127.0.0.1:8787',
      drift: null,
      capabilities: null,
    } as unknown as HostRecord;

    const railWithFail = renderToStaticMarkup(
      <HostRail
        hosts={[host]}
        selectedHostId={null}
        onSelectAll={vi.fn()}
        onSelect={vi.fn()}
        onAdd={vi.fn()}
        canManage={false}
        hub={{ active: true, onSelect: vi.fn() }}
        liveDock={{
          totals: emptyCounts,
          ciDock: { ...EMPTY_CI_DOCK, unseenFailed: 2 },
          onRestore: vi.fn(),
        }}
      />,
    );
    expect(railWithFail).toContain('agent-live-ci-chip--failed');
    expect(railWithFail).toContain('data-ci-unseen-failed="2"');
    expect(railWithFail).toContain('data-ci-state="failed"');
    expect(railWithFail).toContain('2 failed CI builds');

    const tileSeen = renderToStaticMarkup(
      <AgentLiveDockTile totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, unseenFailed: 0 }} onRestore={vi.fn()} />,
    );
    expect(tileSeen).not.toContain('agent-live-ci-chip--failed');
    expect(tileSeen).toContain('data-live-state="empty"');

    const phonePillWithFail = renderToStaticMarkup(
      <AgentLivePill totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, unseenFailed: 1 }} variant="phone" onClick={vi.fn()} />,
    );
    expect(phonePillWithFail).toContain('data-live-variant="phone"');
    expect(phonePillWithFail).toContain('data-ci-unseen-failed="1"');
    expect(phonePillWithFail).toContain('agent-live-ci-chip--failed');
  });

  it('renders the Builds card on Hub Agents dashboard (#/hub/agents) with host chips, deep links, and unavailable/unreachable statuses (never "no builds")', () => {
    const summaryData = aggregateHubAgentSummaries(sampleSummaryHosts(), NOW);
    const ciData: HubAgentBuildsResponse = {
      items: [
        makeHubWatch({
          id: 'ciw-dash-1',
          hostId: 'dev01',
          label: 'Dev Box',
          hostLabel: 'Dev Box',
          primaryBuildKey: 'PA-PD-300',
          branch: 'epic/pa-257',
          chatTitle: 'Hub CI aggregation',
          state: 'failed',
          unseen: true,
          chatUrl: '/#/h/dev01/s/sess-dev-1',
        }),
        makeHubWatch({
          id: 'ciw-dash-2',
          hostId: 'mac01',
          label: 'Mac Mini',
          hostLabel: 'Mac Mini',
          chatKind: 'planner',
          sessionId: null,
          chatId: 'pchat-mac-1',
          primaryBuildKey: 'IOS-APP-22',
          branch: 'main',
          chatTitle: 'Sign release archive',
          state: 'passed',
          unseen: false,
          seenAt: NOW - 5_000,
          chatUrl: '/#/h/mac01/planner/pchat-mac-1',
        }),
      ],
      unseenFailedCount: 1,
      unseenCount: 1,
      hosts: sampleCiHosts(),
      computedAt: NOW,
    };

    const html = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={summaryData}
        loading={false}
        error={null}
        lastUpdatedAt={NOW}
        now={NOW}
        ciBuildsData={ciData}
        onOpenHostAgents={vi.fn()}
        onOpenBuildChat={vi.fn()}
        onMarkBuildsSeen={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(html).toContain('hub-agents-builds-card');
    expect(html).toContain('<h2>Builds</h2>');
    expect(html).toContain('Mark all seen');
    expect(html).toContain('PA-PD-300');
    expect(html).toContain('IOS-APP-22');
    expect(html).toContain('data-build-host="dev01"');
    expect(html).toContain('Dev Box');
    expect(html).toContain('data-build-host="mac01"');
    expect(html).toContain('Mac Mini');
    expect(html).toContain('href="/#/h/dev01/s/sess-dev-1"');
    expect(html).toContain('href="/#/h/mac01/planner/pchat-mac-1"');
    expect(html).toContain('data-ci-host-id="legacy01"');
    expect(html).toContain('data-ci-host-status="unavailable"');
    expect(html).toContain('upgrade host');
    expect(html).toContain('data-ci-host-id="gpu01"');
    expect(html).toContain('data-ci-host-status="unreachable"');
    expect(html).toContain('unreachable');

    // With 0 items and degraded hosts, MUST NOT display "No recent agent builds"
    const degradedEmptyHtml = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={summaryData}
        loading={false}
        error={null}
        lastUpdatedAt={NOW}
        now={NOW}
        ciBuildsData={{
          items: [],
          unseenFailedCount: 0,
          unseenCount: 0,
          hosts: sampleCiHosts(),
          computedAt: NOW,
        }}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(degradedEmptyHtml).toContain('upgrade host');
    expect(degradedEmptyHtml).toContain('unreachable');
    expect(degradedEmptyHtml).not.toContain('No recent agent builds');

    // Only when every host is ok and items is empty does the empty message render
    const allOkEmptyHtml = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={summaryData}
        loading={false}
        error={null}
        lastUpdatedAt={NOW}
        now={NOW}
        ciBuildsData={{
          items: [],
          unseenFailedCount: 0,
          unseenCount: 0,
          hosts: [
            {
              hostId: 'dev01',
              label: 'dev01',
              online: true,
              status: 'ok',
              itemCount: 0,
              unseenFailedCount: 0,
              unseenCount: 0,
              fetchedAt: NOW,
            },
          ],
          computedAt: NOW,
        }}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(allOkEmptyHtml).toContain('No recent agent builds across connected hosts.');
  });
});

describe('PA-261: createHubCiBuildsStore shared poller & markSeen fan-out', () => {
  it('shares one poller across consumers, pauses when hidden, filters per host, and fans out deduped sources on markSeen', async () => {
    expect(shouldPollHubCiBuilds(true, 'visible')).toBe(true);
    expect(shouldPollHubCiBuilds(true, 'hidden')).toBe(false);
    expect(shouldPollHubCiBuilds(false, 'visible')).toBe(false);

    let visibility = 'visible';
    const visListeners: (() => void)[] = [];
    let fetchCount = 0;
    const seenBodies: MarkHubAgentBuildsSeenRequest[] = [];

    const dedupedWatch = makeHubWatch({
      id: 'ciw-dev-1',
      hostId: 'dev01',
      state: 'failed',
      unseen: true,
      sources: [
        { hostId: 'dev01', watchId: 'ciw-dev-1' },
        { hostId: 'mac01', watchId: 'ciw-mac-1' },
      ],
    });
    const macWatch = makeHubWatch({
      id: 'ciw-mac-2',
      hostId: 'mac01',
      state: 'running',
      unseen: false,
      seenAt: null,
      sources: [{ hostId: 'mac01', watchId: 'ciw-mac-2' }],
    });

    const store = createHubCiBuildsStore({
      fetchBuilds: async () => {
        fetchCount += 1;
        return {
          items: [dedupedWatch, macWatch],
          unseenFailedCount: 1,
          unseenCount: 1,
          hosts: sampleCiHosts(),
          computedAt: NOW,
        };
      },
      postSeen: async (body) => {
        seenBodies.push(body);
        return { ok: true, marked: 2, results: [] };
      },
      defaultPollMs: 60_000,
      getVisibilityState: () => visibility,
      addVisibilityListener: (cb) => {
        visListeners.push(cb);
        return () => {
          const idx = visListeners.indexOf(cb);
          if (idx >= 0) visListeners.splice(idx, 1);
        };
      },
      now: () => NOW,
    });

    const subA = store.subscribe({ enabled: true, listener: vi.fn() });
    const subB = store.subscribe({ enabled: true, listener: vi.fn() });
    expect(store.activeSubscriberCount()).toBe(2);
    expect(store.isPolling()).toBe(true);

    // Flush the single immediate fetch shared by both subscribers.
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchCount).toBe(1);
    expect(store.getSnapshot().unseenFailedCount).toBe(1);
    expect(ciBuildsForHubHost(store.getSnapshot().items, 'dev01').map((w) => w.id)).toEqual([
      'ciw-dev-1',
    ]);
    expect(ciBuildsForHubHost(store.getSnapshot().items, 'mac01').map((w) => w.id)).toEqual([
      'ciw-mac-2',
    ]);

    // Marking seen by watch ID expands all deduped `sources` into explicit items
    // and optimistically drops `unseenFailedCount` to 0 immediately.
    await store.markSeen(['ciw-dev-1']);
    expect(store.getSnapshot().unseenFailedCount).toBe(0);
    expect(store.getSnapshot().unseenCount).toBe(0);
    expect(seenBodies).toEqual([
      {
        items: [
          { hostId: 'dev01', id: 'ciw-dev-1' },
          { hostId: 'mac01', id: 'ciw-mac-1' },
        ],
      },
    ]);

    // Hiding the tab stops polling; becoming visible resumes it.
    visibility = 'hidden';
    for (const cb of [...visListeners]) cb();
    expect(store.isPolling()).toBe(false);

    visibility = 'visible';
    for (const cb of [...visListeners]) cb();
    expect(store.isPolling()).toBe(true);

    subA.unsubscribe();
    subB.unsubscribe();
    expect(store.isPolling()).toBe(false);
    store.dispose();
  });

  it('PA-262: renders "Send failure to agent" ONLY on failed rows in Hub Live Panel and Hub Agents dashboard Builds card', () => {
    const failedWatch = makeHubWatch({
      id: 'ciw-hub-fail',
      hostId: 'dev01',
      label: 'dev01',
      hostLabel: 'dev01',
      state: 'failed',
      unseen: true,
      primaryBuildKey: 'PA-PD-231',
    });
    const passedWatch = makeHubWatch({
      id: 'ciw-hub-pass',
      hostId: 'mac01',
      label: 'mac01',
      hostLabel: 'mac01',
      state: 'passed',
      unseen: false,
      primaryBuildKey: 'PA-PD-241',
    });
    const runningWatch = makeHubWatch({
      id: 'ciw-hub-run',
      hostId: 'dev01',
      label: 'dev01',
      hostLabel: 'dev01',
      state: 'running',
      unseen: false,
      primaryBuildKey: 'PA-PD-242',
    });

    const hubSummary = aggregateHubAgentSummaries(sampleSummaryHosts(), NOW);
    const panelHtml = renderToStaticMarkup(
      <AgentStatusPanelBody
        mode="hub"
        hubData={hubSummary}
        standaloneData={null}
        totals={hubSummary.totals}
        loading={false}
        error={null}
        onExpand={() => {}}
        ciBuilds={[failedWatch, passedWatch, runningWatch]}
        ciBuildsHosts={sampleCiHosts()}
        onSendBuildFailure={() => {}}
        now={NOW}
      />,
    );
    expect(panelHtml.match(/Send failure to agent/g)).toHaveLength(1);
    expect(panelHtml).toContain('data-send-failure-watch-id="ciw-hub-fail"');
    expect(panelHtml).toContain('data-send-failure-host-id="dev01"');
    expect(panelHtml).not.toContain('data-send-failure-watch-id="ciw-hub-pass"');
    expect(panelHtml).not.toContain('data-send-failure-watch-id="ciw-hub-run"');

    const dashHtml = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={hubSummary}
        loading={false}
        error={null}
        lastUpdatedAt={NOW}
        now={NOW}
        onOpenHostAgents={() => {}}
        onRefresh={() => {}}
        ciBuildsData={{
          items: [failedWatch, passedWatch, runningWatch],
          unseenFailedCount: 1,
          unseenCount: 1,
          hosts: sampleCiHosts(),
          computedAt: NOW,
        }}
        onSendBuildFailure={() => {}}
      />,
    );
    expect(dashHtml.match(/Send failure to agent/g)).toHaveLength(1);
    expect(dashHtml).toContain('data-send-failure-watch-id="ciw-hub-fail"');
    expect(dashHtml).not.toContain('data-send-failure-watch-id="ciw-hub-pass"');
    expect(dashHtml).not.toContain('data-send-failure-watch-id="ciw-hub-run"');
  });
});
