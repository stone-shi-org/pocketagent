import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DocFileEntry, ObsidianVaultConfig } from '@pocketagent/protocol';
import { createNewKanbanBoardMarkdown } from '@pocketagent/protocol';
import * as markdownModule from '../agent/markdown.js';
import { DEFAULT_HOST } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { registerBuiltInNoteViews } from '../notes/register-views.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';
import { VaultFileTree } from './VaultFileTree.js';

vi.mock('../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof markdownModule>('../agent/markdown.js');
  return {
    ...actual,
    // In Node SSR tests without DOMPurify's browser DOM, delegate to `markdownToHtml`.
    renderMarkdown: actual.markdownToHtml,
  };
});

import KanbanBoardView from './KanbanBoardView.js';

const SAMPLE_BOARD_MD = [
  '---',
  '',
  'kanban-plugin: basic',
  '',
  '---',
  '',
  '## Backlog',
  '',
  '- [ ] Ship **Kanban** with [[Design/Board|Board Spec]] #v2 [due:: 2020-01-15] [priority:: high]',
  '    Indented detail line for card',
  '- [ ] Upcoming item [due:: 2099-12-31] [priority:: low]',
  '',
  '## Done',
  '',
  '**Complete**',
  '- [x] Completed task [due:: 2020-01-01]',
  '',
  '***',
  '',
  '## Archive',
  '',
  '- [x] Archived item',
  '',
  '%% kanban:settings',
  '```',
  '{"kanban-plugin":"basic","list-collapse":[false,false]}',
  '```',
  '%%',
  '',
].join('\n');

const ENTRIES: DocFileEntry[] = [
  {
    path: 'Boards/Project.md',
    name: 'Project.md',
    isDir: false,
    size: 512,
    mtimeMs: 1_700_000_000_000,
    kind: 'text',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  },
  {
    path: 'Design/Board.md',
    name: 'Board.md',
    isDir: false,
    size: 128,
    mtimeMs: 1_700_000_000_000,
    kind: 'text',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  },
];

const DEFAULT_OBSIDIAN_CONFIG: ObsidianVaultConfig = {
  newFileLocation: 'root',
  newFileFolderPath: '',
  attachmentFolderPath: '',
  dailyNotes: null,
  linkStyle: 'wikilink',
};

describe('PA-206: Kanban view registry & KanbanBoardView', () => {
  it('registers Kanban view for kanban-plugin frontmatter (basic and board) with no PA format stamp', () => {
    registerBuiltInNoteViews();

    const basicMatch = defaultNoteViewRegistry.matchNoteView(
      'Boards/Work.md',
      parseFrontmatter('---\nkanban-plugin: basic\n---\n\n## Todo\n'),
    );
    expect(basicMatch?.id).toBe('kanban-board');
    expect(basicMatch?.formatVersion).toBeUndefined();

    const boardMatch = defaultNoteViewRegistry.matchNoteView(
      'Boards/New.md',
      parseFrontmatter(createNewKanbanBoardMarkdown()),
    );
    expect(boardMatch?.id).toBe('kanban-board');

    const regularMatch = defaultNoteViewRegistry.matchNoteView(
      'Notes/Plain.md',
      parseFrontmatter('---\ntitle: Hello\n---\n\nBody\n'),
    );
    expect(regularMatch).toBeNull();
  });

  it('renders lanes, inline Markdown, wikilinks, tags, priority, overdue due highlight, Archive toggle, and New task button without writing', () => {
    const onChangeContent = vi.fn();
    const onNoteSaved = vi.fn();
    const fm = parseFrontmatter(SAMPLE_BOARD_MD);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <KanbanBoardView
          vaultId="vault_1"
          path="Boards/Project.md"
          content={SAMPLE_BOARD_MD}
          version="sha256-initial"
          frontmatter={fm}
          entries={ENTRIES}
          vaultConfig={null}
          onChangeContent={onChangeContent}
          onNoteSaved={onNoteSaved}
        />
      </HostProvider>,
    );

    // Lanes and Complete marker
    expect(html).toContain('data-kanban-lane="Backlog"');
    expect(html).toContain('data-kanban-lane="Done"');
    expect(html).toContain('kanban-lane-complete-badge');

    // Inline Markdown, wikilink, tag, continuation line
    expect(html).toContain('<strong>Kanban</strong>');
    expect(html).toContain('data-note-path="Design/Board.md"');
    expect(html).toContain('Board Spec');
    expect(html).toContain('data-note-tag="v2"');
    expect(html).toContain('Indented detail line for card');

    // Overdue highlighting on unchecked past-due card, and NOT overdue on future/completed cards
    expect(html).toContain('kanban-due--overdue');
    expect(html).toContain('data-overdue="true"');
    expect(html).toContain('2020-01-15');
    expect(html).toContain('kanban-due--upcoming');
    expect(html).toContain('kanban-due--done');

    // Priority chip
    expect(html).toContain('kanban-priority--high');
    expect(html).toContain('High');

    // Toolbar actions: New task, Add lane, Archive (1)
    expect(html).toContain('New task');
    expect(html).toContain('Add lane');
    expect(html).toContain('Archive (1)');

    // Opening with no edits triggers zero writes
    expect(onChangeContent).not.toHaveBeenCalled();
    expect(onNoteSaved).not.toHaveBeenCalled();
    expect(markdownModule.markdownToHtml).toBeTypeOf('function');
  });

  it('renders the New board button in VaultFileTree toolbar when onCreateBoard is provided', () => {
    const html = renderToStaticMarkup(
      <VaultFileTree
        entries={ENTRIES}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
        onCreateBoard={vi.fn(async () => undefined)}
        onCreateFolder={vi.fn(async () => undefined)}
        onPreviewRename={vi.fn(async () => ({
          fromPath: 'a.md',
          toPath: 'b.md',
          isDir: false,
          linkStyle: 'wikilink' as const,
          movedFileCount: 1,
          affectedNoteCount: 0,
          affectedNotes: [],
          totalLinkUpdates: 0,
        }))}
        onRenameEntry={vi.fn(async () => undefined)}
        onDeleteEntry={vi.fn(async () => undefined)}
        onRestoreTrash={vi.fn(async () => undefined)}
        onUploadAttachment={vi.fn(async () => undefined)}
      />,
    );
    expect(html).toContain('New Kanban board');
  });
});
