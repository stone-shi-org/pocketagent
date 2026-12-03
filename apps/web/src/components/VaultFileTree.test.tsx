import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DocWorkspaceTruncationReason, ObsidianVaultConfig } from '@pocketagent/protocol';
import { computeContextMenuPosition, VaultFileTree } from './VaultFileTree.js';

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
