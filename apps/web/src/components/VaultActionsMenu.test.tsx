import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MenuItem, MenuSeparator } from './MenuItem.js';
import { NoteOutlinePanel } from './NoteOutlinePanel.js';
import { NotesRightDock } from './NotesRightDock.js';
import { VaultActionsMenu } from './VaultActionsMenu.js';
import { extractOutlineHeadings } from '../notes/outline.js';
import { DEFAULT_OUTLINE_PANEL_PREF } from '../notes/outline-panel-pref.js';

describe('MenuItem & VaultActionsMenu (PA-204)', () => {
  it('renders label and value in separate elements instead of concatenated inline text', () => {
    const html = renderToStaticMarkup(
      <MenuItem label="Auto-approve edits" value="Off" onClick={vi.fn()} />,
    );
    expect(html).toContain('role="menuitem"');
    expect(html).toContain('<span class="menu-item-label">Auto-approve edits</span>');
    expect(html).toContain('<span class="menu-item-value">Off</span>');
    expect(html).not.toContain('Auto-approve edits: Off');
  });

  it('omits the value element when no value prop is provided', () => {
    const html = renderToStaticMarkup(<MenuItem label="Refresh file tree" onClick={vi.fn()} />);
    expect(html).toContain('<span class="menu-item-label">Refresh file tree</span>');
    expect(html).not.toContain('menu-item-value');
  });

  it('renders a role="separator" divider', () => {
    const html = renderToStaticMarkup(<MenuSeparator />);
    expect(html).toBe('<div class="menu-separator" role="separator"></div>');
  });

  it('groups VaultActionsMenu items with separators and separates label/value elements for stateful items', () => {
    const html = renderToStaticMarkup(
      <VaultActionsMenu
        vault={{
          path: '/tmp/vault',
          isGitRepo: true,
          autoApproveEdits: false,
          versionStoreAvailable: true,
          indexMode: 'embeddings',
        }}
        syncPaused={false}
        togglingAutoApprove={false}
        onClose={vi.fn()}
        onNewCodingChat={vi.fn()}
        onNewPocketChat={vi.fn()}
        onOpenFullComposer={vi.fn()}
        onToggleAutoApprove={vi.fn()}
        onOpenSearchIndex={vi.fn()}
        onSyncNow={vi.fn()}
        onTogglePauseSync={vi.fn()}
        onOpenCreateWorktree={vi.fn()}
        onRefreshTree={vi.fn()}
      />,
    );

    // Three dividers separating 4 groups: chat | settings | sync | tree
    const separators = html.match(/role="separator"/g) ?? [];
    expect(separators).toHaveLength(3);

    // Stateful items have short labels and separate dim value elements
    expect(html).toContain('<span class="menu-item-label">Auto-approve edits</span><span class="menu-item-value">Off</span>');
    expect(html).toContain('<span class="menu-item-label">Search index</span><span class="menu-item-value">Embeddings</span>');

    // Old verbose wrapped strings are gone
    expect(html).not.toContain('Auto-approve Pocket Agent edits:');
    expect(html).not.toContain('Keyword + Embeddings');
    expect(html).not.toContain('New Pocket Agent chat in panel');
    expect(html).not.toContain('Open full-page composer');
  });

  it('omits the sync group and its extra divider for non-git vaults', () => {
    const html = renderToStaticMarkup(
      <VaultActionsMenu
        vault={{
          path: '/tmp/vault',
          isGitRepo: false,
          autoApproveEdits: true,
          versionStoreAvailable: true,
          indexMode: 'keyword',
        }}
        syncPaused={false}
        togglingAutoApprove={false}
        onClose={vi.fn()}
        onNewCodingChat={vi.fn()}
        onNewPocketChat={vi.fn()}
        onOpenFullComposer={vi.fn()}
        onToggleAutoApprove={vi.fn()}
        onOpenSearchIndex={vi.fn()}
        onSyncNow={vi.fn()}
        onTogglePauseSync={vi.fn()}
        onOpenCreateWorktree={vi.fn()}
        onRefreshTree={vi.fn()}
      />,
    );

    // Two dividers separating 3 groups: chat | settings | tree
    const separators = html.match(/role="separator"/g) ?? [];
    expect(separators).toHaveLength(2);
    expect(html).toContain('<span class="menu-item-label">Auto-approve edits</span><span class="menu-item-value">On</span>');
    expect(html).toContain('<span class="menu-item-label">Search index</span><span class="menu-item-value">Keyword</span>');
    expect(html).not.toContain('Sync now');
  });

  it('omits AI chat, auto-approve, search index, and worktree items in breakout mode (PA-255)', () => {
    const html = renderToStaticMarkup(
      <VaultActionsMenu
        vault={{
          path: '/tmp/vault',
          isGitRepo: true,
          autoApproveEdits: false,
          versionStoreAvailable: true,
          indexMode: 'keyword',
        }}
        syncPaused={false}
        togglingAutoApprove={false}
        breakout
        onOpenInFullApp={vi.fn()}
        onClose={vi.fn()}
        onNewCodingChat={vi.fn()}
        onNewPocketChat={vi.fn()}
        onOpenFullComposer={vi.fn()}
        onToggleAutoApprove={vi.fn()}
        onOpenSearchIndex={vi.fn()}
        onSyncNow={vi.fn()}
        onTogglePauseSync={vi.fn()}
        onOpenCreateWorktree={vi.fn()}
        onRefreshTree={vi.fn()}
      />,
    );

    expect(html).toContain('Sync now');
    expect(html).toContain('Pause sync');
    expect(html).toContain('Refresh file tree');
    expect(html).toContain('Open in full app');
    expect(html).not.toContain('New coding chat');
    expect(html).not.toContain('New Pocket Agent chat');
    expect(html).not.toContain('Full-page composer');
    expect(html).not.toContain('Auto-approve edits');
    expect(html).not.toContain('Search index');
    expect(html).not.toContain('Reorganize in worktree');
  });
});

describe('NoteOutlinePanel & NotesRightDock markup (PA-204)', () => {
  const sampleHeadings = extractOutlineHeadings(
    '# Overview\n\n## Architecture\n\n### Storage\n\n## Usage\n',
  );

  it('renders docked outline with level controls and active heading highlight', () => {
    const html = renderToStaticMarkup(
      <NoteOutlinePanel
        variant="docked"
        headings={sampleHeadings}
        activeHeadingId="architecture"
        noteKey="guide.md"
        pref={{ ...DEFAULT_OUTLINE_PANEL_PREF, open: true, mode: 'docked' }}
        onSelectHeading={vi.fn()}
        onChangeMode={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="notes-outline-docked"');
    expect(html).toContain('aria-label="Float outline panel"');
    expect(html).toContain('aria-current="location"');
    expect(html).toContain('>H1</button>');
    expect(html).toContain('>H2</button>');
    expect(html).toContain('>All</button>');
  });

  it('renders floating collapsed outline showing active heading snippet', () => {
    const html = renderToStaticMarkup(
      <NoteOutlinePanel
        variant="floating"
        headings={sampleHeadings}
        activeHeadingId="storage"
        noteKey="guide.md"
        pref={{ ...DEFAULT_OUTLINE_PANEL_PREF, open: true, mode: 'floating', collapsed: true }}
        onSelectHeading={vi.fn()}
        onChangeMode={vi.fn()}
        onChangeCollapsed={vi.fn()}
        onMoveFloating={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="notes-outline-floating"');
    expect(html).toContain('is-collapsed');
    expect(html).toContain('Storage');
    expect(html).not.toContain('role="tree"');
  });

  it('renders phone outline sheet dialog', () => {
    const html = renderToStaticMarkup(
      <NoteOutlinePanel
        variant="sheet"
        headings={sampleHeadings}
        activeHeadingId="overview"
        noteKey="guide.md"
        pref={{ ...DEFAULT_OUTLINE_PANEL_PREF, open: true }}
        onSelectHeading={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('data-testid="notes-outline-sheet"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('Overview');
  });

  it('applies saved levelPref on initial render and falls back to nearest shallower level without overwriting pref (PA-256)', () => {
    const onChangeLevelPref = vi.fn();
    const h2Html = renderToStaticMarkup(
      <NoteOutlinePanel
        variant="docked"
        headings={sampleHeadings}
        activeHeadingId="overview"
        noteKey="guide.md"
        pref={{ ...DEFAULT_OUTLINE_PANEL_PREF, open: true, mode: 'docked' }}
        levelPref={2}
        onSelectHeading={vi.fn()}
        onChangeLevelPref={onChangeLevelPref}
        onClose={vi.fn()}
      />,
    );
    expect(h2Html).toContain('Overview');
    expect(h2Html).toContain('Architecture');
    expect(h2Html).not.toContain('>Storage<');
    expect(h2Html).toContain('class="notes-outline-level-btn active" aria-pressed="true" title="Show headings up to H2">H2</button>');
    expect(onChangeLevelPref).not.toHaveBeenCalled();

    // Note with H1 + H3 only (no H2) falls back to H1 visually without overwriting saved H2
    const shallowHeadings = extractOutlineHeadings('# Chapter 1\n\n### Deep Note\n\n# Chapter 2\n');
    const fallbackHtml = renderToStaticMarkup(
      <NoteOutlinePanel
        variant="docked"
        headings={shallowHeadings}
        activeHeadingId="chapter-1"
        noteKey="shallow.md"
        pref={{ ...DEFAULT_OUTLINE_PANEL_PREF, open: true, mode: 'docked' }}
        levelPref={2}
        onSelectHeading={vi.fn()}
        onChangeLevelPref={onChangeLevelPref}
        onClose={vi.fn()}
      />,
    );
    expect(fallbackHtml).toContain('Chapter 1');
    expect(fallbackHtml).toContain('Chapter 2');
    expect(fallbackHtml).not.toContain('Deep Note');
    expect(fallbackHtml).toContain('class="notes-outline-level-btn active" aria-pressed="true" title="Show headings up to H1">H1</button>');
    expect(onChangeLevelPref).not.toHaveBeenCalled();
  });

  it('tabs Outline and Backlinks inside NotesRightDock when both are open', () => {
    const html = renderToStaticMarkup(
      <NotesRightDock
        showOutline
        showBacklinks
        activeTab="outline"
        onSelectTab={vi.fn()}
        width={264}
        onResizeWidth={vi.fn()}
        outlineCount={4}
        backlinksCount={2}
        renderOutline={() => <div>OUTLINE_BODY</div>}
        renderBacklinks={() => <div>BACKLINKS_BODY</div>}
      />,
    );
    expect(html).toContain('role="tablist"');
    expect(html).toContain('OUTLINE_BODY');
    expect(html).not.toContain('BACKLINKS_BODY');
  });
});
