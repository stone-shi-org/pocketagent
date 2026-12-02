import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BackgroundTasksDrawer,
  BackgroundTasksPill,
  describeBackgroundTasks,
  formatWakeCountdown,
  summarizeBackgroundCommand,
  type BackgroundTaskItem,
} from './BackgroundTasksBar.js';

describe('summarizeBackgroundCommand', () => {
  it('strips noisy redirects and chained tail from long compound commands', () => {
    const raw =
      'pnpm protocol > /tmp/pa199-m-build.log 2>&1; echo "protocol exit $?"; pnpm typecheck > /tmp/pa199-m-typecheck.log 2>&1; pnpm test';
    expect(summarizeBackgroundCommand(raw)).toBe('pnpm protocol…');
  });

  it('keeps short commands intact', () => {
    expect(summarizeBackgroundCommand('npm run dev')).toBe('npm run dev');
    expect(summarizeBackgroundCommand('Run schedule')).toBe('Run schedule');
  });

  it('clamps long single commands cleanly with an ellipsis', () => {
    const res = summarizeBackgroundCommand('python3 scripts/run_very_long_benchmark_suite.py --iterations 1000', 28);
    expect(res.length).toBeLessThanOrEqual(28);
    expect(res.endsWith('…')).toBe(true);
  });
});

describe('formatWakeCountdown', () => {
  it('formats waking, seconds, minutes, and exact minutes', () => {
    expect(formatWakeCountdown(0)).toBe('waking…');
    expect(formatWakeCountdown(-500)).toBe('waking…');
    expect(formatWakeCountdown(42_000)).toBe('42s');
    expect(formatWakeCountdown(125_000)).toBe('2m 5s');
    expect(formatWakeCountdown(120_000)).toBe('2m');
  });
});

describe('describeBackgroundTasks', () => {
  it('summarizes a single coding-agent command with preview', () => {
    const items: BackgroundTaskItem[] = [
      { kind: 'command', id: 'c1', command: 'pnpm test > /tmp/out.log 2>&1; echo done' },
    ];
    const summary = describeBackgroundTasks(items, 1000);
    expect(summary).toEqual({
      activeCount: 1,
      finishedCount: 0,
      label: '1 background task',
      preview: 'pnpm test…',
    });
  });

  it('summarizes a standalone Pocket Agent wake timer with countdown', () => {
    const items: BackgroundTaskItem[] = [
      { kind: 'wake_timer', id: 't1', dueAt: 46_000, delaySeconds: 60 },
    ];
    const summary = describeBackgroundTasks(items, 1_000);
    expect(summary).toEqual({
      activeCount: 1,
      finishedCount: 0,
      label: 'Wake in 45s',
      preview: null,
    });
  });

  it('summarizes mixed running and finished Pocket Agent subagents', () => {
    const items: BackgroundTaskItem[] = [
      {
        kind: 'subagent_session',
        id: 's1',
        title: 'Fix UI',
        subtitle: 'repo',
        href: '#/s/s1',
        running: true,
        onOpen: () => {},
      },
      {
        kind: 'subagent_chat',
        id: 'p1',
        title: 'Research notes',
        subtitle: 'Pocket Agent · Docs',
        href: '#/planner/p1',
        running: false,
        onOpen: () => {},
      },
    ];
    const summary = describeBackgroundTasks(items, 1000);
    expect(summary.activeCount).toBe(1);
    expect(summary.finishedCount).toBe(1);
    expect(summary.label).toBe('1 running · 1 done');
  });

  it('uses neutral subagent count when all subagents are finished', () => {
    const items: BackgroundTaskItem[] = [
      {
        kind: 'subagent_session',
        id: 's1',
        title: 'Fix UI',
        subtitle: 'repo',
        href: '#/s/s1',
        running: false,
        onOpen: () => {},
      },
    ];
    const summary = describeBackgroundTasks(items, 1000);
    expect(summary.activeCount).toBe(0);
    expect(summary.finishedCount).toBe(1);
    expect(summary.label).toBe('1 subagent');
  });
});

describe('BackgroundTasksPill and BackgroundTasksDrawer', () => {
  it('renders active pill and expanded command drawer with copy and interrupt controls', () => {
    const command = 'pnpm protocol > /tmp/build.log 2>&1; pnpm test';
    const items: BackgroundTaskItem[] = [{ kind: 'command', id: 'cmd-0', command }];

    const pillHtml = renderToStaticMarkup(
      <BackgroundTasksPill items={items} open={false} onToggle={() => {}} drawerId="bg-1" />,
    );
    expect(pillHtml).toContain('bg-tasks-pill--active');
    expect(pillHtml).toContain('1 background task');
    expect(pillHtml).toContain('pnpm protocol…');
    expect(pillHtml).toContain('aria-controls="bg-1"');

    const drawerHtml = renderToStaticMarkup(
      <BackgroundTasksDrawer
        id="bg-1"
        items={items}
        open={true}
        onClose={() => {}}
        busyNote="Session stays busy until finished"
        onInterrupt={() => {}}
      />,
    );
    expect(drawerHtml).toContain('Background tasks · 1 running');
    expect(drawerHtml).toContain('Session stays busy until finished');
    expect(drawerHtml).toContain('Interrupt');
    expect(drawerHtml).toContain('Copy command');
    expect(drawerHtml).toContain('pnpm protocol &gt; /tmp/build.log 2&gt;&amp;1; pnpm test');
  });

  it('renders Pocket Agent wake timer and subagent rows in the same unified drawer', () => {
    const items: BackgroundTaskItem[] = [
      {
        kind: 'wake_timer',
        id: 'timer-1',
        dueAt: Date.now() + 30_000,
        delaySeconds: 60,
        onCancel: () => {},
      },
      {
        kind: 'subagent_session',
        id: 'sub-1',
        title: 'Refactor tests',
        subtitle: 'my-repo',
        href: '#/s/sub-1',
        running: true,
        onOpen: () => {},
        onRemove: () => {},
      },
      {
        kind: 'subagent_chat',
        id: 'sub-2',
        title: 'Draft summary',
        subtitle: 'Pocket Agent · Notes',
        href: '#/planner/sub-2',
        running: false,
        onOpen: () => {},
      },
    ];

    const drawerHtml = renderToStaticMarkup(
      <BackgroundTasksDrawer items={items} open={true} onClose={() => {}} />,
    );
    expect(drawerHtml).toContain('Background tasks · 2 running');
    expect(drawerHtml).toContain('Scheduled 60s check-back timer');
    expect(drawerHtml).toContain('Cancel');
    expect(drawerHtml).toContain('Refactor tests');
    expect(drawerHtml).toContain('Draft summary');
    expect(drawerHtml).toContain('Delete Refactor tests');
  });
});
