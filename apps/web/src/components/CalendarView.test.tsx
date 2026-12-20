import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CALENDAR_VIRTUAL_PATH,
  DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
  type DayPlannerBlock,
} from '@pocketagent/protocol';
import { DEFAULT_HOST } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { locationToHash, parseLocation } from '../hooks/useHashRoute.js';
import { saveCalendarViewPref } from '../notes/calendar-pref.js';
import { registerBuiltInNoteViews } from '../notes/register-views.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';
import { DayPlannerTimeline, layoutDayPlannerBlocks } from './DayPlannerTimeline.js';
import CalendarView from './CalendarView.js';

describe('PA-207: Calendar virtual route, view registry, and Day Planner timeline UI', () => {
  it('parses and formats #/notes/<vaultId>/calendar routes and registers the virtual view without colliding with .md files', () => {
    const parsed = parseLocation('#/notes/vault-42/calendar');
    expect(parsed.hostId).toBeNull();
    expect(parsed.route).toEqual({
      name: 'notes-vault',
      vaultId: 'vault-42',
      notePath: CALENDAR_VIRTUAL_PATH,
    });
    expect(locationToHash(parsed.route, null)).toBe('#/notes/vault-42/calendar');

    const hubParsed = parseLocation('#/h/dev02/notes/vault-42/calendar');
    expect(hubParsed.hostId).toBe('dev02');
    expect(hubParsed.route).toEqual({
      name: 'notes-vault',
      vaultId: 'vault-42',
      notePath: CALENDAR_VIRTUAL_PATH,
    });
    expect(locationToHash(hubParsed.route, 'dev02')).toBe('#/h/dev02/notes/vault-42/calendar');

    registerBuiltInNoteViews();
    const match = defaultNoteViewRegistry.matchVirtualView('calendar');
    expect(match?.id).toBe('calendar');
    expect(match?.label).toBe('Calendar');
    expect(defaultNoteViewRegistry.matchVirtualView('calendar.md')).toBeNull();
    expect(defaultNoteViewRegistry.matchVirtualView('Notes/calendar.md')).toBeNull();
  });

  it('lays out overlapping Day Planner blocks into side-by-side columns', () => {
    const makeBlock = (line: number, start: number, end: number, title: string): DayPlannerBlock => ({
      id: `Daily/2026-12-03.md:${line}`,
      path: 'Daily/2026-12-03.md',
      date: '2026-12-03',
      line,
      startMinutes: start,
      endMinutes: end,
      durationMinutes: end - start,
      hasExplicitEnd: true,
      rawTimeRange: '09:00 - 10:00',
      timeStartCol: 2,
      timeEndCol: 15,
      isTask: true,
      statusChar: ' ',
      completed: false,
      title,
      rawLine: `- [ ] 09:00 - 10:00 ${title}`,
      fileVersion: 'sha-1',
    });

    const positioned = layoutDayPlannerBlocks([
      makeBlock(5, 9 * 60, 10 * 60 + 30, 'Architecture'),
      makeBlock(6, 9 * 60 + 30, 11 * 60, 'Overlap call'),
      makeBlock(7, 14 * 60, 15 * 60, 'Afternoon'),
    ]);

    expect(positioned).toHaveLength(3);
    const arch = positioned.find((p) => p.block.title === 'Architecture')!;
    const overlap = positioned.find((p) => p.block.title === 'Overlap call')!;
    const afternoon = positioned.find((p) => p.block.title === 'Afternoon')!;

    expect(arch.colCount).toBe(2);
    expect(overlap.colCount).toBe(2);
    expect(arch.col).not.toBe(overlap.col);
    expect(afternoon.colCount).toBe(1);
    expect(afternoon.col).toBe(0);
  });

  it('renders DayPlannerTimeline with resize handles on desktop, without drag handles on phone, and checkboxes only on task blocks', () => {
    const eventBlock: DayPlannerBlock = {
      id: 'Daily/2026-12-03.md:5',
      path: 'Daily/2026-12-03.md',
      date: '2026-12-03',
      line: 5,
      startMinutes: 9 * 60,
      endMinutes: 10 * 60 + 30,
      durationMinutes: 90,
      hasExplicitEnd: true,
      rawTimeRange: '09:00 - 10:30',
      timeStartCol: 4,
      timeEndCol: 17,
      isTask: false,
      statusChar: null,
      completed: false,
      title: 'Architecture review',
      rawLine: '-   09:00 - 10:30 Architecture review',
      fileVersion: 'sha-abc',
    };
    const taskBlock: DayPlannerBlock = {
      id: 'Daily/2026-12-03.md:6',
      path: 'Daily/2026-12-03.md',
      date: '2026-12-03',
      line: 6,
      startMinutes: 11 * 60,
      endMinutes: 12 * 60,
      durationMinutes: 60,
      hasExplicitEnd: true,
      rawTimeRange: '11:00 - 12:00',
      timeStartCol: 6,
      timeEndCol: 19,
      isTask: true,
      statusChar: ' ',
      completed: false,
      title: 'Deep focus task',
      rawLine: '- [ ] 11:00 - 12:00 Deep focus task',
      fileVersion: 'sha-abc',
    };

    const eventOnlyHtml = renderToStaticMarkup(
      <DayPlannerTimeline
        columns={[{ date: '2026-12-03' }]}
        blocksByDate={new Map([['2026-12-03', [eventBlock]]])}
        dayPlanner={DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG}
        todayIso="2026-12-03"
        nowMinutes={10 * 60}
        isDesktop={true}
        onMoveOrResizeBlock={vi.fn(async () => undefined)}
        onToggleBlock={vi.fn(async () => undefined)}
        onCreateBlock={vi.fn(async () => undefined)}
      />,
    );
    expect(eventOnlyHtml).toContain('Architecture review');
    expect(eventOnlyHtml).toContain('09:00 - 10:30');
    expect(eventOnlyHtml).toContain('data-resize="bottom"');
    expect(eventOnlyHtml).toContain('dp-now-needle');
    expect(eventOnlyHtml).toContain('data-block-kind="event"');
    // Plain bullet calendar events must not show a task checkbox.
    expect(eventOnlyHtml).not.toContain('dp-block-check');

    const mixedHtml = renderToStaticMarkup(
      <DayPlannerTimeline
        columns={[{ date: '2026-12-03' }]}
        blocksByDate={new Map([['2026-12-03', [eventBlock, taskBlock]]])}
        dayPlanner={DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG}
        todayIso="2026-12-03"
        nowMinutes={10 * 60}
        isDesktop={true}
        onMoveOrResizeBlock={vi.fn(async () => undefined)}
        onToggleBlock={vi.fn(async () => undefined)}
        onCreateBlock={vi.fn(async () => undefined)}
      />,
    );
    expect(mixedHtml).toContain('data-block-kind="event"');
    expect(mixedHtml).toContain('data-block-kind="task"');
    expect(mixedHtml).toContain('aria-label="Check off Deep focus task"');
    expect(mixedHtml).not.toContain('aria-label="Check off Architecture review"');

    const phoneHtml = renderToStaticMarkup(
      <DayPlannerTimeline
        columns={[{ date: '2026-12-03' }]}
        blocksByDate={new Map([['2026-12-03', [eventBlock]]])}
        dayPlanner={DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG}
        todayIso="2026-12-03"
        nowMinutes={10 * 60}
        isDesktop={false}
        onMoveOrResizeBlock={vi.fn(async () => undefined)}
        onToggleBlock={vi.fn(async () => undefined)}
        onCreateBlock={vi.fn(async () => undefined)}
      />,
    );
    expect(phoneHtml).toContain('Architecture review');
    expect(phoneHtml).not.toContain('data-resize="bottom"');
    expect(phoneHtml).not.toContain('dp-block-check');
  });

  it('renders CalendarView toolbar with Month/Day on narrow viewport', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <CalendarView
          vaultId="vault-1"
          vault={null}
          entries={[]}
          vaultConfig={null}
          refreshNonce={0}
          onNavigateNote={vi.fn()}
          onApiError={vi.fn()}
        />
      </HostProvider>,
    );
    expect(html).toContain('Today');
    expect(html).toContain('Month');
    expect(html).toContain('Day');
    expect(html).toContain('Settings');
  });

  it('restores the last selected calendar mode from localStorage on remount', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    try {
      saveCalendarViewPref(DEFAULT_HOST.id, 'vault-persisted', { mode: 'day' });
      const html = renderToStaticMarkup(
        <HostProvider endpoint={DEFAULT_HOST}>
          <CalendarView
            vaultId="vault-persisted"
            vault={null}
            entries={[]}
            vaultConfig={null}
            refreshNonce={0}
            onNavigateNote={vi.fn()}
            onApiError={vi.fn()}
          />
        </HostProvider>,
      );
      expect(html).toContain('data-calendar-mode="day"');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
