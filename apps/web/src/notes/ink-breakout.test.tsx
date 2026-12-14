import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocFileEntry } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { InkBreakoutTopBar } from '../components/InkBreakoutTopBar.js';
import { InkLibraryDrawer } from '../components/InkLibraryDrawer.js';
import InkNotebookView from '../components/InkNotebookView.js';
import { HostProvider } from '../hosts/HostContext.js';
import { NotesVaultPage } from '../pages/NotesVaultPage.js';
import { parseFrontmatter } from './frontmatter.js';

function makeEntry(
  overrides: Pick<DocFileEntry, 'name' | 'path'> & Partial<DocFileEntry>,
): DocFileEntry {
  return {
    isDir: false,
    size: 200,
    mtimeMs: 1000,
    kind: 'text',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
    ...overrides,
  };
}

const SAMPLE_ENTRIES: DocFileEntry[] = [
  makeEntry({
    name: '2027 Daily Planner.ink.md',
    path: 'Planners/2027 Daily Planner.ink.md',
    size: 240,
    pinned: true,
  }),
  makeEntry({
    name: 'Architecture Sketches.ink.md',
    path: 'Architecture Sketches.ink.md',
    size: 180,
    mtimeMs: 900,
    starred: true,
  }),
  makeEntry({
    name: 'Meeting Notes.md',
    path: 'Notes/Meeting Notes.md',
    size: 420,
    mtimeMs: 800,
  }),
];

const SAMPLE_PDF_NOTEBOOK_CONTENT = [
  '---',
  'pa-ink-notebook: "1.0"',
  'pa-ink-notebook-min: "1.0"',
  'background:',
  '  kind: pdf',
  '  file: "planner.pdf"',
  '  pageCount: 12',
  '  defaultSize: [612, 792]',
  '---',
].join('\n');

describe('PA-303: Dedicated GoodNotes-style Ink Breakout components', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Slim GoodNotes Document Tab Bar with Library, Pages toggle, document tabs, AI Chat, Sync dot, Zen, and More menu', () => {
    const html = renderToStaticMarkup(
      <InkBreakoutTopBar
        libraryOpen={false}
        onToggleLibrary={() => undefined}
        showPagesToggle={true}
        pagesPanelOpen={true}
        onTogglePagesPanel={() => undefined}
        tabs={[
          { id: 't1', path: 'Planners/2027 Daily Planner.ink.md', label: '2027 Daily Planner' },
          { id: 't2', path: 'Architecture Sketches.ink.md', label: 'Architecture Sketches', dirty: true },
        ]}
        activeTabId="t1"
        onSelectTab={() => undefined}
        onCloseTab={() => undefined}
        onNewNotebook={() => undefined}
        onImportPdf={() => undefined}
        onQuickOpen={() => undefined}
        chatOpen={false}
        onToggleChat={() => undefined}
        syncIndicator={{ tone: 'idle', title: 'Synced', ariaLabel: 'Git sync: Synced' }}
        onClickSync={() => undefined}
        zen={false}
        onToggleZen={() => undefined}
        isActiveInkNotebook={true}
        isViewingMarkdownOrSource={false}
        onOpenInFullApp={() => undefined}
        onOpenClassicBreakout={() => undefined}
        onToggleMarkdownOrSource={() => undefined}
        onOpenStickersAndSettings={() => undefined}
        onManagePdfPages={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="ink-breakout-tabbar"');
    expect(html).toContain('data-testid="ink-breakout-library-btn"');
    expect(html).toContain('Library');
    expect(html).toContain('data-testid="ink-breakout-pages-toggle"');
    expect(html).toContain('2027 Daily Planner');
    expect(html).toContain('Architecture Sketches');
    expect(html).toContain('data-testid="ink-breakout-add-tab-btn"');
    expect(html).toContain('data-testid="ink-breakout-chat-btn"');
    expect(html).toContain('data-testid="ink-breakout-sync-btn"');
    expect(html).toContain('data-testid="ink-breakout-zen-btn"');
    expect(html).toContain('data-testid="ink-breakout-more-btn"');

    // Zero Markdown topbar chrome
    expect(html).not.toContain('notes-topbar--breakout');
    expect(html).not.toContain('data-note-mode="live"');
    expect(html).not.toContain('data-testid="notes-split-toggle-btn"');
  });

  it('renders Notebook Library Drawer filtered to .ink.md notebooks by default with All vault files toggle and creation actions', () => {
    const html = renderToStaticMarkup(
      <InkLibraryDrawer
        open={true}
        vaultName="Personal Vault"
        vaultPath="/vaults/personal"
        entries={SAMPLE_ENTRIES}
        selectedPath="Planners/2027 Daily Planner.ink.md"
        onClose={() => undefined}
        onSelectNotebook={() => undefined}
        onNewNotebook={() => undefined}
        onImportPdf={() => undefined}
        renderAllVaultFiles={() => <div data-testid="all-files-tree">All files tree</div>}
      />,
    );

    expect(html).toContain('data-testid="ink-library-drawer"');
    expect(html).toContain('data-testid="ink-library-new-notebook-btn"');
    expect(html).toContain('data-testid="ink-library-import-pdf-btn"');
    expect(html).toContain('data-testid="ink-library-all-files-toggle"');
    // Notebooks are shown (with .ink.md stripped)
    expect(html).toContain('2027 Daily Planner');
    expect(html).toContain('Architecture Sketches');
    // Regular Markdown notes are filtered out by default until "All vault files" is toggled
    expect(html).not.toContain('Meeting Notes');

    const closedHtml = renderToStaticMarkup(
      <InkLibraryDrawer
        open={false}
        vaultName="Personal Vault"
        entries={SAMPLE_ENTRIES}
        selectedPath={null}
        onClose={() => undefined}
        onSelectNotebook={() => undefined}
        onNewNotebook={() => undefined}
        onImportPdf={() => undefined}
        renderAllVaultFiles={() => null}
      />,
    );
    expect(closedHtml).toBe('');
  });

  it('omits notes-topbar--breakout, Read/Live/Source, Split, and permanent vault tree in NotesVaultPage inkBreakout mode', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <NotesVaultPage
          vaultId="v-1"
          notePath="Planners/2027 Daily Planner.ink.md"
          breakout
          inkBreakout
          onSelectNote={() => undefined}
          onOpenInFullApp={() => undefined}
          onComposeInVault={() => undefined}
          onOpenPlannerChat={() => undefined}
          onBack={() => undefined}
          onApiError={() => undefined}
        />
      </HostProvider>,
    );

    expect(html).toContain('data-testid="ink-breakout-page"');
    expect(html).toContain('notes-vault-page--ink-breakout');
    expect(html).toContain('data-testid="ink-breakout-tabbar"');
    expect(html).toContain('data-testid="ink-breakout-library-btn"');
    expect(html).toContain('data-testid="ink-breakout-pages-toggle"');
    expect(html).toContain('data-testid="ink-breakout-chat-btn"');
    expect(html).toContain('data-testid="ink-breakout-zen-btn"');
    expect(html).toContain('data-testid="ink-breakout-more-btn"');

    // Classic Markdown breakout chrome MUST NOT render
    expect(html).not.toContain('notes-topbar--breakout');
    expect(html).not.toContain('data-testid="notes-breakout-tree"');
    expect(html).not.toContain('data-note-mode="read"');
    expect(html).not.toContain('data-note-mode="live"');
    expect(html).not.toContain('data-note-mode="source"');
    expect(html).not.toContain('data-testid="notes-split-toggle-btn"');
  });

  it('hides the 36px Ink Breakout tab bar and shows Exit Zen chip when Zen mode is persisted in ink-breakout scope', () => {
    const store = new Map<string, string>([
      [
        'pocketagent:ink-breakout:local:v-1',
        JSON.stringify({
          treeWidth: 260,
          treeCollapsed: false,
          zen: true,
          chatOpen: false,
          chatWidth: 420,
          activeChat: null,
        }),
      ],
    ]);
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    vi.stubGlobal('sessionStorage', memoryStorage);
    vi.stubGlobal('localStorage', memoryStorage);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <NotesVaultPage
          vaultId="v-1"
          notePath="Planners/2027 Daily Planner.ink.md"
          breakout
          inkBreakout
          onSelectNote={() => undefined}
          onOpenInFullApp={() => undefined}
          onComposeInVault={() => undefined}
          onOpenPlannerChat={() => undefined}
          onBack={() => undefined}
          onApiError={() => undefined}
        />
      </HostProvider>,
    );

    expect(html).toContain('data-testid="ink-breakout-page"');
    expect(html).toContain('data-zen="1"');
    expect(html).toContain('data-testid="ink-breakout-exit-zen-btn"');
    expect(html).not.toContain('data-testid="ink-breakout-tabbar"');
  });

  it('hoists Pages panel toggle out of InkNotebookView toolbar when hideToolbarPagesToggle is true and keeps it otherwise', () => {
    const parsed = parseFrontmatter(SAMPLE_PDF_NOTEBOOK_CONTENT);

    const hostedInInkBreakout = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <InkNotebookView
          vaultId="v-1"
          path="Sample.ink.md"
          content={SAMPLE_PDF_NOTEBOOK_CONTENT}
          version="v1"
          frontmatter={parsed}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
          pagesPanelOpen={false}
          hideToolbarPagesToggle={true}
        />
      </HostProvider>,
    );
    expect(hostedInInkBreakout).toContain('data-testid="ink-nb-toolbar"');
    expect(hostedInInkBreakout).toContain('data-testid="ink-nb-undo"');
    expect(hostedInInkBreakout).not.toContain('data-testid="ink-nb-thumbs-toggle"');

    const standaloneOrZen = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <InkNotebookView
          vaultId="v-1"
          path="Sample.ink.md"
          content={SAMPLE_PDF_NOTEBOOK_CONTENT}
          version="v1"
          frontmatter={parsed}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
          pagesPanelOpen={false}
          hideToolbarPagesToggle={false}
        />
      </HostProvider>,
    );
    expect(standaloneOrZen).toContain('data-testid="ink-nb-thumbs-toggle"');
  });
});
