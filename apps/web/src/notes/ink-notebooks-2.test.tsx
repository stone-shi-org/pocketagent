import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  appendNoteContextToPrompt,
  parseNoteContextBlock,
} from '@pocketagent/protocol';
import { markdownToHtml } from '../agent/markdown.js';
import { handleCodeBlockClick } from '../agent/code-blocks.js';
import {
  NotebookPlacementApprovalPreview,
  notebookPlacementPreviewFromToolInput,
} from '../components/NotebookPlacementApprovalPreview.js';
import { PendingNoteContextChips, SentNoteContextChips } from '../components/FileChips.js';
import { buildEffectiveNotePromptContext, type ActiveNoteContext } from './note-context.js';
import type { NoteRenderContext } from './note-markdown.js';

describe('PA-297 Web integration: inline stickers, approval preview, page chip & links', () => {
  it('renders Assets/clipart and small .svg embeds inline in text notes (![[x.svg|48]])', () => {
    const ctx: NoteRenderContext = {
      sourcePath: 'Journal/Trip.md',
      entries: [
        {
          path: 'Assets/clipart/airplane.svg',
          name: 'airplane.svg',
          kind: 'other',
          isDir: false,
          size: 420,
          extractedChars: null,
          truncated: false,
          extractError: null,
          extractStatus: 'none',
          pages: null,
          totalPages: null,
          mtimeMs: 1,
        },
        {
          path: 'Assets/photos/osaka.png',
          name: 'osaka.png',
          kind: 'other',
          isDir: false,
          size: 5000,
          extractedChars: null,
          truncated: false,
          extractError: null,
          extractStatus: 'none',
          pages: null,
          totalPages: null,
          mtimeMs: 1,
        },
      ],
      resolveDownloadUrl: (p) => `/download/${encodeURIComponent(p)}`,
    };

    const html = markdownToHtml(
      'Fly to Osaka ![[airplane.svg|48]] and see ![[osaka.png|320]]',
      null,
      ctx,
    );
    expect(html).toContain('<span class="note-embed note-embed-inline-sticker">');
    expect(html).toContain('width="48"');
    // Normal photo still renders as block figure
    expect(html).toContain('<figure class="note-embed note-embed-image">');
  });

  it('attaches current notebook page chip and round-trips [Current page: ...] prefix', () => {
    const active: ActiveNoteContext = {
      notePath: 'Planners/2026 Planner.ink.md',
      includeNotePath: true,
      selection: null,
      includeSelection: false,
      notebookPage: { page: 42, date: '2026-12-20', view: 'day', label: 'Dec 20' },
    };

    const effective = buildEffectiveNotePromptContext(active);
    expect(effective?.notebookPage?.page).toBe(42);
    expect(effective?.notebookPage?.date).toBe('2026-12-20');

    const chipsMarkup = renderToStaticMarkup(<PendingNoteContextChips context={active} />);
    expect(chipsMarkup).toContain('Page 42');
    expect(chipsMarkup).toContain('2026-12-20 · day');

    const sentMarkup = renderToStaticMarkup(<SentNoteContextChips context={effective!} />);
    expect(sentMarkup).toContain('Page 42');

    const wire = appendNoteContextToPrompt('Where is my next trip?', effective!);
    expect(wire).toContain('[Current page: page 42');
    const parsed = parseNoteContextBlock(wire);
    expect(parsed.noteContext?.notebookPage?.page).toBe(42);
    expect(parsed.noteContext?.notebookPage?.date).toBe('2026-12-20');
  });

  it('renders batched NotebookPlacementApprovalPreview with mini page, region, obstacles & partial deselection', () => {
    const preview = notebookPlacementPreviewFromToolInput('place_stickers', {
      _notebookPlacementPreview: {
        kind: 'place_stickers',
        vaultId: 'v1',
        vaultName: 'Personal',
        notebookPath: 'Planners/2026.ink.md',
        pages: [
          {
            page: 12,
            widthPt: 612,
            heightPt: 792,
            date: '2026-12-20',
            view: 'day',
            regions: [
              { id: 'r1', kind: 'day-cell', date: '2026-12-20', rect: { xPt: 40, yPt: 80, widthPt: 200, heightPt: 180 } },
            ],
            existingStickers: [],
            existingTextBoxes: [],
            strokeBounds: [{ xPt: 50, yPt: 90, widthPt: 80, heightPt: 20 }],
          },
        ],
        placements: [
          {
            index: 0,
            page: 12,
            date: '2026-12-20',
            view: 'day',
            stickerId: 'starter-lantern',
            stickerName: 'Red Lantern',
            stickerFormat: 'svg',
            thumbnailDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            rect: { xPt: 180, yPt: 200, widthPt: 40, heightPt: 40 },
            labelRect: null,
            regionKind: 'day-cell',
          },
          {
            index: 1,
            page: 12,
            date: '2026-12-25',
            view: 'day',
            stickerId: 'starter-tree',
            stickerName: 'Pine Tree',
            stickerFormat: 'svg',
            thumbnailDataUrl: null,
            rect: { xPt: 280, yPt: 200, widthPt: 40, heightPt: 40 },
            labelRect: null,
            regionKind: 'day-cell',
          },
        ],
      },
    });
    expect(preview).not.toBeNull();
    const html = renderToStaticMarkup(
      <NotebookPlacementApprovalPreview
        preview={preview!}
        selectedIndices={new Set([0])}
        onToggleIndex={() => {}}
      />,
    );
    expect(html).toContain('1 of 2 stickers');
    expect(html).toContain('Red Lantern');
    expect(html).toContain('Pine Tree');
    expect(html).toContain('pa-nb-preview-sticker included');
    expect(html).toContain('pa-nb-preview-sticker excluded');
  });

  it('preserves Hub #/h/<hostId>/ prefix when clicking markdown notebook deep links', () => {
    const prevHash = '#/h/dev01/notes/v1/Planners/2026.ink.md';
    let assignedHash = prevHash;
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          get hash() {
            return assignedHash;
          },
          set hash(v: string) {
            assignedHash = v;
          },
        },
      },
    });

    try {
      let prevented = false;
      const anchor = {
        getAttribute: (name: string) => (name === 'href' ? '#/notes/v1/Planners/2026.ink.md?date=2026-12-20' : null),
      };
      const fakeEvent = {
        preventDefault: () => {
          prevented = true;
        },
        target: {
          closest: (sel: string) => (sel.includes('#/notes/') ? anchor : null),
        },
      } as unknown as MouseEvent;
      handleCodeBlockClick(fakeEvent);
      expect(prevented).toBe(true);
      expect(assignedHash).toBe('#/h/dev01/notes/v1/Planners/2026.ink.md?date=2026-12-20');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });
});
