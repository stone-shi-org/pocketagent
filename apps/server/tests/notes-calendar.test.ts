import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMonthCalendarGrid,
  DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
  isoDateToLocalDateParts,
  parseDayPlannerBlocksFromMarkdown,
  resolveCalendarWeekStartDow,
  resolvePeriodicNoteDestination,
  spliceDayPlannerBlockTimeInMarkdown,
  spliceDayPlannerBlockToggleInMarkdown,
  spliceInsertDayPlannerBlockInMarkdown,
  type CalendarRangeResponse,
  type CreateDayPlannerBlockResponse,
  type NoteDocumentResponse,
  type NoteVaultInfo,
  type OpenPeriodicNoteResponse,
  type UpdateDayPlannerBlockResponse,
  type UpdateNoteTaskResponse,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import { NotesCalendarService } from '../src/notes/calendar.js';
import {
  readObsidianCalendarPluginConfig,
  readObsidianDayPlannerConfig,
} from '../src/notes/obsidian-config.js';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures', 'calendar-day-planner');

function loadFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

describe('PA-207: Day Planner v0.35.1 parser, Calendar v1.5.10 grid, and minimal line splicers', () => {
  it('parses all Day Planner v0.35.1 block syntaxes under plannerHeading and ignores fences / other headings', () => {
    const md = loadFixture('daily-note-v0-35-1.md');
    const dpSettings = JSON.parse(loadFixture('day-planner-v0-35-1-data.json')) as Record<string, unknown>;

    const blocks = parseDayPlannerBlocksFromMarkdown(md, {
      date: '2026-12-03',
      path: 'Daily/2026-12-03.md',
      fileVersion: 'sha-test-1',
      settings: {
        ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
        plannerHeading: String(dpSettings.plannerHeading),
        plannerHeadingLevel: Number(dpSettings.plannerHeadingLevel),
        defaultDurationMinutes: Number(dpSettings.defaultDurationMinutes),
      },
    });

    expect(blocks).toHaveLength(5);

    // 1. Completed checkbox
    expect(blocks[0]).toMatchObject({
      startMinutes: 8 * 60,
      endMinutes: 8 * 60 + 30,
      hasExplicitEnd: true,
      isTask: true,
      statusChar: 'x',
      completed: true,
      title: 'Morning coffee',
    });

    // 2. Multi-space bullet `-   09:00 - 10:30 Architecture review [tag:: core] ^blk-arch`
    expect(blocks[1]).toMatchObject({
      startMinutes: 9 * 60,
      endMinutes: 10 * 60 + 30,
      hasExplicitEnd: true,
      isTask: false,
      statusChar: null,
      completed: false,
      rawTimeRange: '09:00 - 10:30',
      title: 'Architecture review',
    });

    // 3. Open checkbox range
    expect(blocks[2]).toMatchObject({
      startMinutes: 11 * 60,
      endMinutes: 12 * 60,
      isTask: true,
      statusChar: ' ',
      completed: false,
      title: 'Deep focus on calendar',
    });

    // 4. Start-only bullet `- 14:00 Quick sync call` uses defaultDurationMinutes (30)
    expect(blocks[3]).toMatchObject({
      startMinutes: 14 * 60,
      endMinutes: 14 * 60 + 30,
      durationMinutes: 30,
      hasExplicitEnd: false,
      rawTimeRange: '14:00',
      isTask: false,
      title: 'Quick sync call',
    });

    // 5. 12-hour dot-separated AM/PM range `3.30pm - 4.15pm`
    expect(blocks[4]).toMatchObject({
      startMinutes: 15 * 60 + 30,
      endMinutes: 16 * 60 + 15,
      durationMinutes: 45,
      hasExplicitEnd: true,
      isTask: true,
      title: 'Design walkthrough',
    });

    // Must not include fenced code block (`13:00`) or `## Notes` (`16:00`).
    expect(blocks.some((b) => b.title.includes('fenced'))).toBe(false);
    expect(blocks.some((b) => b.title.includes('Not under planner'))).toBe(false);
  });

  it('scans entire daily note when plannerHeading is empty and supports extendDurationUntilNext', () => {
    const md = loadFixture('daily-note-v0-35-1.md');
    const blocks = parseDayPlannerBlocksFromMarkdown(md, {
      date: '2026-12-03',
      path: 'Daily/2026-12-03.md',
      fileVersion: 'sha-test-2',
      settings: {
        ...DEFAULT_OBSIDIAN_DAY_PLANNER_CONFIG,
        plannerHeading: '',
        extendDurationUntilNext: true,
      },
    });

    // Includes `- 16:00 Not under planner heading` too (6 blocks total; fence still skipped).
    expect(blocks).toHaveLength(6);
    const syncBlock = blocks.find((b) => b.title === 'Quick sync call')!;
    // Extends from 14:00 until next block at 15:30 (90 min).
    expect(syncBlock.startMinutes).toBe(14 * 60);
    expect(syncBlock.endMinutes).toBe(15 * 60 + 30);
    expect(syncBlock.durationMinutes).toBe(90);
  });

  it('splices ONLY the time substring when moving/resizing, preserving multi-space bullets, metadata, block IDs, and CRLF', () => {
    const lfMd = loadFixture('daily-note-v0-35-1.md');
    const crlfMd = lfMd.replace(/\n/g, '\r\n');
    const blocks = parseDayPlannerBlocksFromMarkdown(crlfMd, {
      date: '2026-12-03',
      path: 'Daily/2026-12-03.md',
      fileVersion: 'sha-crlf',
    });

    const archBlock = blocks.find((b) => b.title === 'Architecture review')!;
    const moved = spliceDayPlannerBlockTimeInMarkdown(crlfMd, {
      line: archBlock.line,
      startMinutes: 10 * 60 + 15,
      endMinutes: 11 * 60 + 45,
      timestampFormat: 'HH:mm',
    });

    expect(moved.changed).toBe(true);
    expect(moved.updatedLine).toBe('-   10:15 - 11:45 Architecture review [tag:: core] ^blk-arch');

    // Every other line & CRLF terminator must be byte-for-byte identical.
    const beforeLines = crlfMd.split('\r\n');
    const afterLines = moved.content.split('\r\n');
    expect(afterLines.length).toBe(beforeLines.length);
    for (let i = 0; i < beforeLines.length; i++) {
      if (i === archBlock.line - 1) {
        expect(afterLines[i]).toBe('-   10:15 - 11:45 Architecture review [tag:: core] ^blk-arch');
      } else {
        expect(afterLines[i]).toBe(beforeLines[i]);
      }
    }

    // Resizing start-only block `- 14:00 Quick sync call` replaces only `14:00`
    const callBlock = blocks.find((b) => b.title === 'Quick sync call')!;
    const resized = spliceDayPlannerBlockTimeInMarkdown(lfMd, {
      line: callBlock.line,
      startMinutes: 14 * 60,
      endMinutes: 15 * 60,
      timestampFormat: 'HH:mm',
    });
    expect(resized.updatedLine).toBe('- 14:00 - 15:00 Quick sync call');
  });

  it('toggles checkbox blocks in place and inserts new blocks under plannerHeading cleanly', () => {
    const md = loadFixture('daily-note-v0-35-1.md');
    const blocks = parseDayPlannerBlocksFromMarkdown(md, {
      date: '2026-12-03',
      path: 'Daily/2026-12-03.md',
      fileVersion: 'sha-toggle',
    });

    const focusBlock = blocks.find((b) => b.title === 'Deep focus on calendar')!;
    const toggled = spliceDayPlannerBlockToggleInMarkdown(md, { line: focusBlock.line });
    expect(toggled.updatedLine).toBe('- [x] 11:00 - 12:00 Deep focus on calendar');
    expect(toggled.statusChar).toBe('x');

    // Insert under existing `## Day planner`
    const inserted = spliceInsertDayPlannerBlockInMarkdown(md, {
      startMinutes: 16 * 60 + 30,
      endMinutes: 17 * 60 + 15,
      title: 'Wrap up',
      settings: {
        plannerHeading: 'Day planner',
        plannerHeadingLevel: 2,
        eventFormatOnCreation: 'task',
        taskStatusOnCreation: ' ',
        timestampFormat: 'HH:mm',
      },
    });
    expect(inserted.lineText).toBe('- [ ] 16:30 - 17:15 Wrap up');
    // Inserted before `## Notes`
    expect(inserted.content.indexOf('- [ ] 16:30 - 17:15 Wrap up')).toBeLessThan(
      inserted.content.indexOf('## Notes'),
    );

    // Insert when planner heading does not exist yet -> appends heading at configured level
    const noHeadingMd = '# 2026-12-04\n\nSome thoughts.\n';
    const createdHeading = spliceInsertDayPlannerBlockInMarkdown(noHeadingMd, {
      startMinutes: 9 * 60,
      endMinutes: 9 * 60 + 30,
      title: 'Standup',
      settings: {
        plannerHeading: 'Day planner',
        plannerHeadingLevel: 2,
        eventFormatOnCreation: 'bullet',
        timestampFormat: 'HH:mm',
      },
    });
    expect(createdHeading.content).toBe(
      '# 2026-12-04\n\nSome thoughts.\n\n## Day planner\n\n- 09:00 - 09:30 Standup\n',
    );
  });

  it('computes Calendar v1.5.10 month grids and weekly note filenames matching Monday vs Sunday weekStart', () => {
    const monDow = resolveCalendarWeekStartDow('monday');
    expect(monDow).toBe(1);
    const dec2026Mon = buildMonthCalendarGrid(2026, 12, monDow);
    // 2026-12-01 is Tuesday, so Monday-start week starts on 2026-11-30 (ISO W49)
    expect(dec2026Mon[0]!.days[0]!.date).toBe('2026-11-30');
    expect(dec2026Mon[0]!.weekNumber).toBe(49);

    const weeklyPathMon = resolvePeriodicNoteDestination(
      'weekly',
      { folder: 'Weekly', format: 'gggg-[W]ww' },
      isoDateToLocalDateParts('2026-11-30'),
      { weekStartDow: monDow },
    );
    expect(weeklyPathMon.ok).toBe(true);
    if (weeklyPathMon.ok) {
      expect(weeklyPathMon.resolved.relPath).toBe('Weekly/2026-W49.md');
    }

    const sunDow = resolveCalendarWeekStartDow('sunday');
    expect(sunDow).toBe(0);
    const dec2026Sun = buildMonthCalendarGrid(2026, 12, sunDow);
    // Sunday-start week starts on 2026-11-29
    expect(dec2026Sun[0]!.days[0]!.date).toBe('2026-11-29');
  });
});

describe('PA-207: Calendar HTTP API, fixture vault integration, templates, and timezone handling', () => {
  const apps: TestApp[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.cleanup();
    }
  });

  async function setupFixtureVault() {
    const t = await createTestApp({ enableNotesSync: false });
    apps.push(t);

    const createRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'new', name: 'CalVault', parentDir: t.workspaceRoot, folderName: 'cal-vault' },
    });
    expect(createRes.statusCode).toBe(201);
    const vault = createRes.json<NoteVaultInfo>();

    // Populate read-only `.obsidian/` configs for Daily Notes, Calendar v1.5.10, and Day Planner v0.35.1
    const obsidianDir = path.join(vault.path, '.obsidian');
    fs.mkdirSync(path.join(obsidianDir, 'plugins', 'calendar'), { recursive: true });
    fs.mkdirSync(path.join(obsidianDir, 'plugins', 'obsidian-day-planner'), { recursive: true });
    fs.writeFileSync(
      path.join(obsidianDir, 'daily-notes.json'),
      JSON.stringify({ folder: 'Daily', format: 'YYYY-MM-DD', template: 'Templates/Daily' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(obsidianDir, 'plugins', 'calendar', 'data.json'),
      loadFixture('calendar-v1-5-10-data.json'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(obsidianDir, 'plugins', 'obsidian-day-planner', 'data.json'),
      loadFixture('day-planner-v0-35-1-data.json'),
      'utf8',
    );

    // Templates
    fs.mkdirSync(path.join(vault.path, 'Templates'), { recursive: true });
    fs.writeFileSync(
      path.join(vault.path, 'Templates', 'Daily.md'),
      '# {{title}}\n\nDate: {{date:YYYY-MM-DD}}\n\n## Day planner\n\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Templates', 'Weekly.md'),
      '# Week {{title}}\n\nGoals for {{date:YYYY-MM-DD}}:\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Templates', 'Monthly.md'),
      '# Month {{title}}\n',
      'utf8',
    );

    // Existing daily note & weekly note & project note with dated tasks
    fs.mkdirSync(path.join(vault.path, 'Daily'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'Weekly'), { recursive: true });
    fs.mkdirSync(path.join(vault.path, 'Projects'), { recursive: true });

    fs.writeFileSync(
      path.join(vault.path, 'Daily', '2026-12-03.md'),
      loadFixture('daily-note-v0-35-1.md'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Weekly', '2026-W49.md'),
      '# Week 2026-W49\n\nWeekly review.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(vault.path, 'Projects', 'Roadmap.md'),
      '# Roadmap\n\n- [ ] Ship calendar view [due:: 2026-12-05] #release\n- [ ] Write docs ⏳ 2026-12-06\n',
      'utf8',
    );

    return { t, vault };
  }

  it('reads read-only plugin configs and renders the same days, weekly notes, blocks, and dated tasks as Obsidian', async () => {
    const { t, vault } = await setupFixtureVault();

    // Direct read-only plugin config verification
    const calCfg = readObsidianCalendarPluginConfig(fs.realpathSync(vault.path));
    expect(calCfg.present).toBe(true);
    expect(calCfg.weekStart).toBe('monday');
    expect(calCfg.weeklyNoteFolder).toBe('Weekly');
    expect(calCfg.weeklyNoteFormat).toBe('gggg-[W]ww');

    const dpCfg = readObsidianDayPlannerConfig(fs.realpathSync(vault.path));
    expect(dpCfg.present).toBe(true);
    expect(dpCfg.plannerHeading).toBe('Day planner');
    expect(dpCfg.plannerHeadingLevel).toBe(2);
    expect(dpCfg.snapStepMinutes).toBe(15);

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/calendar?from=2026-11-30&to=2026-12-06&includeBlocks=true&timeZone=America/Los_Angeles`,
      headers: authHeaders(t.cookie),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<CalendarRangeResponse>();

    expect(body.weekStartDow).toBe(1);
    expect(body.dailyNotes.folder).toBe('Daily');
    expect(body.calendarPlugin.weeklyNoteFolder).toBe('Weekly');
    expect(body.dayPlanner.plannerHeading).toBe('Day planner');
    expect(body.monthlyNote.enabled).toBe(false);
    expect(body.yearlyNote.enabled).toBe(false);
    expect(body.taskDragDateField).toBe('due');

    // Daily note on 2026-12-03 + blocks + dated tasks
    const dec3 = body.days.find((d) => d.date === '2026-12-03')!;
    expect(dec3.dailyNoteExists).toBe(true);
    expect(dec3.dailyNotePath).toBe('Daily/2026-12-03.md');
    expect(dec3.blockCount).toBe(5);
    expect(dec3.taskCount).toBeGreaterThanOrEqual(2);

    // Weekly note W49 detected as existing
    const w49 = body.weeklyNotes.find((w) => w.key === '2026-11-30')!;
    expect(w49.exists).toBe(true);
    expect(w49.path).toBe('Weekly/2026-W49.md');
    expect(w49.weekNumber).toBe(49);

    // Tasks from Projects/Roadmap.md appear on 2026-12-05 (due) and 2026-12-06 (scheduled)
    expect(body.tasks.some((task) => task.text.includes('Ship calendar view') && task.due === '2026-12-05')).toBe(
      true,
    );
    expect(body.tasks.some((task) => task.text.includes('Write docs') && task.scheduled === '2026-12-06')).toBe(
      true,
    );
    expect(body.blocks).toHaveLength(5);
  });

  it('moves, resizes, toggles, and creates Day Planner blocks with baseVersion and minimal splices', async () => {
    const { t, vault } = await setupFixtureVault();
    const dailyPath = path.join(vault.path, 'Daily', '2026-12-03.md');
    const beforeDisk = fs.readFileSync(dailyPath, 'utf8');

    const calRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/calendar?from=2026-12-03&to=2026-12-03&includeBlocks=true`,
      headers: authHeaders(t.cookie),
    });
    const cal = calRes.json<CalendarRangeResponse>();
    const archBlock = cal.blocks.find((b) => b.title === 'Architecture review')!;

    // 1. Move block to 10:00 - 11:30
    const moveRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        path: archBlock.path,
        line: archBlock.line,
        baseVersion: archBlock.fileVersion,
        date: '2026-12-03',
        startMinutes: 10 * 60,
        endMinutes: 11 * 60 + 30,
      },
    });
    expect(moveRes.statusCode).toBe(200);
    const moved = moveRes.json<UpdateDayPlannerBlockResponse>();
    expect(moved.block.startMinutes).toBe(10 * 60);
    expect(moved.block.endMinutes).toBe(11 * 60 + 30);

    // Nothing else in the note changed!
    const afterMoveDisk = fs.readFileSync(dailyPath, 'utf8');
    expect(afterMoveDisk).toBe(beforeDisk.replace('09:00 - 10:30', '10:00 - 11:30'));

    // 2. Stale baseVersion is rejected with 409
    const staleRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        path: archBlock.path,
        line: archBlock.line,
        baseVersion: archBlock.fileVersion, // stale!
        startMinutes: 12 * 60,
        endMinutes: 13 * 60,
      },
    });
    expect(staleRes.statusCode).toBe(409);

    // 3. Check off a checkbox block in place
    const focusBlock = cal.blocks.find((b) => b.title === 'Deep focus on calendar')!;
    const toggleRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        path: focusBlock.path,
        line: focusBlock.line,
        baseVersion: moved.version,
        date: '2026-12-03',
        toggleCompleted: true,
      },
    });
    expect(toggleRes.statusCode).toBe(200);
    const toggled = toggleRes.json<UpdateDayPlannerBlockResponse>();
    expect(toggled.block.completed).toBe(true);
    expect(fs.readFileSync(dailyPath, 'utf8')).toContain('- [x] 11:00 - 12:00 Deep focus on calendar');

    // 4. Drag-create a block on a day with NO daily note yet -> creates note from template + inserts under ## Day planner
    const createRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-04',
        startMinutes: 9 * 60,
        endMinutes: 10 * 60,
        title: 'Sprint planning',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<CreateDayPlannerBlockResponse>();
    expect(created.createdNote).toBe(true);
    expect(created.createdFromTemplate).toBe(true);
    expect(created.path).toBe('Daily/2026-12-04.md');
    expect(created.block.title).toBe('Sprint planning');

    const dec4Disk = fs.readFileSync(path.join(vault.path, 'Daily', '2026-12-04.md'), 'utf8');
    expect(dec4Disk).toContain('# 2026-12-04');
    expect(dec4Disk).toContain('Date: 2026-12-04');
    expect(dec4Disk).toContain('## Day planner');
    expect(dec4Disk).toContain('- [ ] 09:00 - 10:00 Sprint planning');

    // 5. Creating a block on an ALREADY-EXISTING daily note requires a valid baseVersion (409 on missing/null/stale)
    const dec4Before = fs.readFileSync(path.join(vault.path, 'Daily', '2026-12-04.md'), 'utf8');

    const missingVersionRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-04',
        startMinutes: 10 * 60 + 30,
        endMinutes: 11 * 60,
        title: 'Should fail without baseVersion',
      },
    });
    expect(missingVersionRes.statusCode).toBe(409);
    expect(missingVersionRes.json()).toMatchObject({
      error: {
        code: 'version_conflict',
        conflict: { currentVersion: created.version },
      },
    });

    const nullVersionRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-04',
        startMinutes: 10 * 60 + 30,
        endMinutes: 11 * 60,
        title: 'Should fail with null baseVersion',
        baseVersion: null,
      },
    });
    expect(nullVersionRes.statusCode).toBe(409);
    expect(nullVersionRes.json()).toMatchObject({
      error: {
        code: 'version_conflict',
        conflict: { currentVersion: created.version },
      },
    });

    const staleCreateRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-04',
        startMinutes: 10 * 60 + 30,
        endMinutes: 11 * 60,
        title: 'Should fail with stale baseVersion',
        baseVersion: '0000000000000000',
      },
    });
    expect(staleCreateRes.statusCode).toBe(409);
    expect(staleCreateRes.json()).toMatchObject({
      error: {
        code: 'version_conflict',
        conflict: { currentVersion: created.version },
      },
    });
    // Disk remains completely untouched after all 409 rejections
    expect(fs.readFileSync(path.join(vault.path, 'Daily', '2026-12-04.md'), 'utf8')).toBe(dec4Before);

    // Valid baseVersion appends cleanly to the existing daily note
    const appendExistingRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-04',
        startMinutes: 10 * 60 + 30,
        endMinutes: 11 * 60,
        title: 'Code review',
        baseVersion: created.version,
      },
    });
    expect(appendExistingRes.statusCode).toBe(201);
    const appended = appendExistingRes.json<CreateDayPlannerBlockResponse>();
    expect(appended.createdNote).toBe(false);
    expect(appended.block.title).toBe('Code review');
    expect(fs.readFileSync(path.join(vault.path, 'Daily', '2026-12-04.md'), 'utf8')).toContain(
      '- [ ] 10:30 - 11:00 Code review',
    );

    // 6. Hardening: PATCH /calendar/blocks refuses non-daily note paths
    const roadmapDocRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Projects/Roadmap.md')}`,
      headers: authHeaders(t.cookie),
    });
    const roadmapDoc = roadmapDocRes.json<NoteDocumentResponse>();
    const nonDailyPatchRes = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        path: 'Projects/Roadmap.md',
        line: 3,
        baseVersion: roadmapDoc.version,
        toggleCompleted: true,
      },
    });
    expect(nonDailyPatchRes.statusCode).toBe(400);
  });

  it('opens/creates daily, weekly, and opt-in vault.json monthly notes with templates without touching .obsidian/', async () => {
    const { t, vault } = await setupFixtureVault();
    const obsidianCalPath = path.join(vault.path, '.obsidian', 'plugins', 'calendar', 'data.json');
    const obsidianCalBefore = fs.readFileSync(obsidianCalPath, 'utf8');

    // Open existing weekly note W49
    const w49Res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/periodic-note`,
      headers: authHeaders(t.cookie),
      payload: { kind: 'weekly', date: '2026-12-03', createIfMissing: true },
    });
    expect(w49Res.statusCode).toBe(200);
    const w49 = w49Res.json<OpenPeriodicNoteResponse>();
    expect(w49.created).toBe(false);
    expect(w49.path).toBe('Weekly/2026-W49.md');

    // Create missing weekly note W50 from template
    const w50Res = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/periodic-note`,
      headers: authHeaders(t.cookie),
      payload: { kind: 'weekly', date: '2026-12-10', createIfMissing: true },
    });
    expect(w50Res.statusCode).toBe(201);
    const w50 = w50Res.json<OpenPeriodicNoteResponse>();
    expect(w50.created).toBe(true);
    expect(w50.createdFromTemplate).toBe(true);
    expect(w50.path).toBe('Weekly/2026-W50.md');
    expect(fs.readFileSync(path.join(vault.path, 'Weekly', '2026-W50.md'), 'utf8')).toContain(
      '# Week 2026-W50',
    );

    // Monthly note refused by default (off in vault.json)
    const monthlyOffRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/periodic-note`,
      headers: authHeaders(t.cookie),
      payload: { kind: 'monthly', date: '2026-12-03', createIfMissing: true },
    });
    expect(monthlyOffRes.statusCode).toBe(400);

    // Enable monthly note + set taskDragDateField via vault.json config API
    const cfgGet = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
    });
    const cfg = cfgGet.json<VaultConfigResponse>();
    const cfgPatch = await t.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(t.cookie),
      payload: {
        baseVersion: cfg.version,
        patch: {
          calendar: {
            taskDragDateField: 'scheduled',
            monthlyNote: {
              enabled: true,
              format: 'YYYY-MM',
              folder: 'Monthly',
              template: 'Templates/Monthly',
            },
          },
        },
      },
    });
    expect(cfgPatch.statusCode).toBe(200);

    const monthlyOnRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/calendar/periodic-note`,
      headers: authHeaders(t.cookie),
      payload: { kind: 'monthly', date: '2026-12-03', createIfMissing: true },
    });
    expect(monthlyOnRes.statusCode).toBe(201);
    const monthly = monthlyOnRes.json<OpenPeriodicNoteResponse>();
    expect(monthly.path).toBe('Monthly/2026-12.md');
    expect(monthly.createdFromTemplate).toBe(true);
    expect(fs.readFileSync(path.join(vault.path, 'Monthly', '2026-12.md'), 'utf8')).toBe(
      '# Month 2026-12\n',
    );

    // Dragging a task to another day updates its due:: / scheduled:: via task index API
    const calRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/calendar?from=2026-12-01&to=2026-12-10`,
      headers: authHeaders(t.cookie),
    });
    const cal = calRes.json<CalendarRangeResponse>();
    expect(cal.taskDragDateField).toBe('scheduled');
    const roadmapTask = cal.tasks.find((item) => item.text.includes('Ship calendar view'))!;
    const dragRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/tasks/update`,
      headers: authHeaders(t.cookie),
      payload: {
        path: roadmapTask.path,
        line: roadmapTask.line,
        baseVersion: roadmapTask.fileVersion,
        patch: { due: '2026-12-08' },
      },
    });
    expect(dragRes.statusCode).toBe(200);
    const updatedTask = dragRes.json<UpdateNoteTaskResponse>();
    expect(updatedTask.task.due).toBe('2026-12-08');

    const roadmapDocRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Projects/Roadmap.md')}`,
      headers: authHeaders(t.cookie),
    });
    const roadmapDoc = roadmapDocRes.json<NoteDocumentResponse>();
    expect(roadmapDoc.content).toContain('- [ ] Ship calendar view [due:: 2026-12-08] #release');

    // `.obsidian/` must remain strictly untouched
    expect(fs.readFileSync(obsidianCalPath, 'utf8')).toBe(obsidianCalBefore);
  });

  it('uses the browser timezone for midnight boundaries (PA-195 invariant)', async () => {
    const { t, vault } = await setupFixtureVault();
    // Deterministic instant: 2026-12-04T04:30:00Z
    // - America/Los_Angeles (UTC-8): 2026-12-03 20:30 -> today = 2026-12-03
    // - Asia/Tokyo (UTC+9):          2026-12-04 13:30 -> today = 2026-12-04
    const fixedClock = () => new Date('2026-12-04T04:30:00Z');
    const svc = new NotesCalendarService({
      docWorkspaces: t.app.pocket.docWorkspaces,
      notesTasks: t.app.pocket.notesTasks,
      notesVaultConfig: t.app.pocket.notesVaultConfig,
      now: fixedClock,
    });

    const la = await svc.getCalendarRange(vault.id, {
      from: '2026-12-01',
      to: '2026-12-07',
      timeZone: 'America/Los_Angeles',
    });
    expect(la.today).toBe('2026-12-03');

    const tokyo = await svc.getCalendarRange(vault.id, {
      from: '2026-12-01',
      to: '2026-12-07',
      timeZone: 'Asia/Tokyo',
    });
    expect(tokyo.today).toBe('2026-12-04');
  });

  it('defaults new Day Planner blocks to plain bullets without Obsidian config and supports vault.json + per-block format overrides', async () => {
    // 1. Fresh vault with NO `.obsidian/plugins/obsidian-day-planner/data.json`
    const t = await createTestApp({ enableNotesSync: false });
    apps.push(t);
    const createVaultRes = await t.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(t.cookie),
      payload: { mode: 'new', name: 'PlainCalVault', parentDir: t.workspaceRoot, folderName: 'plain-cal' },
    });
    expect(createVaultRes.statusCode).toBe(201);
    const plainVault = createVaultRes.json<NoteVaultInfo>();

    const initialCalRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${plainVault.id}/calendar?from=2026-12-05&to=2026-12-05&includeBlocks=true`,
      headers: authHeaders(t.cookie),
    });
    expect(initialCalRes.statusCode).toBe(200);
    expect(initialCalRes.json<CalendarRangeResponse>().dayPlanner.eventFormatOnCreation).toBe('bullet');

    // Creating a block without explicit format produces a plain bullet (not a `- [ ]` task)
    const bulletCreateRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${plainVault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-05',
        startMinutes: 9 * 60,
        endMinutes: 10 * 60,
        title: 'Team standup',
      },
    });
    expect(bulletCreateRes.statusCode).toBe(201);
    const bulletCreated = bulletCreateRes.json<CreateDayPlannerBlockResponse>();
    expect(bulletCreated.block.isTask).toBe(false);
    expect(bulletCreated.block.rawLine).toBe('- 09:00 - 10:00 Team standup');

    // Per-block `format: 'task'` override creates a checkable task line
    const taskCreateRes = await t.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${plainVault.id}/calendar/blocks`,
      headers: authHeaders(t.cookie),
      payload: {
        date: '2026-12-05',
        startMinutes: 10 * 60,
        endMinutes: 11 * 60,
        title: 'Write release notes',
        format: 'task',
        baseVersion: bulletCreated.version,
      },
    });
    expect(taskCreateRes.statusCode).toBe(201);
    const taskCreated = taskCreateRes.json<CreateDayPlannerBlockResponse>();
    expect(taskCreated.block.isTask).toBe(true);
    expect(taskCreated.block.rawLine).toBe('- [ ] 10:00 - 11:00 Write release notes');

    // Only the task block (not the plain calendar bullet) enters the vault Tasks index
    const tasksRes = await t.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${plainVault.id}/tasks?q=${encodeURIComponent('not done')}`,
      headers: authHeaders(t.cookie),
    });
    expect(tasksRes.statusCode).toBe(200);
    const taskTexts = tasksRes.json<{ tasks: Array<{ text: string }> }>().tasks.map((item) => item.text);
    expect(taskTexts.some((txt) => txt.includes('Write release notes'))).toBe(true);
    expect(taskTexts.some((txt) => txt.includes('Team standup'))).toBe(false);

    // 2. Fixture vault whose `.obsidian/` has `eventFormatOnCreation: 'task'` can be overridden to `'bullet'` via vault.json
    const { t: t2, vault: fixtureVault } = await setupFixtureVault();
    const dpObsidianPath = path.join(fixtureVault.path, '.obsidian', 'plugins', 'obsidian-day-planner', 'data.json');
    const dpObsidianBefore = fs.readFileSync(dpObsidianPath, 'utf8');

    const cfgRes = await t2.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${fixtureVault.id}/config`,
      headers: authHeaders(t2.cookie),
    });
    const cfg = cfgRes.json<VaultConfigResponse>();

    // Reject invalid dayPlannerEventFormat value
    const badPatchRes = await t2.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${fixtureVault.id}/config`,
      headers: authHeaders(t2.cookie),
      payload: {
        baseVersion: cfg.version,
        patch: { calendar: { dayPlannerEventFormat: 'checkbox' } },
      },
    });
    expect(badPatchRes.statusCode).toBe(400);

    // Set vault.json override to 'bullet'
    const patchRes = await t2.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${fixtureVault.id}/config`,
      headers: authHeaders(t2.cookie),
      payload: {
        baseVersion: cfg.version,
        patch: { calendar: { dayPlannerEventFormat: 'bullet' } },
      },
    });
    expect(patchRes.statusCode).toBe(200);

    const overriddenCal = await t2.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${fixtureVault.id}/calendar?from=2026-12-06&to=2026-12-06&includeBlocks=true`,
      headers: authHeaders(t2.cookie),
    });
    expect(overriddenCal.json<CalendarRangeResponse>().dayPlanner.eventFormatOnCreation).toBe('bullet');

    const overriddenCreate = await t2.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${fixtureVault.id}/calendar/blocks`,
      headers: authHeaders(t2.cookie),
      payload: {
        date: '2026-12-06',
        startMinutes: 14 * 60,
        endMinutes: 15 * 60,
        title: '1:1 sync',
      },
    });
    expect(overriddenCreate.statusCode).toBe(201);
    expect(overriddenCreate.json<CreateDayPlannerBlockResponse>().block.isTask).toBe(false);
    expect(overriddenCreate.json<CreateDayPlannerBlockResponse>().block.rawLine).toBe('- 14:00 - 15:00 1:1 sync');

    // `.obsidian/` remains untouched
    expect(fs.readFileSync(dpObsidianPath, 'utf8')).toBe(dpObsidianBefore);
  });
});
