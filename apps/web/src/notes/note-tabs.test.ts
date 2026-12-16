import { describe, expect, it } from 'vitest';
import {
  emptyNoteTabsState,
  getActiveNoteTab,
  MAX_NOTE_TABS,
  noteTabsReducer,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  tabsToCloseOnCloseToRight,
} from './note-tabs.js';

describe('note-tabs reducer (PA-248)', () => {
  it('single-click tree opens reuse the preview slot and never create cross-note trails', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPreview', path: 'Note1.md', newTabId: 't1', now: 10 });
    expect(state.tabs).toHaveLength(1);
    expect(getActiveNoteTab(state)?.path).toBe('Note1.md');
    expect(getActiveNoteTab(state)?.preview).toBe(true);
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Note1.md'], index: 0 });

    // Opening Note2 from the tree replaces the preview tab and starts a fresh trail (no Note1 -> Note2)
    state = noteTabsReducer(state, { type: 'openPreview', path: 'Note2.md', newTabId: 't2', now: 20 });
    expect(state.tabs).toHaveLength(1);
    expect(getActiveNoteTab(state)?.id).toBe('t2');
    expect(getActiveNoteTab(state)?.path).toBe('Note2.md');
    expect(getActiveNoteTab(state)?.preview).toBe(true);
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Note2.md'], index: 0 });
  });

  it('promotes a preview tab to permanent on double-click or edit while keeping its trail', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPreview', path: 'Welcome.md', newTabId: 't1', now: 10 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Arch.md', now: 20 });
    expect(getActiveNoteTab(state)?.preview).toBe(true);
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Welcome.md', 'Arch.md'], index: 1 });

    // Starting to edit promotes in place without clearing the link trail
    state = noteTabsReducer(state, { type: 'promotePreview', id: 't1' });
    expect(getActiveNoteTab(state)?.preview).toBeUndefined();
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Welcome.md', 'Arch.md'], index: 1 });

    // Next single-click in tree opens a new preview tab instead of replacing the now-permanent tab
    state = noteTabsReducer(state, { type: 'openPreview', path: 'Other.md', newTabId: 't2', now: 30 });
    expect(state.tabs.map((t) => [t.id, t.path, Boolean(t.preview)])).toEqual([
      ['t1', 'Arch.md', false],
      ['t2', 'Other.md', true],
    ]);

    // Double-click (openPermanent) promotes t2 in place
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Other.md', now: 40 });
    expect(state.tabs.map((t) => [t.id, t.path, Boolean(t.preview)])).toEqual([
      ['t1', 'Arch.md', false],
      ['t2', 'Other.md', false],
    ]);
  });

  it('keeps independent per-tab link trails and steps Back/Forward only within the active tab', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'A.md', newTabId: 't1', now: 1 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'B.md', now: 2 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'C.md', now: 3 });

    // Ctrl/Cmd+click or Quick Switcher opens a separate permanent tab with its own trail
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'X.md', newTabId: 't2', now: 4 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Y.md', now: 5 });

    expect(state.tabs[0]?.history).toEqual({ entries: ['A.md', 'B.md', 'C.md'], index: 2 });
    expect(state.tabs[1]?.history).toEqual({ entries: ['X.md', 'Y.md'], index: 1 });

    // Back acts on t2 only
    state = noteTabsReducer(state, { type: 'stepHistory', delta: -1, now: 6 });
    expect(getActiveNoteTab(state)?.id).toBe('t2');
    expect(getActiveNoteTab(state)?.path).toBe('X.md');
    expect(state.tabs[0]?.path).toBe('C.md');
    expect(state.tabs[0]?.history.index).toBe(2);

    // Switch to t1 and jump directly to A.md
    state = noteTabsReducer(state, { type: 'select', id: 't1', now: 7 });
    state = noteTabsReducer(state, { type: 'jumpHistory', targetIndex: 0, now: 8 });
    expect(getActiveNoteTab(state)?.path).toBe('A.md');
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['A.md', 'B.md', 'C.md'], index: 0 });

    // Forward steps to B.md
    state = noteTabsReducer(state, { type: 'stepHistory', delta: 1, now: 9 });
    expect(getActiveNoteTab(state)?.path).toBe('B.md');
  });

  it('Quick Switcher / direct open focuses an already-open tab and preserves its trail unless resetTrail is set', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Welcome.md', newTabId: 't1', now: 1 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Topics/Arch.md', now: 2 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'calendar', newTabId: 't2', now: 3 });

    // Focusing Topics/Arch.md from Quick Switcher activates t1 and keeps its Back history
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Topics/Arch.md', now: 4 });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeTabId).toBe('t1');
    expect(getActiveNoteTab(state)?.history).toEqual({
      entries: ['Welcome.md', 'Topics/Arch.md'],
      index: 1,
    });

    // Explicit resetTrail: true resets the tab's trail when requested
    state = noteTabsReducer(state, {
      type: 'openPermanent',
      path: 'Topics/Arch.md',
      resetTrail: true,
      now: 5,
    });
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Topics/Arch.md'], index: 0 });
  });

  it('caps tabs at 20 and evicts only the oldest-used unpinned, clean tab', () => {
    let state = emptyNoteTabsState();
    // Open 20 permanent tabs: pin tab 1, mark tab 2 as dirty
    for (let i = 1; i <= MAX_NOTE_TABS; i++) {
      state = noteTabsReducer(state, {
        type: 'openPermanent',
        path: `Note${i}.md`,
        newTabId: `t${i}`,
        now: i * 10,
      });
    }
    state = noteTabsReducer(state, { type: 'setPinned', id: 't1', pinned: true });
    // Touch t3 recently so t4 becomes the oldest unpinned, clean tab when t2 is dirty
    state = noteTabsReducer(state, { type: 'select', id: 't3', now: 500 });

    state = noteTabsReducer(state, {
      type: 'openPermanent',
      path: 'Note21.md',
      newTabId: 't21',
      dirtyTabId: 't2',
      now: 600,
    });

    expect(state.tabs).toHaveLength(MAX_NOTE_TABS);
    // Pinned t1, dirty t2, recently used t3, and newly opened t21 survive; t4 (oldest clean unpinned) is evicted
    const ids = state.tabs.map((t) => t.id);
    expect(ids).toContain('t1');
    expect(ids).toContain('t2');
    expect(ids).toContain('t3');
    expect(ids).toContain('t21');
    expect(ids).not.toContain('t4');
  });

  it('never evicts pinned tabs even when all existing tabs are pinned', () => {
    let state = emptyNoteTabsState();
    for (let i = 1; i <= 3; i++) {
      state = noteTabsReducer(state, {
        type: 'openPermanent',
        path: `P${i}.md`,
        newTabId: `p${i}`,
        now: i,
        maxTabs: 3,
      });
      state = noteTabsReducer(state, { type: 'setPinned', id: `p${i}`, pinned: true });
    }
    state = noteTabsReducer(state, {
      type: 'openPermanent',
      path: 'Extra.md',
      newTabId: 'extra',
      now: 10,
      maxTabs: 3,
    });
    expect(state.tabs.map((t) => t.id)).toEqual(['p1', 'p2', 'p3', 'extra']);
  });

  it('rewrites all open tab paths and per-tab trails on file and folder renames', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Welcome.md', newTabId: 't1', now: 1 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Docs/Spec.md', now: 2 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Docs/Sub/Api.md', newTabId: 't2', now: 3 });

    state = noteTabsReducer(state, {
      type: 'renamePath',
      fromPath: 'Docs',
      toPath: 'Guides',
      isDir: true,
    });

    expect(state.tabs[0]?.path).toBe('Guides/Spec.md');
    expect(state.tabs[0]?.history).toEqual({ entries: ['Welcome.md', 'Guides/Spec.md'], index: 1 });
    expect(state.tabs[1]?.path).toBe('Guides/Sub/Api.md');
    expect(state.tabs[1]?.history).toEqual({ entries: ['Guides/Sub/Api.md'], index: 0 });
  });

  it('closes deleted clean tabs, cleans trails, and keeps a tab holding a conflicting draft', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Keep.md', newTabId: 't1', now: 1 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Gone.md', now: 2 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Stay.md', now: 3 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Gone.md', newTabId: 't2', now: 4 });

    // Clean delete closes t2 (active) -> falls back to t1, and strips Gone.md from t1's trail
    const afterCleanDelete = noteTabsReducer(state, {
      type: 'deletePath',
      path: 'Gone.md',
      isDir: false,
      now: 5,
    });
    expect(afterCleanDelete.tabs.map((t) => t.id)).toEqual(['t1']);
    expect(afterCleanDelete.activeTabId).toBe('t1');
    expect(afterCleanDelete.tabs[0]?.history).toEqual({ entries: ['Keep.md', 'Stay.md'], index: 1 });

    // Conflicting draft on t2 keeps t2 open while still cleaning t1's trail
    const afterConflictDelete = noteTabsReducer(state, {
      type: 'deletePath',
      path: 'Gone.md',
      isDir: false,
      keepTabId: 't2',
      now: 5,
    });
    expect(afterConflictDelete.tabs.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(afterConflictDelete.activeTabId).toBe('t2');
    expect(afterConflictDelete.tabs[0]?.history).toEqual({ entries: ['Keep.md', 'Stay.md'], index: 1 });
  });

  it('handles syncUrl (focus existing preserving trail, open missing in preview) and closing last tab', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'A.md', newTabId: 't1', now: 1 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'B.md', now: 2 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'C.md', newTabId: 't2', now: 3 });

    // URL navigation to already-open B.md focuses t1 and preserves A -> B trail
    state = noteTabsReducer(state, { type: 'syncUrl', path: 'B.md', now: 4 });
    expect(state.activeTabId).toBe('t1');
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['A.md', 'B.md'], index: 1 });

    // URL navigation to un-opened D.md opens it in the preview slot
    state = noteTabsReducer(state, { type: 'syncUrl', path: 'D.md', newTabId: 't3', now: 5 });
    expect(state.activeTabId).toBe('t3');
    expect(getActiveNoteTab(state)?.preview).toBe(true);

    // Close All closes all unpinned tabs and leaves empty state
    const toClose = tabsToCloseOnCloseAll(state.tabs, 't3').map((t) => t.id);
    state = noteTabsReducer(state, { type: 'closeMany', ids: toClose, now: 6 });
    expect(state).toEqual(emptyNoteTabsState());

    // Sanity check re-exported helpers
    expect(tabsToCloseOnCloseOthers([], 'x')).toEqual([]);
    expect(tabsToCloseOnCloseToRight([], 'x')).toEqual([]);
  });
  it('pinning a note pins its open tab and moves it to the front', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'A.md', newTabId: 'a', now: 1 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'B.md', newTabId: 'b', now: 2 });
    state = noteTabsReducer(state, { type: 'pinPath', path: 'B.md', pinned: true });
    expect(state.tabs.map((t) => [t.id, Boolean(t.pinned)])).toEqual([['b', true], ['a', false]]);
    expect(state.activeTabId).toBe('b');
    state = noteTabsReducer(state, { type: 'pinPath', path: 'B.md', pinned: false });
    expect(state.tabs.every((t) => !t.pinned)).toBe(true);
  });

  it('pinning a note with no tab opens a pinned tab at the front without moving focus', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'A.md', newTabId: 'a', now: 1 });
    state = noteTabsReducer(state, { type: 'pinPath', path: 'C.md', pinned: true, newTabId: 'c' });
    expect(state.tabs.map((t) => t.id)).toEqual(['c', 'a']);
    expect(state.tabs[0]?.pinned).toBe(true);
    expect(state.activeTabId).toBe('a');
    // Unpinning a note with no tab is a no-op.
    const same = noteTabsReducer(state, { type: 'pinPath', path: 'Z.md', pinned: false });
    expect(same).toBe(state);
  });

  it('syncNotePins mirrors note pins onto tabs and leaves virtual views alone', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'A.md', newTabId: 'a', now: 1 });
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'calendar', newTabId: 'cal', now: 2 });
    state = noteTabsReducer(state, { type: 'setPinned', id: 'cal', pinned: true });
    state = noteTabsReducer(state, {
      type: 'syncNotePins',
      pins: new Map([['A.md', true]]),
    });
    expect(state.tabs.filter((t) => t.pinned).map((t) => t.id).sort()).toEqual(['a', 'cal']);
    const again = noteTabsReducer(state, { type: 'syncNotePins', pins: new Map([['A.md', true]]) });
    expect(again).toBe(state);
  });

  it('opens a new permanent tab without breadcrumbs when following a link from a pinned note', () => {
    let state = emptyNoteTabsState();
    state = noteTabsReducer(state, { type: 'openPermanent', path: 'Dashboard.md', newTabId: 'pin1', now: 1 });
    state = noteTabsReducer(state, { type: 'setPinned', id: 'pin1', pinned: true });

    // Following a link from the pinned note leaves the pinned tab untouched and opens a new tab with no trail back
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Project.md', newTabId: 't2', now: 2 });
    expect(state.tabs.map((t) => [t.id, t.path, Boolean(t.pinned)])).toEqual([
      ['pin1', 'Dashboard.md', true],
      ['t2', 'Project.md', false],
    ]);
    expect(state.activeTabId).toBe('t2');
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Project.md'], index: 0 });
    expect(state.tabs[0]?.history).toEqual({ entries: ['Dashboard.md'], index: 0 });

    // Subsequent link click inside the new unpinned tab navigates in place with its own trail (still never pointing back to Dashboard.md)
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Detail.md', now: 3 });
    expect(state.activeTabId).toBe('t2');
    expect(getActiveNoteTab(state)?.history).toEqual({ entries: ['Project.md', 'Detail.md'], index: 1 });

    // Returning to the pinned tab and clicking a link to an already-open tab focuses it without mutating the pinned tab
    state = noteTabsReducer(state, { type: 'select', id: 'pin1', now: 4 });
    state = noteTabsReducer(state, { type: 'navigateLink', path: 'Detail.md', now: 5 });
    expect(state.activeTabId).toBe('t2');
    expect(state.tabs[0]?.path).toBe('Dashboard.md');
    expect(state.tabs[0]?.pinned).toBe(true);

    // Same-note link on a pinned tab is a no-op (no duplicate tab)
    state = noteTabsReducer(state, { type: 'select', id: 'pin1', now: 6 });
    const afterSelf = noteTabsReducer(state, { type: 'navigateLink', path: 'Dashboard.md', now: 7 });
    expect(afterSelf).toBe(state);
  });
});
