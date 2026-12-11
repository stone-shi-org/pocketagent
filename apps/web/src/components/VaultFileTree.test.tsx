import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DocFileEntry,
  DocWorkspaceTruncationReason,
  ObsidianVaultConfig,
} from '@pocketagent/protocol';
import { saveVaultCollapsedDirs } from '../notes/vault-tree-pref.js';
import {
  computeContextMenuPosition,
  resolveVaultDropTarget,
  VaultFileTree,
  VIRTUAL_STARRED_DIR_KEY,
} from './VaultFileTree.js';

function fakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

const DEFAULT_OBSIDIAN_CONFIG: ObsidianVaultConfig = {
  newFileLocation: 'root',
  newFileFolderPath: '',
  attachmentFolderPath: '',
  dailyNotes: null,
  linkStyle: 'wikilink',
};

function renderTree(
  truncated: boolean,
  truncationReason: DocWorkspaceTruncationReason | null,
  maxEntries: number | null = 50_000,
): string {
  return renderToStaticMarkup(
    <VaultFileTree
      entries={[]}
      obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
      selectedPath={null}
      trashEntries={[]}
      trashOpen={false}
      truncated={truncated}
      truncationReason={truncationReason}
      maxEntries={maxEntries}
      onToggleTrash={vi.fn()}
      onSelectFile={vi.fn()}
      onCreateNote={vi.fn(async () => undefined)}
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
}

describe('VaultFileTree truncation banner (PA-188)', () => {
  it('renders distinct accurate messages for max_entries, max_depth, and read_error', () => {
    expect(renderTree(false, null)).not.toContain('vault-truncated-banner');

    const entriesHtml = renderTree(true, 'max_entries', 50_000);
    expect(entriesHtml).toContain('vault-truncated-banner');
    expect(entriesHtml).toContain('50,000');
    expect(entriesHtml).toContain('display limit');

    const depthHtml = renderTree(true, 'max_depth', 50_000);
    expect(depthHtml).toContain('vault-truncated-banner');
    expect(depthHtml).toContain('maximum folder depth');
    expect(depthHtml).not.toContain('display limit');

    const readErrHtml = renderTree(true, 'read_error', 50_000);
    expect(readErrHtml).toContain('vault-truncated-banner');
    expect(readErrHtml).toContain('permissions or I/O errors');
    expect(readErrHtml).not.toContain('display limit');
  });

  it('omits the outer toolbar and hides the filter input by default in embedded sidebar mode (PA-201)', () => {
    const html = renderToStaticMarkup(
      <VaultFileTree
        embedded
        entries={[]}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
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
    expect(html).toContain('vault-tree--embedded');
    expect(html).not.toContain('vault-tree-toolbar');
    expect(html).not.toContain('vault-tree-filter');
  });
});

describe('computeContextMenuPosition (PA-201)', () => {
  it('places menu below trigger when space allows and flips upward near viewport bottom', () => {
    const below = computeContextMenuPosition(
      { top: 120, bottom: 144, right: 260 },
      { width: 1280, height: 800 },
      216,
    );
    expect(below).toEqual({ left: 72, top: 148, openUpward: false });

    const above = computeContextMenuPosition(
      { top: 740, bottom: 764, right: 260 },
      { width: 1280, height: 800 },
      216,
    );
    expect(above).toEqual({ left: 72, bottom: 64, openUpward: true });
  });

  it('clamps horizontal coordinates inside viewport margins', () => {
    const clampedLeft = computeContextMenuPosition(
      { top: 100, bottom: 120, right: 40 },
      { width: 1280, height: 800 },
      140,
    );
    expect(clampedLeft.left).toBe(8);
  });
});

describe('VaultFileTree drag-and-drop moves', () => {
  it('resolves valid file and folder drops across folders, sibling files, and vault root', () => {
    // Move root file into folder
    expect(resolveVaultDropTarget('Test1.md', false, 'Interview', true)).toEqual({
      targetDir: 'Interview',
      toPath: 'Interview/Test1.md',
    });

    // Move root file onto a file inside Interview -> lands in Interview/
    expect(resolveVaultDropTarget('Test1.md', false, 'Interview/Notes.md', false)).toEqual({
      targetDir: 'Interview',
      toPath: 'Interview/Test1.md',
    });

    // Move nested file back to vault root (explicit root drop or root file drop)
    expect(resolveVaultDropTarget('Interview/Test1.md', false, null, true)).toEqual({
      targetDir: '',
      toPath: 'Test1.md',
    });
    expect(resolveVaultDropTarget('Interview/Test1.md', false, 'README.md', false)).toEqual({
      targetDir: '',
      toPath: 'Test1.md',
    });

    // Move folder into another folder (including shared-prefix sibling folder)
    expect(resolveVaultDropTarget('Interview', true, 'Archive', true)).toEqual({
      targetDir: 'Archive',
      toPath: 'Archive/Interview',
    });
    expect(resolveVaultDropTarget('Interview', true, 'Interview2', true)).toEqual({
      targetDir: 'Interview2',
      toPath: 'Interview2/Interview',
    });

    // Move nested folder back to root
    expect(resolveVaultDropTarget('Archive/Interview', true, null, true)).toEqual({
      targetDir: '',
      toPath: 'Interview',
    });
  });

  it('rejects no-op drops and dropping a folder into itself or a descendant', () => {
    // Same parent (no-op)
    expect(resolveVaultDropTarget('Test1.md', false, null, true)).toBeNull();
    expect(resolveVaultDropTarget('Interview/Test1.md', false, 'Interview', true)).toBeNull();
    expect(resolveVaultDropTarget('Interview/Test1.md', false, 'Interview/Other.md', false)).toBeNull();

    // Folder into self or descendant
    expect(resolveVaultDropTarget('Interview', true, 'Interview', true)).toBeNull();
    expect(resolveVaultDropTarget('Interview', true, 'Interview/Sub', true)).toBeNull();
    expect(resolveVaultDropTarget('Interview', true, 'Interview/Sub/Note.md', false)).toBeNull();
  });

  it('marks rendered file and folder tree rows as draggable', () => {
    const makeEntry = (
      overrides: Pick<DocFileEntry, 'path' | 'name' | 'isDir' | 'size' | 'mtimeMs'>,
    ): DocFileEntry => ({
      ...overrides,
      kind: overrides.isDir ? 'other' : 'text',
      extractStatus: 'none',
      extractError: null,
      extractedChars: null,
      pages: null,
      totalPages: null,
      truncated: false,
    });
    const html = renderToStaticMarkup(
      <VaultFileTree
        entries={[
          makeEntry({ path: 'Interview', name: 'Interview', isDir: true, size: 0, mtimeMs: 1 }),
          makeEntry({ path: 'Test1.md', name: 'Test1.md', isDir: false, size: 12, mtimeMs: 2 }),
        ]}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
        onCreateFolder={vi.fn(async () => undefined)}
        onPreviewRename={vi.fn(async () => ({
          fromPath: 'Test1.md',
          toPath: 'Interview/Test1.md',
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

    const draggableCount = (html.match(/draggable="true"/g) ?? []).length;
    expect(draggableCount).toBe(2);
  });

  it('reserves a caret column on both folders and files and wraps non-empty folder children for indent guides', () => {
    const makeEntry = (
      overrides: Pick<DocFileEntry, 'path' | 'name' | 'isDir' | 'size' | 'mtimeMs'>,
    ): DocFileEntry => ({
      ...overrides,
      kind: overrides.isDir ? 'other' : 'text',
      extractStatus: 'none',
      extractError: null,
      extractedChars: null,
      pages: null,
      totalPages: null,
      truncated: false,
    });
    const html = renderToStaticMarkup(
      <VaultFileTree
        entries={[
          makeEntry({ path: 'Topics', name: 'Topics', isDir: true, size: 0, mtimeMs: 1 }),
          makeEntry({ path: 'Topics/Architecture.md', name: 'Architecture.md', isDir: false, size: 10, mtimeMs: 2 }),
          makeEntry({ path: 'EmptyFolder', name: 'EmptyFolder', isDir: true, size: 0, mtimeMs: 3 }),
          makeEntry({ path: 'Welcome.md', name: 'Welcome.md', isDir: false, size: 12, mtimeMs: 4 }),
        ]}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
        onCreateFolder={vi.fn(async () => undefined)}
        onPreviewRename={vi.fn(async () => ({
          fromPath: 'Welcome.md',
          toPath: 'Topics/Welcome.md',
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

    // Every tree row (2 folders + 2 files) gets a caret slot for vertical icon/label alignment
    expect((html.match(/class="vault-tree-caret-slot"/g) ?? []).length).toBe(4);
    // Only non-empty expanded folder (`Topics`) renders the `.vault-tree-children` group wrapper
    expect((html.match(/class="vault-tree-children"/g) ?? []).length).toBe(1);
    expect(html).toContain('data-tree-path="Topics"');
    expect(html).toContain('data-tree-path="Topics/Architecture.md"');
    expect(html).toContain('--vault-tree-depth:1');
  });
});

describe('VaultFileTree persisted folder expand/collapse state', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const makeEntry = (
    overrides: Pick<DocFileEntry, 'path' | 'name' | 'isDir' | 'size' | 'mtimeMs'>,
  ): DocFileEntry => ({
    ...overrides,
    kind: overrides.isDir ? 'other' : 'text',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  });

  const sampleEntries: DocFileEntry[] = [
    makeEntry({ path: 'Topics', name: 'Topics', isDir: true, size: 0, mtimeMs: 1 }),
    makeEntry({ path: 'Topics/Architecture.md', name: 'Architecture.md', isDir: false, size: 10, mtimeMs: 2 }),
    makeEntry({ path: 'Projects', name: 'Projects', isDir: true, size: 0, mtimeMs: 3 }),
    makeEntry({ path: 'Projects/Plan.md', name: 'Plan.md', isDir: false, size: 12, mtimeMs: 4 }),
  ];

  function renderVault(hostId?: string, vaultId?: string): string {
    return renderToStaticMarkup(
      <VaultFileTree
        hostId={hostId}
        vaultId={vaultId}
        entries={sampleEntries}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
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
  }

  it('restores collapsed folders for the matching (hostId, vaultId) and keeps other folders expanded', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    saveVaultCollapsedDirs('host-a', 'vault-1', ['Topics']);

    const html = renderVault('host-a', 'vault-1');
    expect(html).toContain('data-tree-path="Topics"');
    expect(html).not.toContain('data-tree-path="Topics/Architecture.md"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('project-caret closed');

    // Sibling folder not in collapsed set stays expanded
    expect(html).toContain('data-tree-path="Projects"');
    expect(html).toContain('data-tree-path="Projects/Plan.md"');

    // Different vault or host does not inherit host-a/vault-1 collapsed state
    const otherVaultHtml = renderVault('host-a', 'vault-2');
    expect(otherVaultHtml).toContain('data-tree-path="Topics/Architecture.md"');
    expect(otherVaultHtml).not.toContain('project-caret closed');

    const otherHostHtml = renderVault('host-b', 'vault-1');
    expect(otherHostHtml).toContain('data-tree-path="Topics/Architecture.md"');
    expect(otherHostHtml).not.toContain('project-caret closed');
  });
});

describe('VaultFileTree note pins and virtual Starred directory', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const makeEntry = (
    overrides: Pick<DocFileEntry, 'path' | 'name' | 'isDir' | 'size' | 'mtimeMs'> &
      Partial<Pick<DocFileEntry, 'pinned' | 'starred'>>,
  ): DocFileEntry => ({
    ...overrides,
    kind: overrides.isDir ? 'other' : 'text',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  });

  const renderWithEntries = (
    entries: DocFileEntry[],
    opts?: { pinnedOnly?: boolean; hostId?: string; vaultId?: string },
  ): string =>
    renderToStaticMarkup(
      <VaultFileTree
        hostId={opts?.hostId}
        vaultId={opts?.vaultId}
        entries={entries}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        pinnedOnly={opts?.pinnedOnly}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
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
        onTogglePin={vi.fn(async () => undefined)}
        onToggleStar={vi.fn(async () => undefined)}
      />,
    );

  it('lists starred notes in a virtual Starred directory without removing them from the actual tree', () => {
    const entries: DocFileEntry[] = [
      makeEntry({ path: 'Work', name: 'Work', isDir: true, size: 0, mtimeMs: 1 }),
      makeEntry({ path: 'Work/README.md', name: 'README.md', isDir: false, size: 10, mtimeMs: 2, starred: true }),
      makeEntry({ path: 'Personal', name: 'Personal', isDir: true, size: 0, mtimeMs: 3 }),
      makeEntry({
        path: 'Personal/README.md',
        name: 'README.md',
        isDir: false,
        size: 12,
        mtimeMs: 4,
        starred: true,
        pinned: true,
      }),
      makeEntry({ path: 'Scratch.md', name: 'Scratch.md', isDir: false, size: 5, mtimeMs: 5 }),
    ];

    const html = renderWithEntries(entries);
    expect(html).toContain('data-virtual-dir="starred"');
    expect(html).toContain('>Starred</span>');
    expect(html).toContain('class="vault-virtual-dir-count">2</span>');
    expect(html).toContain('data-starred-virtual-path="Work/README.md"');
    expect(html).toContain('data-starred-virtual-path="Personal/README.md"');
    // Disambiguates duplicate names inside Starred with parent folder hints
    expect(html).toContain('class="vault-tree-starred-dir-hint" title="Work">Work</span>');
    expect(html).toContain('class="vault-tree-starred-dir-hint" title="Personal">Personal</span>');
    // Actual tree still contains both starred notes
    expect(html).toContain('data-tree-path="Work/README.md"');
    expect(html).toContain('data-tree-path="Personal/README.md"');
    expect(html).toContain('data-tree-path="Scratch.md"');
    // Pin and star button states are rendered
    expect(html).toContain('vault-tree-mark-btn--star starred');
    expect(html).toContain('vault-tree-mark-btn--pin pinned');
  });

  it('omits the virtual Starred directory when no notes are starred and persists its collapsed state', () => {
    const unstarred: DocFileEntry[] = [
      makeEntry({ path: 'Only.md', name: 'Only.md', isDir: false, size: 5, mtimeMs: 1 }),
    ];
    expect(renderWithEntries(unstarred)).not.toContain('data-virtual-dir="starred"');

    vi.stubGlobal('localStorage', fakeStorage());
    saveVaultCollapsedDirs('host-a', 'vault-1', [VIRTUAL_STARRED_DIR_KEY]);
    const starred: DocFileEntry[] = [
      makeEntry({ path: 'Only.md', name: 'Only.md', isDir: false, size: 5, mtimeMs: 1, starred: true }),
    ];
    const collapsedHtml = renderWithEntries(starred, { hostId: 'host-a', vaultId: 'vault-1' });
    expect(collapsedHtml).toContain('data-virtual-dir="starred"');
    expect(collapsedHtml).not.toContain('data-starred-virtual-path="Only.md"');
    expect(collapsedHtml).toContain('data-tree-path="Only.md"');
  });

  it('filters to pinned notes and expands collapsed parent folders when pinnedOnly is active', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    saveVaultCollapsedDirs('host-a', 'vault-1', ['Topics']);

    const entries: DocFileEntry[] = [
      makeEntry({ path: 'Topics', name: 'Topics', isDir: true, size: 0, mtimeMs: 1 }),
      makeEntry({
        path: 'Topics/Pinned.md',
        name: 'Pinned.md',
        isDir: false,
        size: 10,
        mtimeMs: 2,
        pinned: true,
        starred: true,
      }),
      makeEntry({ path: 'Topics/Other.md', name: 'Other.md', isDir: false, size: 10, mtimeMs: 3 }),
      makeEntry({ path: 'UnpinnedDir', name: 'UnpinnedDir', isDir: true, size: 0, mtimeMs: 4 }),
      makeEntry({ path: 'UnpinnedDir/Note.md', name: 'Note.md', isDir: false, size: 10, mtimeMs: 5 }),
    ];

    const html = renderWithEntries(entries, { pinnedOnly: true, hostId: 'host-a', vaultId: 'vault-1' });
    expect(html).toContain('data-tree-path="Topics"');
    expect(html).toContain('data-tree-path="Topics/Pinned.md"');
    expect(html).not.toContain('data-tree-path="Topics/Other.md"');
    expect(html).not.toContain('data-tree-path="UnpinnedDir"');
    expect(html).not.toContain('data-virtual-dir="starred"');
  });

  it('renders Empty trash and permanent-delete actions in Trash view when handlers are provided', () => {
    const trashItem = {
      relPath: 'Old/Scratch.md',
      name: 'Scratch.md',
      size: 42,
      deletedAt: 1_700_000_000_000,
      actor: 'user',
      chatId: null,
      versionId: 'ver-trash-1',
      sha256: 'a'.repeat(64),
      summary: 'Moved to trash',
    };

    const nonEmptyHtml = renderToStaticMarkup(
      <VaultFileTree
        entries={[]}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[trashItem]}
        trashOpen={true}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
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
        onDeleteTrashItem={vi.fn(async () => undefined)}
        onEmptyTrash={vi.fn(async () => undefined)}
        onUploadAttachment={vi.fn(async () => undefined)}
      />,
    );
    expect(nonEmptyHtml).toContain('Empty trash');
    expect(nonEmptyHtml).toContain('Delete Old/Scratch.md permanently');
    expect(nonEmptyHtml).toContain('Restore');

    const emptyHtml = renderToStaticMarkup(
      <VaultFileTree
        entries={[]}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={true}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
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
        onDeleteTrashItem={vi.fn(async () => undefined)}
        onEmptyTrash={vi.fn(async () => undefined)}
        onUploadAttachment={vi.fn(async () => undefined)}
      />,
    );
    expect(emptyHtml).toContain('Trash is empty.');
    expect(emptyHtml).not.toContain('Empty trash');
  });
});
