import { describe, expect, it } from 'vitest';
import {
  buildNoteBreadcrumbs,
  canGoBack,
  canGoForward,
  emptyNoteNavHistory,
  formatNoteNavLabel,
  jumpNoteHistory,
  peekBackPath,
  peekForwardPath,
  pushNoteHistory,
  removeHistoryPaths,
  rewriteHistoryPaths,
  singleEntryNoteHistory,
  stepNoteHistory,
  trimHistoryForPersistence,
} from './note-nav-history.js';

describe('note-nav-history', () => {
  it('starts empty with both back and forward disabled', () => {
    const h = emptyNoteNavHistory();
    expect(h).toEqual({ entries: [], index: -1 });
    expect(canGoBack(h)).toBe(false);
    expect(canGoForward(h)).toBe(false);
    expect(peekBackPath(h)).toBeNull();
    expect(peekForwardPath(h)).toBeNull();
    expect(stepNoteHistory(h, -1)).toBeNull();
    expect(stepNoteHistory(h, 1)).toBeNull();
    expect(buildNoteBreadcrumbs(h)).toEqual([]);
  });

  it('pushes visits, deduplicates consecutive identical paths, and steps back/forward', () => {
    let h = pushNoteHistory(emptyNoteNavHistory(), 'Welcome.md');
    expect(h).toEqual({ entries: ['Welcome.md'], index: 0 });
    expect(canGoBack(h)).toBe(false);
    expect(canGoForward(h)).toBe(false);

    // Repeating current path is a no-op
    expect(pushNoteHistory(h, 'Welcome.md')).toBe(h);

    h = pushNoteHistory(h, 'Topics/Architecture.md');
    h = pushNoteHistory(h, 'Topics/Design.md');
    expect(h).toEqual({
      entries: ['Welcome.md', 'Topics/Architecture.md', 'Topics/Design.md'],
      index: 2,
    });
    expect(canGoBack(h)).toBe(true);
    expect(canGoForward(h)).toBe(false);
    expect(peekBackPath(h)).toBe('Topics/Architecture.md');

    const back1 = stepNoteHistory(h, -1);
    expect(back1).toEqual({
      path: 'Topics/Architecture.md',
      history: {
        entries: ['Welcome.md', 'Topics/Architecture.md', 'Topics/Design.md'],
        index: 1,
      },
    });
    expect(canGoBack(back1!.history)).toBe(true);
    expect(canGoForward(back1!.history)).toBe(true);
    expect(peekBackPath(back1!.history)).toBe('Welcome.md');
    expect(peekForwardPath(back1!.history)).toBe('Topics/Design.md');

    const back2 = stepNoteHistory(back1!.history, -1);
    expect(back2?.path).toBe('Welcome.md');
    expect(canGoBack(back2!.history)).toBe(false);
    expect(canGoForward(back2!.history)).toBe(true);
    expect(stepNoteHistory(back2!.history, -1)).toBeNull();

    const fwd1 = stepNoteHistory(back2!.history, 1);
    expect(fwd1?.path).toBe('Topics/Architecture.md');
    expect(fwd1?.history.index).toBe(1);
  });

  it('truncates forward history when navigating to a new note after stepping back', () => {
    let h = emptyNoteNavHistory();
    h = pushNoteHistory(h, 'A.md');
    h = pushNoteHistory(h, 'B.md');
    h = pushNoteHistory(h, 'C.md');
    const backed = stepNoteHistory(h, -1)!;
    expect(backed.path).toBe('B.md');

    const branched = pushNoteHistory(backed.history, 'D.md');
    expect(branched).toEqual({
      entries: ['A.md', 'B.md', 'D.md'],
      index: 2,
    });
    expect(canGoForward(branched)).toBe(false);
    expect(peekBackPath(branched)).toBe('B.md');
  });

  it('supports jumping directly to an earlier breadcrumb index while keeping forward history', () => {
    let h = emptyNoteNavHistory();
    for (const p of ['A.md', 'B.md', 'C.md', 'D.md']) {
      h = pushNoteHistory(h, p);
    }

    const jumped = jumpNoteHistory(h, 1);
    expect(jumped).toEqual({
      path: 'B.md',
      history: {
        entries: ['A.md', 'B.md', 'C.md', 'D.md'],
        index: 1,
      },
    });
    expect(canGoBack(jumped!.history)).toBe(true);
    expect(canGoForward(jumped!.history)).toBe(true);
    expect(peekForwardPath(jumped!.history)).toBe('C.md');

    // Jumping to current index or out-of-bounds is a no-op
    expect(jumpNoteHistory(jumped!.history, 1)).toBeNull();
    expect(jumpNoteHistory(jumped!.history, -1)).toBeNull();
    expect(jumpNoteHistory(jumped!.history, 4)).toBeNull();
  });

  it('caps history length by dropping the oldest entries', () => {
    let h = emptyNoteNavHistory();
    for (let i = 1; i <= 6; i++) {
      h = pushNoteHistory(h, `Note${i}.md`, 4);
    }
    expect(h).toEqual({
      entries: ['Note3.md', 'Note4.md', 'Note5.md', 'Note6.md'],
      index: 3,
    });
  });

  it('formats markdown, attachment, and virtual view labels cleanly', () => {
    const resolveVirtual = (p: string) => (p === 'calendar' ? 'Calendar' : null);
    expect(formatNoteNavLabel('Welcome.md', resolveVirtual)).toBe('Welcome');
    expect(formatNoteNavLabel('Topics/Deep/Notes.markdown', resolveVirtual)).toBe('Notes');
    expect(formatNoteNavLabel('Assets/diagram.png', resolveVirtual)).toBe('diagram.png');
    expect(formatNoteNavLabel('Boards/Roadmap.canvas', resolveVirtual)).toBe('Roadmap.canvas');
    expect(formatNoteNavLabel('calendar', resolveVirtual)).toBe('Calendar');
  });

  it('builds breadcrumbs for the active trail, disambiguates duplicate basenames, and collapses long trails', () => {
    let h = emptyNoteNavHistory();
    h = pushNoteHistory(h, 'TeamA/Index.md');
    h = pushNoteHistory(h, 'Topics/Architecture.md');
    h = pushNoteHistory(h, 'TeamB/Index.md');

    expect(buildNoteBreadcrumbs(h)).toEqual([
      { kind: 'entry', index: 0, path: 'TeamA/Index.md', label: 'TeamA/Index', current: false },
      { kind: 'entry', index: 1, path: 'Topics/Architecture.md', label: 'Architecture', current: false },
      { kind: 'entry', index: 2, path: 'TeamB/Index.md', label: 'TeamB/Index', current: true },
    ]);

    // Stepping back hides forward items from the breadcrumb trail while keeping them for Forward
    const backed = stepNoteHistory(h, -1)!;
    expect(buildNoteBreadcrumbs(backed.history)).toEqual([
      { kind: 'entry', index: 0, path: 'TeamA/Index.md', label: 'Index', current: false },
      { kind: 'entry', index: 1, path: 'Topics/Architecture.md', label: 'Architecture', current: true },
    ]);

    // Long trail (> 5 items) collapses middle items into a single ellipsis
    let long = emptyNoteNavHistory();
    for (const p of ['N1.md', 'N2.md', 'N3.md', 'N4.md', 'N5.md', 'N6.md']) {
      long = pushNoteHistory(long, p);
    }
    expect(buildNoteBreadcrumbs(long, { maxVisible: 5 })).toEqual([
      { kind: 'entry', index: 0, path: 'N1.md', label: 'N1', current: false },
      { kind: 'ellipsis', hiddenCount: 2, hiddenPaths: ['N2.md', 'N3.md'] },
      { kind: 'entry', index: 3, path: 'N4.md', label: 'N4', current: false },
      { kind: 'entry', index: 4, path: 'N5.md', label: 'N5', current: false },
      { kind: 'entry', index: 5, path: 'N6.md', label: 'N6', current: true },
    ]);
  });

  it('rewrites history paths on file and folder renames', () => {
    const h = {
      entries: ['Welcome.md', 'Topics/Arch.md', 'Topics/Sub/Api.md', 'TopicsOther/Note.md'],
      index: 2,
    };

    const renamedFile = rewriteHistoryPaths(h, 'Topics/Arch.md', 'Topics/Architecture.md', false);
    expect(renamedFile).toEqual({
      entries: ['Welcome.md', 'Topics/Architecture.md', 'Topics/Sub/Api.md', 'TopicsOther/Note.md'],
      index: 2,
    });

    // Folder rename updates descendants without matching sibling prefixes like `TopicsOther/`
    const renamedDir = rewriteHistoryPaths(h, 'Topics', 'Docs', true);
    expect(renamedDir).toEqual({
      entries: ['Welcome.md', 'Docs/Arch.md', 'Docs/Sub/Api.md', 'TopicsOther/Note.md'],
      index: 2,
    });
  });

  it('removes deleted files/folders, deduplicates newly adjacent entries, and clamps index', () => {
    // Removing current middle entry moves index to previous surviving entry
    expect(
      removeHistoryPaths({ entries: ['A.md', 'B.md', 'C.md'], index: 1 }, 'B.md', false),
    ).toEqual({
      entries: ['A.md', 'C.md'],
      index: 0,
    });

    // Removing the only entry before forward items clamps index to 0
    expect(
      removeHistoryPaths({ entries: ['A.md', 'B.md', 'C.md'], index: 0 }, 'A.md', false),
    ).toEqual({
      entries: ['B.md', 'C.md'],
      index: 0,
    });

    // Removing middle entry collapses newly adjacent duplicates (`A -> B -> A` becomes `A`)
    expect(
      removeHistoryPaths({ entries: ['A.md', 'B.md', 'A.md'], index: 2 }, 'B.md', false),
    ).toEqual({
      entries: ['A.md'],
      index: 0,
    });

    // Folder removal strips descendants only
    expect(
      removeHistoryPaths(
        { entries: ['Welcome.md', 'Drafts/One.md', 'Drafts/Sub/Two.md', 'Drafts2/Keep.md'], index: 3 },
        'Drafts',
        true,
      ),
    ).toEqual({
      entries: ['Welcome.md', 'Drafts2/Keep.md'],
      index: 1,
    });

    // Removing every entry returns empty history
    expect(removeHistoryPaths({ entries: ['Only.md'], index: 0 }, 'Only.md', false)).toEqual(
      emptyNoteNavHistory(),
    );
  });

  it('resets a trail to a single entry and trims long trails for persistence while preserving index', () => {
    expect(singleEntryNoteHistory('')).toEqual(emptyNoteNavHistory());
    expect(singleEntryNoteHistory('Welcome.md')).toEqual({ entries: ['Welcome.md'], index: 0 });

    const long = {
      entries: ['N1.md', 'N2.md', 'N3.md', 'N4.md', 'N5.md', 'N6.md'],
      index: 4,
    };
    expect(trimHistoryForPersistence(long, 3)).toEqual({
      entries: ['N3.md', 'N4.md', 'N5.md'],
      index: 2,
    });

    // When stepped back near the start, forward entries that fit within the cap are retained
    const backed = {
      entries: ['N1.md', 'N2.md', 'N3.md', 'N4.md', 'N5.md'],
      index: 1,
    };
    expect(trimHistoryForPersistence(backed, 3)).toEqual({
      entries: ['N1.md', 'N2.md', 'N3.md'],
      index: 1,
    });
  });
});
