import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createNewKanbanBoardMarkdown,
  formatQuickTaskCardBody,
  formatQuickTaskChecklistLine,
  hasKanbanFrontmatter,
  parseKanbanBoard,
  parseTaskLine,
  parseTasksFromMarkdown,
  spliceKanbanAddCard,
  spliceKanbanAddLane,
  spliceKanbanArchiveCard,
  spliceKanbanDeleteCard,
  spliceKanbanDeleteLane,
  spliceKanbanEditCard,
  spliceKanbanMoveCard,
  spliceKanbanRenameLane,
  spliceKanbanReorderLanes,
  spliceKanbanSettings,
  spliceKanbanSettingsJson,
  spliceKanbanToggleCard,
  spliceKanbanToggleLaneCollapse,
  spliceKanbanToggleLaneComplete,
  spliceTaskUnderHeading,
  type NoteCaptureResponse,
  type NoteDocumentResponse,
  type NoteTasksQueryResponse,
  type NoteVaultInfo,
  type VaultConfigResponse,
  type VaultKanbanBoardsResponse,
} from '@pocketagent/protocol';
import { authHeaders, createTestApp, type TestApp } from './helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures', 'kanban-v2-0-51');

function loadFixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function diffChangedLines(before: string, after: string): { removed: string[]; added: string[] } {
  const a = before.split('\n');
  const b = after.split('\n');
  // Compute LCS so only genuinely removed/added lines are counted.
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const removed: string[] = [];
  const added: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      removed.push(a[i]!);
      i++;
    } else {
      added.push(b[j]!);
      j++;
    }
  }
  while (i < a.length) removed.push(a[i++]!);
  while (j < b.length) added.push(b[j++]!);
  return { removed, added };
}

describe('PA-206: Obsidian Kanban v2.0.51 format parser & minimal splicer', () => {
  it('parses both kanban-plugin: basic and kanban-plugin: board fixtures with multi-line cards, Complete marker, Archive, and settings', () => {
    const basicMd = loadFixture('basic-board.md');
    expect(hasKanbanFrontmatter(basicMd)).toBe(true);

    const board = parseKanbanBoard(basicMd);
    expect(board.isKanban).toBe(true);
    expect(board.kanbanPluginValue).toBe('basic');
    expect(board.lanes).toHaveLength(3);

    expect(board.lanes[0]!.title).toBe('Backlog');
    expect(board.lanes[0]!.maxItems).toBe(0);
    expect(board.lanes[0]!.shouldMarkItemsComplete).toBe(false);
    expect(board.lanes[0]!.cards).toHaveLength(2);

    const multiCard = board.lanes[0]!.cards[0]!;
    expect(multiCard.checked).toBe(false);
    expect(multiCard.blockId).toBe('card-spec');
    expect(multiCard.effectiveDue).toBe('2026-12-05');
    expect(multiCard.priority).toBe('high');
    expect(multiCard.tags).toContain('backend');
    expect(multiCard.rawLines).toHaveLength(3);
    expect(multiCard.body).toContain('Capture edge cases for offline sync.');
    expect(multiCard.body).toContain('Verify `baseVersion` conflict flow.');

    // Bare Dataview fields (`due:: 2026-11-01 priority:: medium`)
    const bareCard = board.lanes[0]!.cards[1]!;
    expect(bareCard.effectiveDue).toBe('2026-11-01');
    expect(bareCard.priority).toBe('medium');
    expect(bareCard.tags).toContain('ops');

    // WIP limit & tab-indented continuation & Kanban native `@{date}`
    expect(board.lanes[1]!.title).toBe('In Progress');
    expect(board.lanes[1]!.maxItems).toBe(3);
    expect(board.lanes[1]!.cards[0]!.kanbanDate).toBe('2026-12-10');
    expect(board.lanes[1]!.cards[0]!.effectiveDue).toBe('2026-12-10');
    expect(board.lanes[1]!.cards[0]!.rawLines).toHaveLength(2);
    expect(board.lanes[1]!.cards[0]!.body).toContain('Supports tab-indented continuation lines too.');

    // Complete lane marker
    expect(board.lanes[2]!.title).toBe('Done');
    expect(board.lanes[2]!.shouldMarkItemsComplete).toBe(true);
    expect(board.lanes[2]!.cards[0]!.checked).toBe(true);

    // Archive section
    expect(board.archive).not.toBeNull();
    expect(board.archive!.cards).toHaveLength(1);
    expect(board.archive!.cards[0]!.body).toContain('Old sprint task');

    // Settings block with unknown plugin keys preserved
    expect(board.settingsBlock).not.toBeNull();
    expect(board.settingsBlock!.malformed).toBe(false);
    expect(board.settings['lane-width']).toBe(280);
    expect(board.settings['custom-unknown-key']).toEqual({ nested: true, keep: 'verbatim' });

    // v2.0.51 board fixture
    const v2Md = loadFixture('v2-0-51-board.md');
    const v2Board = parseKanbanBoard(v2Md);
    expect(v2Board.isKanban).toBe(true);
    expect(v2Board.kanbanPluginValue).toBe('board');
    expect(v2Board.lanes.map((l) => l.title)).toEqual(['Todo', 'Doing', 'Done']);
    expect(v2Board.lanes[2]!.shouldMarkItemsComplete).toBe(true);
    expect(v2Board.archive?.cards).toHaveLength(1);
  });

  it('keeps no-op edits strictly byte-identical (including CRLF boards)', () => {
    const basicMd = loadFixture('basic-board.md');
    const crlfMd = basicMd.replace(/\n/g, '\r\n');

    expect(spliceKanbanMoveCard(basicMd, 0, 0, 0, 0)).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanMoveCard(basicMd, 0, 0, 0, 1)).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanReorderLanes(basicMd, 1, 1)).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanSettings(basicMd, {})).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanRenameLane(basicMd, 0, 'Backlog')).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanToggleCard(basicMd, 0, 0, ' ')).toEqual({ content: basicMd, changed: false });
    expect(spliceKanbanMoveCard(crlfMd, 0, 0, 0, 0)).toEqual({ content: crlfMd, changed: false });
  });

  it('moving a multi-line card between lanes changes ONLY the moved card lines (PA-206 AC)', () => {
    const basicMd = loadFixture('basic-board.md');
    const moved = spliceKanbanMoveCard(basicMd, 0, 0, 1, 1);
    expect(moved.changed).toBe(true);

    const diff = diffChangedLines(basicMd, moved.content);
    // Exact 3 lines of the multi-line card removed from Backlog and added to In Progress — zero other lines touched!
    expect(diff.removed).toEqual([
      '- [ ] Design **API contract** with [[Architecture/Specs|Specs]] #backend [due:: 2026-12-05] [priority:: high] ^card-spec',
      '    Capture edge cases for offline sync.',
      '    Verify `baseVersion` conflict flow.',
    ]);
    expect(diff.added).toEqual(diff.removed);

    const reparsed = parseKanbanBoard(moved.content);
    expect(reparsed.lanes[0]!.cards).toHaveLength(1);
    expect(reparsed.lanes[1]!.cards).toHaveLength(2);
    expect(reparsed.lanes[1]!.cards[1]!.blockId).toBe('card-spec');
  });

  it('moving an unchecked card into a Complete lane marks it [x] while changing only its lines', () => {
    const v2Md = loadFixture('v2-0-51-board.md');
    const moved = spliceKanbanMoveCard(v2Md, 0, 1, 2, 1);
    expect(moved.changed).toBe(true);

    const diff = diffChangedLines(v2Md, moved.content);
    expect(diff.removed).toEqual(['- [ ] Triage bug reports']);
    expect(diff.added).toEqual(['- [x] Triage bug reports']);

    const reparsed = parseKanbanBoard(moved.content);
    expect(reparsed.lanes[2]!.cards[1]!.checked).toBe(true);
  });

  it('supports add, edit, toggle, delete, and archive card splices cleanly', () => {
    const basicMd = loadFixture('basic-board.md');

    // Add card
    const added = spliceKanbanAddCard(basicMd, 0, 'New task [due:: 2026-12-20]');
    expect(added.changed).toBe(true);
    expect(diffChangedLines(basicMd, added.content)).toEqual({
      removed: [],
      added: ['- [ ] New task [due:: 2026-12-20]'],
    });

    // Edit multi-line card preserves blockId
    const edited = spliceKanbanEditCard(basicMd, 0, 0, 'Updated title\nSecond line');
    expect(edited.changed).toBe(true);
    const editedBoard = parseKanbanBoard(edited.content);
    expect(editedBoard.lanes[0]!.cards[0]!.blockId).toBe('card-spec');
    expect(editedBoard.lanes[0]!.cards[0]!.body).toBe('Updated title\nSecond line');

    // Toggle check off (single line change)
    const toggled = spliceKanbanToggleCard(basicMd, 0, 1);
    expect(diffChangedLines(basicMd, toggled.content)).toEqual({
      removed: ['- [ ] Overdue audit due:: 2026-11-01 priority:: medium #ops'],
      added: ['- [x] Overdue audit due:: 2026-11-01 priority:: medium #ops'],
    });

    // Delete card
    const deleted = spliceKanbanDeleteCard(basicMd, 0, 1);
    expect(diffChangedLines(basicMd, deleted.content)).toEqual({
      removed: ['- [ ] Overdue audit due:: 2026-11-01 priority:: medium #ops'],
      added: [],
    });

    // Archive card into existing Archive section
    const archived = spliceKanbanArchiveCard(basicMd, 0, 1);
    const archivedBoard = parseKanbanBoard(archived.content);
    expect(archivedBoard.lanes[0]!.cards).toHaveLength(1);
    expect(archivedBoard.archive!.cards).toHaveLength(2);
    expect(archivedBoard.archive!.cards[1]!.body).toContain('Overdue audit');

    // Archive card when board has NO archive section yet creates `***` + `## Archive` before `%% kanban:settings`
    const fresh = createNewKanbanBoardMarkdown();
    const withCard = spliceKanbanAddCard(fresh, 0, 'Finish onboarding').content;
    const archivedFresh = spliceKanbanArchiveCard(withCard, 0, 0);
    expect(archivedFresh.content).toContain('***\n\n## Archive\n\n- [ ] Finish onboarding');
    expect(archivedFresh.content.indexOf('## Archive')).toBeLessThan(
      archivedFresh.content.indexOf('%% kanban:settings'),
    );
    expect(parseKanbanBoard(archivedFresh.content).archive?.cards).toHaveLength(1);
  });

  it('splices lane add/rename/reorder/complete/collapse/delete while preserving unknown settings JSON keys verbatim', () => {
    const basicMd = loadFixture('basic-board.md');
    const unknownSnippet = '"custom-unknown-key":{"nested":true,"keep":"verbatim"}';
    const tagColorsSnippet = '"tag-colors":[{"tagKey":"#backend","color":"rgba(10, 102, 255, 1)"}]';

    // Toggle collapse splices ONLY `list-collapse` in `%% kanban:settings`
    const collapsed = spliceKanbanToggleLaneCollapse(basicMd, 1);
    expect(collapsed.changed).toBe(true);
    expect(collapsed.content).toContain('"list-collapse":[false,true,false]');
    expect(collapsed.content).toContain(unknownSnippet);
    expect(collapsed.content).toContain(tagColorsSnippet);
    expect(collapsed.content).toContain('"lane-width":280');

    // Add lane appends `false` to `list-collapse` and preserves unknown keys
    const addedLane = spliceKanbanAddLane(basicMd, 'Review', { maxItems: 2 });
    const afterAdd = parseKanbanBoard(addedLane.content);
    expect(afterAdd.lanes.map((l) => l.title)).toEqual(['Backlog', 'In Progress', 'Done', 'Review']);
    expect(afterAdd.lanes[3]!.maxItems).toBe(2);
    expect(afterAdd.settings['list-collapse']).toEqual([false, false, false, false]);
    expect(addedLane.content).toContain(unknownSnippet);

    // Rename lane changes only the heading line (preserving WIP limit)
    const renamed = spliceKanbanRenameLane(basicMd, 1, 'Active');
    expect(diffChangedLines(basicMd, renamed.content)).toEqual({
      removed: ['## In Progress (3)'],
      added: ['## Active (3)'],
    });

    // Toggle Complete lane marker
    const markedComplete = spliceKanbanToggleLaneComplete(basicMd, 0);
    expect(parseKanbanBoard(markedComplete.content).lanes[0]!.shouldMarkItemsComplete).toBe(true);
    const unmarked = spliceKanbanToggleLaneComplete(markedComplete.content, 0);
    expect(parseKanbanBoard(unmarked.content).lanes[0]!.shouldMarkItemsComplete).toBe(false);

    // Reorder lanes moves lane section + reorders `list-collapse`
    const reordered = spliceKanbanReorderLanes(collapsed.content, 1, 0);
    const afterReorder = parseKanbanBoard(reordered.content);
    expect(afterReorder.lanes.map((l) => l.title)).toEqual(['In Progress', 'Backlog', 'Done']);
    expect(afterReorder.settings['list-collapse']).toEqual([true, false, false]);
    expect(reordered.content).toContain(unknownSnippet);

    // Delete lane removes section + drops its `list-collapse` slot
    const deletedLane = spliceKanbanDeleteLane(collapsed.content, 1);
    const afterDelete = parseKanbanBoard(deletedLane.content);
    expect(afterDelete.lanes.map((l) => l.title)).toEqual(['Backlog', 'Done']);
    expect(afterDelete.settings['list-collapse']).toEqual([false, false]);
    expect(deletedLane.content).toContain(unknownSnippet);
  });

  it('splices multi-line pretty-printed settings JSON without clobbering unknown keys', () => {
    const raw = JSON.stringify(
      {
        'kanban-plugin': 'board',
        'list-collapse': [false, false],
        'custom-ext': { a: 1, b: [2, 3] },
      },
      null,
      2,
    );
    const next = spliceKanbanSettingsJson(raw, { 'list-collapse': [true, false] });
    expect(JSON.parse(next)).toEqual({
      'kanban-plugin': 'board',
      'list-collapse': [true, false],
      'custom-ext': { a: 1, b: [2, 3] },
    });
    expect(next).toContain('"custom-ext": {\n    "a": 1,');
  });

  it('createNewKanbanBoardMarkdown produces valid Kanban v2.0.51 template with NO PA format stamp', () => {
    const template = createNewKanbanBoardMarkdown();
    expect(template).toContain('kanban-plugin: board');
    expect(template).not.toContain('formatVersion');
    expect(template).not.toContain('pa-');
    expect(template).toContain('**Complete**');
    expect(template).toContain('%% kanban:settings');

    const parsed = parseKanbanBoard(template);
    expect(parsed.isKanban).toBe(true);
    expect(parsed.lanes.map((l) => l.title)).toEqual(['Todo', 'Doing', 'Done']);
    expect(parsed.lanes[2]!.shouldMarkItemsComplete).toBe(true);
  });

  it('parses both bracketed and bare Dataview inline fields in notes-tasks and formats quick task lines', () => {
    const body = formatQuickTaskCardBody({
      text: 'Prepare demo slides #launch',
      due: '2026-12-05',
      priority: 'high',
    });
    expect(body).toBe('Prepare demo slides #launch [due:: 2026-12-05] [priority:: high]');

    const line = formatQuickTaskChecklistLine({
      text: 'Prepare demo slides #launch',
      due: '2026-12-05',
      priority: 'high',
    })[0]!;
    expect(line).toBe('- [ ] Prepare demo slides #launch [due:: 2026-12-05] [priority:: high]');

    const parsedBracketed = parseTaskLine(line, 1);
    expect(parsedBracketed).toMatchObject({
      text: 'Prepare demo slides #launch',
      due: '2026-12-05',
      priority: 'high',
      tags: ['launch'],
    });

    const parsedBare = parseTaskLine(
      '- [ ] Prepare demo slides due:: 2026-12-05 priority:: high',
      1,
    );
    expect(parsedBare).toMatchObject({
      text: 'Prepare demo slides',
      due: '2026-12-05',
      priority: 'high',
    });

    const all = parseTasksFromMarkdown(loadFixture('basic-board.md'));
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(all.find((t) => t.blockId === 'card-spec')).toMatchObject({
      due: '2026-12-05',
      priority: 'high',
    });
    expect(all.find((t) => t.text.includes('Overdue audit'))).toMatchObject({
      due: '2026-11-01',
      priority: 'medium',
    });
  });

  it('splices quick task under an existing or new heading in a daily note cleanly', () => {
    const existing = '# 2026-12-03\n\n## Notes\n\n- Morning standup\n\n## Tasks\n\n- [ ] Existing task\n\n## Journal\n\nGood day.\n';
    const res = spliceTaskUnderHeading(existing, '## Tasks', [
      '- [ ] Follow up with design [due:: 2026-12-05] [priority:: high]',
    ]);
    expect(res.changed).toBe(true);
    expect(diffChangedLines(existing, res.content)).toEqual({
      removed: [],
      added: ['- [ ] Follow up with design [due:: 2026-12-05] [priority:: high]'],
    });
    expect(res.content).toContain('- [ ] Existing task\n- [ ] Follow up with design [due:: 2026-12-05] [priority:: high]\n\n## Journal');

    const withoutHeading = '# 2026-12-03\n\nHello.\n';
    const createdHeading = spliceTaskUnderHeading(withoutHeading, '### Action Items', [
      '- [ ] Book flights [due:: 2026-12-10]',
    ]);
    expect(createdHeading.content).toBe(
      '# 2026-12-03\n\nHello.\n\n### Action Items\n\n- [ ] Book flights [due:: 2026-12-10]\n',
    );
  });
});

describe('PA-206: Server Kanban discovery & Quick Task capture API', () => {
  let testApp: TestApp | null = null;

  afterEach(async () => {
    if (testApp) {
      await testApp.cleanup();
      testApp = null;
    }
  });

  async function createVault(app: TestApp, folderName = 'kanban-vault'): Promise<NoteVaultInfo> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/notes/vaults',
      headers: authHeaders(app.cookie),
      payload: {
        mode: 'new',
        name: 'Kanban Vault',
        parentDir: app.workspaceRoot,
        folderName,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json<NoteVaultInfo>();
  }

  it('discovers Kanban boards, captures a Quick Task into a chosen lane, indexes it, and deduplicates retries (PA-206 AC)', async () => {
    testApp = await createTestApp({ enableNotesSync: false });
    const vault = await createVault(testApp);

    // Seed a real Kanban v2.0.51 board and a normal note
    const boardMd = loadFixture('v2-0-51-board.md');
    await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: authHeaders(testApp.cookie),
      payload: { path: 'Boards/Roadmap.md', content: boardMd },
    });
    await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/note`,
      headers: authHeaders(testApp.cookie),
      payload: { path: 'RegularNote.md', content: '# Not a board\n\nJust notes.\n' },
    });

    // 1. Board discovery finds ONLY the Kanban board with accurate lane metadata
    const boardsRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/kanban/boards`,
      headers: authHeaders(testApp.cookie),
    });
    expect(boardsRes.statusCode).toBe(200);
    const boardsBody = boardsRes.json<VaultKanbanBoardsResponse>();
    expect(boardsBody.boards).toHaveLength(1);
    expect(boardsBody.boards[0]!.path).toBe('Boards/Roadmap.md');
    expect(boardsBody.boards[0]!.lanes.map((l) => l.title)).toEqual(['Todo', 'Doing', 'Done']);
    expect(boardsBody.boards[0]!.lanes[2]!.shouldMarkItemsComplete).toBe(true);

    // 2. Quick task capture into chosen board & lane with captureId
    const capturePayload = {
      captureId: 'quick-task-retry-key-001',
      target: 'task',
      taskDestination: 'board',
      boardPath: 'Boards/Roadmap.md',
      boardLane: 'Doing',
      text: 'Finalize PA-206 Kanban integration',
      due: '2026-12-05',
      priority: 'high',
    };
    const cap1 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: capturePayload,
    });
    expect(cap1.statusCode).toBe(200);
    const cap1Body = cap1.json<NoteCaptureResponse>();
    expect(cap1Body.ok).toBe(true);
    expect(cap1Body.target).toBe('task');
    expect(cap1Body.path).toBe('Boards/Roadmap.md');
    expect(cap1Body.boardLane).toBe('Doing');
    expect(cap1Body.deduplicated).toBeUndefined();

    // Verify ONLY the single task line was added to the Doing lane
    const noteRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Boards/Roadmap.md')}`,
      headers: authHeaders(testApp.cookie),
    });
    const noteDoc = noteRes.json<NoteDocumentResponse>();
    const diff = diffChangedLines(boardMd, noteDoc.content);
    expect(diff).toEqual({
      removed: [],
      added: ['- [ ] Finalize PA-206 Kanban integration [due:: 2026-12-05] [priority:: high]'],
    });
    const parsedAfter = parseKanbanBoard(noteDoc.content);
    expect(parsedAfter.lanes[1]!.cards.map((c) => c.body)).toContain(
      'Finalize PA-206 Kanban integration [due:: 2026-12-05] [priority:: high]',
    );

    // 3. Task immediately appears in the PA-203 SQLite task index!
    const tasksRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/tasks?q=${encodeURIComponent('not done\npriority is high')}`,
      headers: authHeaders(testApp.cookie),
    });
    expect(tasksRes.statusCode).toBe(200);
    const tasksBody = tasksRes.json<NoteTasksQueryResponse>();
    expect(
      tasksBody.tasks.some(
        (t) =>
          t.path === 'Boards/Roadmap.md' &&
          t.text === 'Finalize PA-206 Kanban integration' &&
          t.due === '2026-12-05' &&
          t.priority === 'high',
      ),
    ).toBe(true);

    // 4. Retrying with the exact same captureId is idempotent (no duplicate line!)
    const cap2 = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: capturePayload,
    });
    expect(cap2.statusCode).toBe(200);
    const cap2Body = cap2.json<NoteCaptureResponse>();
    expect(cap2Body.deduplicated).toBe(true);
    expect(cap2Body.version).toBe(cap1Body.version);

    const noteRes2 = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent('Boards/Roadmap.md')}`,
      headers: authHeaders(testApp.cookie),
    });
    expect(noteRes2.json<NoteDocumentResponse>().content).toBe(noteDoc.content);

    // 5. Reusing captureId with different task fields returns 409 capture_id_conflict
    const capConflict = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: { ...capturePayload, text: 'Different task text' },
    });
    expect(capConflict.statusCode).toBe(409);
  });

  it('captures a Quick Task into today\'s daily note under the heading configured in vault.json', async () => {
    testApp = await createTestApp({ enableNotesSync: false });
    const vault = await createVault(testApp, 'daily-task-vault');

    // Configure quickTask.dailyHeading in vault.json via the config API
    const cfgPatchRes = await testApp.app.inject({
      method: 'PATCH',
      url: `/api/notes/vaults/${vault.id}/config`,
      headers: authHeaders(testApp.cookie),
      payload: {
        baseVersion: null,
        patch: {
          quickTask: {
            destination: 'daily',
            dailyHeading: '## Focus Tasks',
          },
        },
      },
    });
    expect(cfgPatchRes.statusCode).toBe(200);
    const cfgBody = cfgPatchRes.json<VaultConfigResponse>();
    expect(cfgBody.config.quickTask?.dailyHeading).toBe('## Focus Tasks');

    // Capture a Quick Task to daily note (omitting dailyHeading so vault.json drives it)
    const capRes = await testApp.app.inject({
      method: 'POST',
      url: `/api/notes/vaults/${vault.id}/capture`,
      headers: authHeaders(testApp.cookie),
      payload: {
        captureId: 'daily-task-key-001',
        target: 'task',
        taskDestination: 'daily',
        text: 'Send weekly status update',
        due: '2026-12-04',
        priority: 'medium',
        timeZone: 'America/Los_Angeles',
      },
    });
    expect(capRes.statusCode).toBe(201);
    const capBody = capRes.json<NoteCaptureResponse>();
    expect(capBody.created).toBe(true);
    expect(capBody.dailyHeading).toBe('## Focus Tasks');

    const noteRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/note?path=${encodeURIComponent(capBody.path)}`,
      headers: authHeaders(testApp.cookie),
    });
    const content = noteRes.json<NoteDocumentResponse>().content;
    expect(content).toContain('## Focus Tasks');
    expect(content).toContain(
      '- [ ] Send weekly status update [due:: 2026-12-04] [priority:: medium]',
    );

    // Appears in task index
    const tasksRes = await testApp.app.inject({
      method: 'GET',
      url: `/api/notes/vaults/${vault.id}/tasks?q=${encodeURIComponent('not done')}`,
      headers: authHeaders(testApp.cookie),
    });
    expect(
      tasksRes
        .json<NoteTasksQueryResponse>()
        .tasks.some((t) => t.path === capBody.path && t.text === 'Send weekly status update'),
    ).toBe(true);
  });
});
