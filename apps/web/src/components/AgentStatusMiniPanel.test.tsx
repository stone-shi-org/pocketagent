import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  aggregateHubAgentSummaries,
  type AgentStatusCounts,
  type AgentStatusSummary,
  type HubAgentSummaryHostEntry,
} from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import {
  AGENT_STATUS_PANEL_FALLBACK_HEIGHT,
  AGENT_STATUS_PANEL_WIDTH,
  clampAgentStatusPanelPos,
  defaultAgentStatusPanelPos,
} from '../agent/agent-status-panel-pref.js';
import type { HostRecord } from '../hosts/host-status.js';
import {
  findPendingApprovalInFleet,
  resolveFirstPendingApproval,
} from '../hosts/pending-approval-link.js';
import { AgentLiveDockTile, AgentLivePill } from './AgentLiveDock.js';
import { AgentStatusMiniPanel, AgentStatusSheet } from './AgentStatusMiniPanel.js';
import { HostRail } from './HostRail.js';

const NOW = 1_750_000_010_000;

function sampleHosts(): HubAgentSummaryHostEntry[] {
  return [
    {
      hostId: 'dev01',
      label: 'dev01',
      online: true,
      platform: 'linux',
      status: 'ok',
      fetchedAt: NOW - 1_000,
      summary: {
        needYou: 1,
        running: 3,
        unread: 2,
        idle: 1,
        queued: 1,
        byKind: {
          coding: { needYou: 1, running: 2, unread: 1, idle: 1 },
          pocket: { needYou: 0, running: 1, unread: 1 },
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
        needYou: 1,
        running: 2,
        unread: 1,
        idle: 0,
        queued: 0,
        byKind: {
          coding: { needYou: 1, running: 1, unread: 0, idle: 0 },
          pocket: { needYou: 0, running: 1, unread: 1 },
        },
        computedAt: NOW - 1_000,
      },
    },
    {
      hostId: 'legacy01',
      label: 'legacy01',
      online: true,
      platform: 'linux',
      status: 'unavailable',
      fetchedAt: NOW - 3_000,
    },
    {
      hostId: 'gpu01',
      label: 'gpu01',
      online: false,
      platform: 'linux',
      status: 'unreachable',
      fetchedAt: NOW - 30_000,
    },
  ];
}

function sampleStandaloneSummary(): AgentStatusSummary {
  return {
    needYou: 2,
    running: 5,
    unread: 3,
    idle: 2,
    queued: 1,
    byKind: {
      coding: { needYou: 1, running: 2, unread: 2, idle: 2 },
      pocket: { needYou: 1, running: 3, unread: 1 },
    },
    computedAt: NOW,
  };
}

function extractDotBuckets(html: string): string[] {
  return [...html.matchAll(/data-dot-bucket="([^"]+)"/g)].map((m) => m[1] ?? '');
}

describe('AgentLiveDockTile & AgentLivePill (PA-252)', () => {
  it('orders dots amber -> blue -> green -> yellow -> queued ring, pulses only amber, and caps at 12 + overflow', () => {
    const counts: AgentStatusCounts = {
      needYou: 2,
      running: 5,
      unread: 3,
      idle: 2,
      queued: 3,
    };
    const html = renderToStaticMarkup(
      <AgentLiveDockTile totals={counts} onRestore={vi.fn()} />,
    );

    expect(html).toContain('data-live-state="active"');
    expect(html).toContain('LIVE');
    expect(html).toContain('+3');
    expect(html).toContain('aria-label="2 need you, 5 running, 3 unread, 2 idle, 3 queued"');
    expect(html).toContain('title="2 need you, 5 running, 3 unread, 2 idle, 3 queued"');

    // First 12 dots in exact canonical priority order.
    expect(extractDotBuckets(html)).toEqual([
      'needYou',
      'needYou',
      'running',
      'running',
      'running',
      'running',
      'running',
      'unread',
      'unread',
      'unread',
      'idle',
      'idle',
    ]);

    // Only amber (`needYou`) carries `is-pulsing`.
    expect(html).toContain('agent-live-dot--needYou is-pulsing');
    expect(html).not.toContain('agent-live-dot--running is-pulsing');
    expect(html).not.toContain('agent-live-dot--unread is-pulsing');
    expect(html).not.toContain('agent-live-dot--idle is-pulsing');
    expect(html).not.toContain('agent-live-dot--queued is-pulsing');
  });

  it('renders hollow queued rings after yellow idle dots when total <= 12', () => {
    const counts: AgentStatusCounts = {
      needYou: 1,
      running: 1,
      unread: 1,
      idle: 1,
      queued: 2,
    };
    const html = renderToStaticMarkup(
      <AgentLiveDockTile totals={counts} onRestore={vi.fn()} />,
    );

    expect(extractDotBuckets(html)).toEqual([
      'needYou',
      'running',
      'unread',
      'idle',
      'queued',
      'queued',
    ]);
    expect(html).toContain('agent-live-dot--queued is-hollow');
    expect(html).not.toContain('agent-live-overflow');
  });

  it('renders grey LIVE with no dots in empty state', () => {
    const zero: AgentStatusCounts = {
      needYou: 0,
      running: 0,
      unread: 0,
      idle: 0,
      queued: 0,
    };
    const tileHtml = renderToStaticMarkup(
      <AgentLiveDockTile totals={zero} onRestore={vi.fn()} />,
    );
    expect(tileHtml).toContain('data-live-state="empty"');
    expect(tileHtml).toContain('is-empty');
    expect(tileHtml).toContain('LIVE');
    expect(tileHtml).toContain('aria-label="No active agents"');
    expect(extractDotBuckets(tileHtml)).toEqual([]);
    expect(tileHtml).not.toContain('agent-live-grid');

    const pillHtml = renderToStaticMarkup(
      <AgentLivePill totals={null} variant="phone" onClick={vi.fn()} />,
    );
    expect(pillHtml).toContain('data-live-state="empty"');
    expect(extractDotBuckets(pillHtml)).toEqual([]);
  });

  it('caps phone header pill at 6 dots then +N overflow and spells counts in tooltip/aria-label', () => {
    const counts: AgentStatusCounts = {
      needYou: 2,
      running: 5,
      unread: 3,
      idle: 2,
      queued: 1,
    };
    const html = renderToStaticMarkup(
      <AgentLivePill totals={counts} variant="phone" onClick={vi.fn()} />,
    );

    expect(html).toContain('data-live-variant="phone"');
    expect(extractDotBuckets(html)).toEqual([
      'needYou',
      'needYou',
      'running',
      'running',
      'running',
      'running',
    ]);
    expect(html).toContain('+7');
    expect(html).toContain('aria-label="2 need you, 5 running, 3 unread, 2 idle, 1 queued"');
    expect(html).toContain('title="2 need you, 5 running, 3 unread, 2 idle, 1 queued"');
  });

  it('places the LIVE dock tile directly under the Hub tile in HostRail', () => {
    const host = {
      endpoint: hostEndpoint('dev01', '/h/dev01'),
      label: 'dev01',
      reportedName: 'dev01',
      status: 'online',
      compatibility: null,
      message: null,
      runningSessions: 1,
      version: '0.1.0',
      aliases: [],
      isDefault: false,
      canRemove: true,
      hubBound: true,
      hubHostId: 'dev01',
      hubBaseUrl: 'http://127.0.0.1:8787',
      drift: null,
      capabilities: null,
    } as unknown as HostRecord;

    const html = renderToStaticMarkup(
      <HostRail
        hosts={[host]}
        selectedHostId={null}
        onSelectAll={vi.fn()}
        onSelect={vi.fn()}
        onAdd={vi.fn()}
        canManage={false}
        hub={{ active: true, onSelect: vi.fn() }}
        liveDock={{
          totals: { needYou: 1, running: 2, unread: 0, idle: 0, queued: 0 },
          onRestore: vi.fn(),
        }}
      />,
    );

    const hubIdx = html.indexOf('host-tile hub');
    const liveIdx = html.indexOf('agent-live-tile');
    const allIdx = html.indexOf('title="All hosts"');
    expect(hubIdx).toBeGreaterThan(-1);
    expect(liveIdx).toBeGreaterThan(hubIdx);
    expect(allIdx).toBeGreaterThan(liveIdx);
  });
});

describe('AgentStatusMiniPanel (Hub vs standalone) & AgentStatusSheet (PA-252)', () => {
  it('renders Hub mode with host count header, five totals, actionable need button, host dot rows, and offline/upgrade states', () => {
    const hubData = aggregateHubAgentSummaries(sampleHosts(), NOW);
    const html = renderToStaticMarkup(
      <AgentStatusMiniPanel
        mode="hub"
        hubData={hubData}
        standaloneData={null}
        totals={hubData.totals}
        loading={false}
        error={null}
        initialPos={{ x: 40, y: 60 }}
        onExpand={vi.fn()}
        onMinimize={vi.fn()}
        onOpenHostAgents={vi.fn()}
        onOpenFirstNeed={vi.fn()}
      />,
    );

    expect(html).toContain('data-panel-mode="hub"');
    expect(html).toContain('Agents · 4 hosts');
    expect(html).toContain('aria-label="Open Agents dashboard"');
    expect(html).toContain('aria-label="Minimize status panel"');
    expect(html).toContain('left:40px;top:60px');

    // Five totals with labels need / run / new / idle / queue (hollow ring on queue).
    expect(html).toContain('>need<');
    expect(html).toContain('>run<');
    expect(html).toContain('>new<');
    expect(html).toContain('>idle<');
    expect(html).toContain('>queue<');
    expect(html).toContain('agent-bucket-dot--queued is-hollow');

    // Actionable need button when needYou > 0.
    expect(html).toContain('<button type="button" role="listitem" class="agent-status-total agent-status-total--needYou is-actionable"');
    expect(html).toContain('aria-label="2 need you — open first pending approval"');

    // Per-host rows with `#/h/<hostId>/agents` deep links, dots, offline, and upgrade host.
    expect(html).toContain('href="#/h/dev01/agents"');
    expect(html).toContain('href="#/h/mac01/agents"');
    expect(html).toContain('href="#/h/gpu01/agents"');
    const devRow = html.match(/data-panel-host-id="dev01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(extractDotBuckets(devRow)).toEqual([
      'needYou',
      'running',
      'running',
      'running',
      'unread',
      'unread',
      'idle',
      'queued',
    ]);
    const gpuRow = html.match(/data-panel-host-id="gpu01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(gpuRow).toContain('>offline<');
    const legacyRow = html.match(/data-panel-host-id="legacy01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(legacyRow).toContain('>upgrade host<');
  });

  it('renders standalone mode split by Coding agents / Pocket Agents / Queued instead of host rows', () => {
    const summary = sampleStandaloneSummary();
    const html = renderToStaticMarkup(
      <AgentStatusMiniPanel
        mode="standalone"
        hubData={null}
        standaloneData={summary}
        totals={summary}
        loading={false}
        error={null}
        hostLabel="dev01"
        initialPos={{ x: 100, y: 120 }}
        onExpand={vi.fn()}
        onMinimize={vi.fn()}
        onOpenStandaloneAgents={vi.fn()}
        onOpenFirstNeed={vi.fn()}
      />,
    );

    expect(html).toContain('data-panel-mode="standalone"');
    expect(html).toContain('Agents · dev01');
    expect(html).toContain('aria-label="Open Agents view"');
    expect(html).toContain('data-kind-row="coding"');
    expect(html).toContain('Coding agents');
    expect(html).toContain('data-kind-row="pocket"');
    expect(html).toContain('Pocket Agents');
    expect(html).toContain('data-kind-row="queued"');
    expect(html).toContain('Queued');
    expect(html).not.toContain('data-panel-host-id');

    const codingRow = html.match(/data-kind-row="coding"[\s\S]*?<\/button>/)?.[0] ?? '';
    expect(extractDotBuckets(codingRow)).toEqual([
      'needYou',
      'running',
      'running',
      'unread',
      'unread',
      'idle',
      'idle',
    ]);
    const queuedRow = html.match(/data-kind-row="queued"[\s\S]*?<\/button>/)?.[0] ?? '';
    expect(extractDotBuckets(queuedRow)).toEqual(['queued']);
  });

  it('renders phone bottom sheet with panel content, dialog role, and Close button (no minimize button)', () => {
    const hubData = aggregateHubAgentSummaries(sampleHosts(), NOW);
    const html = renderToStaticMarkup(
      <AgentStatusSheet
        mode="hub"
        hubData={hubData}
        standaloneData={null}
        totals={hubData.totals}
        loading={false}
        error={null}
        onExpand={vi.fn()}
        onOpenHostAgents={vi.fn()}
        onOpenFirstNeed={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(html).toContain('sheet-backdrop');
    expect(html).toContain('sheet agent-status-sheet');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('Agents · 4 hosts');
    expect(html).toContain('dev01');
    expect(html).toContain('offline');
    expect(html).toContain('Close');
    expect(html).not.toContain('Minimize status panel');
  });
});

describe('panel clamping & pending approval deep-link resolution (PA-252)', () => {
  it('clamps floating mini panel position within viewport bounds', () => {
    const bounds = { width: 1280, height: 800, topInset: 40, margin: 16 };
    const def = defaultAgentStatusPanelPos(bounds);
    expect(def.x).toBe(1280 - AGENT_STATUS_PANEL_WIDTH - 16);
    expect(def.y).toBe(800 - AGENT_STATUS_PANEL_FALLBACK_HEIGHT - 16);

    const clamped = clampAgentStatusPanelPos(
      { x: -500, y: 10 },
      { width: AGENT_STATUS_PANEL_WIDTH, height: AGENT_STATUS_PANEL_FALLBACK_HEIGHT },
      bounds,
    );
    expect(clamped).toEqual({ x: 16, y: 56 });
  });

  it('resolves first pending approval from in-memory fleet first, then falls back to existing host routes', async () => {
    const hosts = [
      {
        endpoint: hostEndpoint('mac01', '/h/mac01'),
        label: 'mac01',
        hubHostId: 'mac01',
        aliases: [],
      },
    ] as unknown as HostRecord[];

    const hubData = aggregateHubAgentSummaries(
      [
        {
          hostId: 'mac01',
          label: 'mac01',
          online: true,
          platform: 'darwin',
          status: 'ok',
          fetchedAt: NOW,
          summary: {
            needYou: 1,
            running: 0,
            unread: 0,
            idle: 0,
            queued: 0,
            byKind: {
              coding: { needYou: 1, running: 0, unread: 0, idle: 0 },
              pocket: { needYou: 0, running: 0, unread: 0 },
            },
            computedAt: NOW,
          },
        },
      ],
      NOW,
    );

    const inMemory = findPendingApprovalInFleet('mac01', {
      stateFor: () =>
        ({
          projects: [
            {
              cwd: '/repo',
              name: 'repo',
              chats: [{ live: true, awaitingApproval: true, sessionId: 'sess-42' }],
              worktrees: [],
            },
          ],
        }) as unknown as ReturnType<Parameters<typeof findPendingApprovalInFleet>[1]['stateFor']>,
      plannerFor: () => ({ workspaces: [], chats: [], docWorkspaces: [], refresh: async () => {} }),
    });
    expect(inMemory).toEqual({
      hostId: 'mac01',
      route: { name: 'terminal', sessionId: 'sess-42' },
    });

    const listSessions = vi.fn(async () => ({
      sessions: [
        {
          id: 'sess-99',
          transport: 'structured' as const,
          agent: 'claude',
          status: 'running' as const,
          pendingApprovalsCount: 1,
        },
      ],
    }));
    const listPlannerChats = vi.fn(async () => ({ chats: [] }));

    const resolved = await resolveFirstPendingApproval({
      hosts,
      hubData,
      standaloneData: null,
      getClient: () =>
        ({
          listSessions,
          listPlannerChats,
        }) as unknown as ReturnType<NonNullable<Parameters<typeof resolveFirstPendingApproval>[0]['getClient']>>,
    });
    expect(resolved).toEqual({
      hostId: 'mac01',
      route: { name: 'terminal', sessionId: 'sess-99' },
    });
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(listPlannerChats).not.toHaveBeenCalled();
  });
});
