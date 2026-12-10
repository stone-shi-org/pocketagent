import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  aggregateHubAgentSummaries,
  type HubAgentSummaryHostEntry,
} from '@pocketagent/protocol';
import {
  AGENT_SUMMARY_BUCKETS,
  formatKindSplit,
  formatUpdatedAgo,
  hostAgentsHash,
  mixBarSegments,
} from '../agent/agent-summary-buckets.js';
import { shouldPollHubAgentSummary } from '../hosts/useHubAgentSummary.js';
import { HubAgentsDashboardContent } from './HubAgentsDashboardPage.js';

const NOW = 1_750_000_010_000;

function sampleHosts(): HubAgentSummaryHostEntry[] {
  return [
    {
      hostId: 'dev01',
      label: 'dev01',
      online: true,
      platform: 'linux',
      status: 'ok',
      fetchedAt: NOW - 2_000,
      summary: {
        needYou: 1,
        running: 3,
        unread: 2,
        idle: 1,
        queued: 2,
        byKind: {
          coding: { needYou: 1, running: 1, unread: 1, idle: 1 },
          pocket: { needYou: 0, running: 2, unread: 1 },
        },
        computedAt: NOW - 2_000,
      },
    },
    {
      hostId: 'mac01',
      label: 'mac01',
      online: true,
      platform: 'darwin',
      status: 'ok',
      fetchedAt: NOW - 2_000,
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
        computedAt: NOW - 2_000,
      },
    },
    {
      hostId: 'legacy01',
      label: 'legacy01',
      online: true,
      platform: 'linux',
      status: 'unavailable',
      fetchedAt: NOW - 4_000,
    },
    {
      hostId: 'gpu01',
      label: 'gpu01',
      online: false,
      platform: 'linux',
      status: 'unreachable',
      fetchedAt: NOW - 60_000,
    },
  ];
}

describe('HubAgentsDashboardContent (PA-251)', () => {
  it('renders fleet totals for all five buckets with text labels and distinct queued hollow-ring styling', () => {
    const data = aggregateHubAgentSummaries(sampleHosts(), NOW - 2_000);
    const html = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={data}
        loading={false}
        error={null}
        lastUpdatedAt={NOW - 2_000}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(html).toContain('Agents across the fleet');
    expect(html).toContain('Live counts from 4 hosts · updated 2s ago · tap a host to open its Agents view');

    // Five top-row KPI tiles with their aggregated totals and explicit text labels.
    expect(html).toMatch(/data-bucket="needYou"[^>]*><div class="hub-agents-kpi-value">2<\/div>/);
    expect(html).toMatch(/data-bucket="running"[^>]*><div class="hub-agents-kpi-value">5<\/div>/);
    expect(html).toMatch(/data-bucket="unread"[^>]*><div class="hub-agents-kpi-value">3<\/div>/);
    expect(html).toMatch(/data-bucket="idle"[^>]*><div class="hub-agents-kpi-value">1<\/div>/);
    expect(html).toMatch(/data-bucket="queued"[^>]*><div class="hub-agents-kpi-value">2<\/div>/);

    for (const bucket of AGENT_SUMMARY_BUCKETS) {
      expect(html).toContain(`<span>${bucket.label}</span>`);
    }

    // Queued uses the hollow grey ring class and never shares the amber needYou dot.
    expect(html).toContain('hub-agents-kpi hub-agents-kpi--queued is-hollow');
    expect(html).toContain('agent-bucket-dot agent-bucket-dot--queued is-hollow');
    expect(html).toContain('agent-mix-seg agent-mix-seg--queued is-hollow');
    expect(html).not.toContain('agent-bucket-dot--needYou is-hollow');
  });

  it('renders per-host rows with platform, stacked mix bar order, greyed zeros, code/PA split and deep links', () => {
    const data = aggregateHubAgentSummaries(sampleHosts(), NOW - 2_000);
    const html = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={data}
        loading={false}
        error={null}
        lastUpdatedAt={NOW - 2_000}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    // Clickable rows target `#/h/<hostId>/agents`.
    expect(html).toContain('href="#/h/dev01/agents"');
    expect(html).toContain('href="#/h/mac01/agents"');
    expect(html).toContain('href="#/h/legacy01/agents"');
    expect(html).toContain('href="#/h/gpu01/agents"');

    // Platform + code / Pocket Agent split.
    expect(html).toContain('>dev01</span><span class="hub-agents-host-platform">linux</span>');
    expect(html).toContain('>mac01</span><span class="hub-agents-host-platform">darwin</span>');
    expect(html).toContain('4 code · 3 PA');
    expect(html).toContain('2 code · 2 PA');

    // Stacked mix bar preserves canonical bucket colour order inside dev01's row.
    const devRowMatch = html.match(/data-host-id="dev01"[\s\S]*?<\/a>/);
    expect(devRowMatch).not.toBeNull();
    const devRow = devRowMatch![0];
    const needIdx = devRow.indexOf('agent-mix-seg--needYou');
    const runIdx = devRow.indexOf('agent-mix-seg--running');
    const unreadIdx = devRow.indexOf('agent-mix-seg--unread');
    const idleIdx = devRow.indexOf('agent-mix-seg--idle');
    const queuedIdx = devRow.indexOf('agent-mix-seg--queued');
    expect(needIdx).toBeGreaterThan(-1);
    expect(needIdx).toBeLessThan(runIdx);
    expect(runIdx).toBeLessThan(unreadIdx);
    expect(unreadIdx).toBeLessThan(idleIdx);
    expect(idleIdx).toBeLessThan(queuedIdx);

    // Zero counts on mac01 (idle=0, queued=0) are explicitly greyed with `is-zero`.
    const macRow = html.match(/data-host-id="mac01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(macRow).toContain('hub-agents-count--idle is-zero');
    expect(macRow).toContain('hub-agents-count--queued is-zero is-hollow');
  });

  it('shows dashes and unreachable / upgrade host (never 0) for offline and unavailable hosts', () => {
    const data = aggregateHubAgentSummaries(sampleHosts(), NOW - 2_000);
    const html = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={data}
        loading={false}
        error={null}
        lastUpdatedAt={NOW - 2_000}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const legacyRow = html.match(/data-host-id="legacy01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(legacyRow).toContain('upgrade host');
    expect(legacyRow.match(/hub-agents-count-num">([^<]+)</g)).toEqual([
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
    ]);
    expect(legacyRow).not.toContain('hub-agents-count-num">0<');

    const gpuRow = html.match(/data-host-id="gpu01"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(gpuRow).toContain('host-dot offline');
    expect(gpuRow).toContain('unreachable');
    expect(gpuRow.match(/hub-agents-count-num">([^<]+)</g)).toEqual([
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
      'hub-agents-count-num">—<',
    ]);
    expect(gpuRow).not.toContain('hub-agents-count-num">0<');
  });

  it('renders phone header when onBack is supplied, and handles loading/empty/error states', () => {
    const data = aggregateHubAgentSummaries([], NOW);
    const phoneEmpty = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={data}
        loading={false}
        error={null}
        lastUpdatedAt={NOW}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(phoneEmpty).toContain('hub-agents-phone');
    expect(phoneEmpty).toContain('aria-label="Back"');
    expect(phoneEmpty).toContain('No enabled hosts are registered on this Hub yet.');

    const loadingHtml = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={null}
        loading={true}
        error={null}
        lastUpdatedAt={null}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(loadingHtml).toContain('Loading…');

    const errorHtml = renderToStaticMarkup(
      <HubAgentsDashboardContent
        data={null}
        loading={false}
        error="Hub unreachable"
        lastUpdatedAt={null}
        now={NOW}
        onOpenHostAgents={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(errorHtml).toContain('Hub unreachable');
    expect(errorHtml).toContain('Retry');
  });
});

describe('agent-summary-buckets and polling gate helpers (PA-251)', () => {
  it('formats coding / Pocket Agent splits cleanly for all combinations', () => {
    const base = { needYou: 0, running: 0, unread: 0, idle: 0, queued: 0, computedAt: NOW };
    expect(
      formatKindSplit({
        ...base,
        byKind: {
          coding: { needYou: 0, running: 1, unread: 0, idle: 0 },
          pocket: { needYou: 0, running: 0, unread: 0 },
        },
      }),
    ).toBe('1 code');
    expect(
      formatKindSplit({
        ...base,
        byKind: {
          coding: { needYou: 0, running: 0, unread: 0, idle: 0 },
          pocket: { needYou: 1, running: 1, unread: 0 },
        },
      }),
    ).toBe('2 PA');
    expect(
      formatKindSplit({
        ...base,
        byKind: {
          coding: { needYou: 0, running: 0, unread: 0, idle: 0 },
          pocket: { needYou: 0, running: 0, unread: 0 },
        },
      }),
    ).toBe('0 active');
  });

  it('computes proportional mix bar segments and freshness / deep-link strings', () => {
    const segs = mixBarSegments({ needYou: 1, running: 2, unread: 0, idle: 1, queued: 1 }, 10);
    expect(segs.map((s) => [s.key, s.pct, s.hollow])).toEqual([
      ['needYou', 10, false],
      ['running', 20, false],
      ['idle', 10, false],
      ['queued', 10, true],
    ]);
    expect(formatUpdatedAgo(NOW - 5_000, NOW)).toBe('updated 5s ago');
    expect(formatUpdatedAgo(NOW - 125_000, NOW)).toBe('updated 2m ago');
    expect(hostAgentsHash('dev 01')).toBe('#/h/dev%2001/agents');
  });

  it('pauses Hub summary polling when disabled or when browser tab is hidden', () => {
    expect(shouldPollHubAgentSummary(true, 'visible')).toBe(true);
    expect(shouldPollHubAgentSummary(true, undefined)).toBe(true);
    expect(shouldPollHubAgentSummary(true, 'hidden')).toBe(false);
    expect(shouldPollHubAgentSummary(false, 'visible')).toBe(false);
  });
});
