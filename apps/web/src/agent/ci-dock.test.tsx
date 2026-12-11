import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentBuildWatch, AgentStatusCounts } from '@pocketagent/protocol';
import {
  CI_DOCK_PASSED_TTL_MS,
  EMPTY_CI_DOCK,
  ciDockTotal,
  formatCiDockLabel,
  summarizeCiDock,
} from './ci-dock.js';
import { AgentLiveDockTile, AgentLivePill } from '../components/AgentLiveDock.js';

const NOW = 1_800_000_000_000;

function watch(overrides: Partial<AgentBuildWatch>): AgentBuildWatch {
  return {
    id: 'w',
    repoPath: '/repo/p',
    repoName: 'p',
    remote: 'origin',
    remoteUrl: null,
    branch: 'main',
    sha: 'a'.repeat(40),
    pushedAt: NOW - 120_000,
    chatKind: 'session',
    sessionId: 's1',
    conversationId: null,
    chatId: null,
    chatTitle: 'chat',
    state: 'running',
    builds: [],
    primaryBuildKey: null,
    primaryCiUrl: null,
    startedAt: NOW - 100_000,
    finishedAt: null,
    seenAt: null,
    unseen: false,
    ...overrides,
  };
}

const emptyCounts: AgentStatusCounts = { needYou: 0, running: 0, unread: 0, idle: 0, queued: 0 };

describe('summarizeCiDock', () => {
  it('groups by shape: unseen failures, running, queued+waiting, recent unseen passes', () => {
    const s = summarizeCiDock(
      [
        watch({ id: 'f1', state: 'failed', unseen: true, finishedAt: NOW - 3_600_000 }),
        watch({ id: 'f2', state: 'failed', unseen: false, finishedAt: NOW - 1_000 }),
        watch({ id: 'r1', state: 'running' }),
        watch({ id: 'r2', state: 'running' }),
        watch({ id: 'q1', state: 'queued' }),
        watch({ id: 'q2', state: 'waiting' }),
        watch({ id: 'p1', state: 'passed', unseen: true, finishedAt: NOW - 60_000 }),
        watch({ id: 'c1', state: 'cancelled', unseen: true, finishedAt: NOW - 1_000 }),
        watch({ id: 'n1', state: 'no-build' }),
      ],
      NOW,
    );
    expect(s).toEqual({
      // A failure stays however old, until it is seen.
      unseenFailed: 1,
      running: 2,
      pending: 2,
      recentPassed: 1,
      nextExpiryAt: NOW - 60_000 + CI_DOCK_PASSED_TTL_MS,
    });
    expect(ciDockTotal(s)).toBe(6);
  });

  it('evicts a pass once seen or once it is older than the TTL', () => {
    const items = [
      watch({ id: 'seen', state: 'passed', unseen: false, finishedAt: NOW - 1_000 }),
      watch({ id: 'old', state: 'passed', unseen: true, finishedAt: NOW - CI_DOCK_PASSED_TTL_MS }),
      watch({ id: 'young', state: 'passed', unseen: true, finishedAt: NOW - 5_000 }),
      watch({ id: 'younger', state: 'passed', unseen: true, finishedAt: NOW - 1_000 }),
    ];
    const s = summarizeCiDock(items, NOW);
    expect(s.recentPassed).toBe(2);
    // The earliest expiry is the one to re-render for.
    expect(s.nextExpiryAt).toBe(NOW - 5_000 + CI_DOCK_PASSED_TTL_MS);

    const later = summarizeCiDock(items, NOW - 5_000 + CI_DOCK_PASSED_TTL_MS);
    expect(later.recentPassed).toBe(1);
    expect(later.nextExpiryAt).toBe(NOW - 1_000 + CI_DOCK_PASSED_TTL_MS);

    expect(summarizeCiDock(items, NOW + CI_DOCK_PASSED_TTL_MS)).toEqual(EMPTY_CI_DOCK);
  });

  it('falls back to startedAt / pushedAt when a pass has no finishedAt', () => {
    const s = summarizeCiDock(
      [watch({ state: 'passed', unseen: true, finishedAt: null, startedAt: null, pushedAt: NOW - 1_000 })],
      NOW,
    );
    expect(s.recentPassed).toBe(1);
    expect(s.nextExpiryAt).toBe(NOW - 1_000 + CI_DOCK_PASSED_TTL_MS);
  });

  it('describes the groups for screen readers', () => {
    expect(formatCiDockLabel({ unseenFailed: 1, running: 2, pending: 1, recentPassed: 3, nextExpiryAt: null })).toBe(
      '1 failed CI build, 2 CI builds running, 1 CI build queued, 3 CI builds passed',
    );
    expect(formatCiDockLabel(EMPTY_CI_DOCK)).toBe('');
  });
});

describe('LIVE dock tile & pill CI marks', () => {
  const all = { unseenFailed: 2, running: 1, pending: 3, recentPassed: 1, nextExpiryAt: NOW };

  it('renders one chip per non-empty group in urgency order, counts only above one', () => {
    const html = renderToStaticMarkup(<AgentLiveDockTile totals={emptyCounts} ciDock={all} onRestore={vi.fn()} />);
    const groups = [...html.matchAll(/data-ci-group="(\w+)"/g)].map((m) => m[1]);
    expect(groups).toEqual(['failed', 'running', 'pending', 'passed']);
    const counts = [...html.matchAll(/agent-live-ci-count">(\d+)</g)].map((m) => m[1]);
    expect(counts).toEqual(['2', '3']);
    expect(html).toContain('data-live-state="active"');
    expect(html).toContain('3 CI builds queued');
  });

  it('builds alone make the tile active; nothing makes it empty', () => {
    const running = renderToStaticMarkup(
      <AgentLivePill totals={emptyCounts} ciDock={{ ...EMPTY_CI_DOCK, running: 1 }} variant="phone" onClick={vi.fn()} />,
    );
    expect(running).toContain('data-live-state="active"');
    expect(running).toContain('data-ci-state="running"');

    const none = renderToStaticMarkup(
      <AgentLiveDockTile totals={emptyCounts} ciDock={EMPTY_CI_DOCK} onRestore={vi.fn()} />,
    );
    expect(none).toContain('data-live-state="empty"');
    expect(none).not.toContain('agent-live-ci');
  });
});
