import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorState } from '@codemirror/state';
import {
  createNewExcalidrawContent,
  DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
  parseExcalidrawDocument,
  type DocFileEntry,
  type ObsidianVaultConfig,
} from '@pocketagent/protocol';
import type * as markdownModule from '../agent/markdown.js';
import { DEFAULT_HOST } from '../api/host.js';
import type * as mediaQueryModule from '../hooks/useMediaQuery.js';
import { HostProvider } from '../hosts/HostContext.js';
import {
  buildLivePreviewBlockLayout,
  livePreviewContextField,
} from '../notes/cm-live-preview.js';
import {
  renderExcalidrawStaticSvg,
  renderExcalidrawStaticSvgDataUrl,
  sanitizeExcalidrawSvg,
} from '../notes/excalidraw-svg.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { extractEmbeddedNotePaths } from '../notes/note-markdown.js';
import { registerBuiltInNoteViews } from '../notes/register-views.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';
import { resolveWikilinkTarget } from '../notes/wikilink-resolver.js';

vi.mock('../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof markdownModule>('../agent/markdown.js');
  return {
    ...actual,
    // In Node SSR tests without DOMPurify's browser DOM, delegate to `markdownToHtml`.
    renderMarkdown: actual.markdownToHtml,
  };
});

const mockIsDesktop = vi.fn<() => boolean>(() => true);
vi.mock('../hooks/useMediaQuery.js', async () => {
  const actual = await vi.importActual<typeof mediaQueryModule>('../hooks/useMediaQuery.js');
  return {
    ...actual,
    useIsDesktop: () => mockIsDesktop(),
  };
});

import { markdownToHtml } from '../agent/markdown.js';
import ExcalidrawView, { ExcalidrawCorruptFallback } from './ExcalidrawView.js';
import { VaultFileTree } from './VaultFileTree.js';

function file(filePath: string): DocFileEntry {
  return {
    path: filePath,
    name: filePath.split('/').pop() ?? filePath,
    isDir: false,
    size: 128,
    mtimeMs: 1_700_000_000_000,
    kind: filePath.endsWith('.md') ? 'text' : 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

const DEFAULT_OBSIDIAN_CONFIG: ObsidianVaultConfig = {
  newFileLocation: 'root',
  newFileFolderPath: '',
  attachmentFolderPath: 'Attachments',
  linkStyle: 'wikilink',
  dailyNotes: null,
};

const SAMPLE_ENTRIES: DocFileEntry[] = [
  file('Notes/Overview.md'),
  file('Excalidraw/Arch.excalidraw.md'),
  file('Excalidraw/Plain.excalidraw'),
  file('Excalidraw/NoExtDrawing.md'),
];

function makeSampleDrawingMd(): string {
  const base = createNewExcalidrawContent({
    ...DEFAULT_OBSIDIAN_EXCALIDRAW_CONFIG,
    compress: false,
  });
  return base.replace(
    '"elements": []',
    '"elements": [{"id":"r1","type":"rectangle","x":10,"y":20,"width":140,"height":80,"strokeColor":"#1e1e1e","backgroundColor":"#a5d8ff","strokeWidth":2,"opacity":100,"isDeleted":false},{"id":"t1","type":"text","x":25,"y":50,"width":100,"height":20,"strokeColor":"#1e1e1e","text":"<script>alert(1)</script>","fontSize":16,"isDeleted":false}]',
  );
}

describe('PA-209: Excalidraw view registration, SVG embeds, sanitization & creation UI', () => {
  beforeEach(() => {
    mockIsDesktop.mockReturnValue(true);
  });

  it('registers Excalidraw view for .excalidraw.md, .excalidraw, and excalidraw-plugin frontmatter without a PA stamp', () => {
    registerBuiltInNoteViews();

    const mdMatch = defaultNoteViewRegistry.matchNoteView(
      'Excalidraw/Arch.excalidraw.md',
      parseFrontmatter('---\nexcalidraw-plugin: parsed\n---\n'),
    );
    expect(mdMatch?.id).toBe('excalidraw');
    expect(mdMatch?.formatVersion).toBeUndefined();

    const plainMatch = defaultNoteViewRegistry.matchNoteView(
      'Excalidraw/Plain.excalidraw',
      parseFrontmatter('{"type":"excalidraw","elements":[]}'),
    );
    expect(plainMatch?.id).toBe('excalidraw');
    expect(defaultNoteViewRegistry.hasExtensionMatch('Excalidraw/Plain.excalidraw')).toBe(true);

    const fmOnlyMatch = defaultNoteViewRegistry.matchNoteView(
      'Excalidraw/NoExtDrawing.md',
      parseFrontmatter('---\nexcalidraw-plugin: parsed\n---\n'),
    );
    expect(fmOnlyMatch?.id).toBe('excalidraw-frontmatter');
    expect(fmOnlyMatch?.formatVersion).toBeUndefined();
  });

  it('resolves ![[Arch.excalidraw]] wikilink targets to Excalidraw/Arch.excalidraw.md', () => {
    const hitMd = resolveWikilinkTarget('Arch.excalidraw', SAMPLE_ENTRIES, 'Notes/Overview.md');
    expect(hitMd.resolved).toBe(true);
    if (hitMd.resolved) {
      expect(hitMd.path).toBe('Excalidraw/Arch.excalidraw.md');
    }

    const hitPlain = resolveWikilinkTarget('Plain.excalidraw', SAMPLE_ENTRIES, 'Notes/Overview.md');
    expect(hitPlain.resolved).toBe(true);
    if (hitPlain.resolved) {
      expect(hitPlain.path).toBe('Excalidraw/Plain.excalidraw');
    }
  });

  it('extracts both wikilink and Markdown Excalidraw embeds in extractEmbeddedNotePaths', () => {
    const md = [
      'See ![[Arch.excalidraw]] and ![[Plain.excalidraw]]',
      'And ![Diagram](../Excalidraw/Arch.excalidraw.md)',
    ].join('\n');

    const paths = extractEmbeddedNotePaths(md, SAMPLE_ENTRIES, 'Notes/Overview.md');
    expect(paths).toContain('Excalidraw/Arch.excalidraw.md');
    expect(paths).toContain('Excalidraw/Plain.excalidraw');
  });

  it('sanitizes untrusted SVG markup (strips script, foreignObject, event handlers, external/javascript URIs)', () => {
    const hostile = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<script>alert("xss")</script>',
      '<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(2) /></body></foreignObject>',
      '<style>@import url("https://evil.example/a.css"); .x { fill: url(https://evil.example/x); clip-path: url(#safeClip); }</style>',
      '<rect x="0" y="0" width="50" height="50" onclick="evil()" fill="#fff" />',
      '<image href="javascript:alert(3)" width="10" height="10" />',
      '<image xlink:href="https://evil.example/tracker.png" width="10" height="10" />',
      '<image href="data:image/svg+xml;base64,PHN2Zz4=" width="10" height="10" />',
      '<image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10" />',
      '</svg>',
    ].join('');

    const clean = sanitizeExcalidrawSvg(hostile);
    expect(clean).toContain('<rect');
    expect(clean).toContain('url(#safeClip)');
    expect(clean).toContain('data:image/png;base64,iVBORw0KGgo=');
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/<foreignobject/i);
    expect(clean).not.toMatch(/\bonload=/i);
    expect(clean).not.toMatch(/\bonclick=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/https:\/\/evil\.example/i);
    expect(clean).not.toMatch(/data:image\/svg\+xml/i);
    expect(clean).not.toMatch(/@import/i);
  });

  it('renders static SVG preview with XML-escaped text and CSP-safe data:image/svg+xml img in Read mode', () => {
    const drawingMd = makeSampleDrawingMd();
    const parsed = parseExcalidrawDocument(drawingMd, { filePath: 'Excalidraw/Arch.excalidraw.md' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const svg = renderExcalidrawStaticSvg(parsed.scene);
    expect(svg).toContain('<rect');
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(svg).not.toContain('<script>');

    const dataUrl = renderExcalidrawStaticSvgDataUrl(parsed.scene);
    expect(dataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

    const embedded = new Map<string, string>([['Excalidraw/Arch.excalidraw.md', drawingMd]]);
    const html = markdownToHtml('![[Arch.excalidraw|420]]', null, {
      entries: SAMPLE_ENTRIES,
      sourcePath: 'Notes/Overview.md',
      embeddedNotes: embedded,
      resolveDownloadUrl: (p) => `/download?path=${encodeURIComponent(p)}`,
    });

    expect(html).toContain('class="note-embed note-embed-excalidraw"');
    expect(html).toContain('data-embed-path="Excalidraw/Arch.excalidraw.md"');
    expect(html).toContain('data-note-path="Excalidraw/Arch.excalidraw.md"');
    expect(html).toContain('src="data:image/svg+xml;charset=utf-8,');
    expect(html).toContain('width="420"');
    // Must NEVER inject raw inline `<svg` into rendered markdown HTML.
    expect(html).not.toContain('<svg');
  });

  it('builds ExcalidrawEmbedWidget block decoration in CodeMirror Live Preview mode', () => {
    const drawingMd = makeSampleDrawingMd();
    const embedded = new Map<string, string>([['Excalidraw/Arch.excalidraw.md', drawingMd]]);
    const docText = '# Notes\n\n![[Arch.excalidraw]]\n\nEnd.';

    const state = EditorState.create({
      doc: docText,
      selection: { anchor: 0 }, // cursor on line 1, not on the embed line
      extensions: [
        livePreviewContextField.init(() => ({
          vaultId: 'v1',
          sourcePath: 'Notes/Overview.md',
          entries: SAMPLE_ENTRIES,
          aliasesByPath: new Map(),
          embeddedNotes: embedded,
          resolveDownloadUrl: (p) => `/download?path=${encodeURIComponent(p)}`,
          onNavigateNote: () => undefined,
          onCreateNote: () => undefined,
          onSelectTag: () => undefined,
        })),
      ],
    });

    const blockState = buildLivePreviewBlockLayout(state);
    const widgets: string[] = [];
    blockState.decorations.between(0, state.doc.length, (_from, _to, val) => {
      const w = (val.spec as { widget?: { constructor?: { name?: string }; targetPath?: string } }).widget;
      if (w?.constructor?.name) {
        widgets.push(`${w.constructor.name}:${w.targetPath ?? ''}`);
      }
    });
    expect(widgets).toContain('ExcalidrawEmbedWidget:Excalidraw/Arch.excalidraw.md');
  });

  it('renders ExcalidrawCorruptFallback with notice and Markdown/Source toggles on corrupt drawings', () => {
    const corrupt = '---\nexcalidraw-plugin: parsed\n---\n\n# Fallback Heading\n\nBody text.';
    const failure = parseExcalidrawDocument(corrupt, { filePath: 'Excalidraw/Corrupt.excalidraw.md' });
    expect(failure.ok).toBe(false);
    if (failure.ok) return;

    const html = renderToStaticMarkup(
      <ExcalidrawCorruptFallback
        path="Excalidraw/Corrupt.excalidraw.md"
        content={corrupt}
        failure={failure}
        noteRenderContext={{
          entries: SAMPLE_ENTRIES,
          sourcePath: 'Excalidraw/Corrupt.excalidraw.md',
          resolveDownloadUrl: (p) => p,
        }}
        onShowMarkdown={() => undefined}
        onShowSource={() => undefined}
      />,
    );

    expect(html).toContain('data-excalidraw-fallback="missing_drawing"');
    expect(html).toContain('Could not open Excalidraw drawing');
    expect(html).toContain('Fallback Heading');
    expect(html).toContain('Markdown');
    expect(html).toContain('Source');
  });

  it('renders ExcalidrawView corrupt fallback and phone view-only indicator cleanly', () => {
    mockIsDesktop.mockReturnValue(false);
    const corrupt = '---\nexcalidraw-plugin: parsed\n---\n\n## Broken\n';
    const corruptHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <ExcalidrawView
          vaultId="v1"
          path="Excalidraw/Broken.excalidraw.md"
          content={corrupt}
          version="v1"
          frontmatter={parseFrontmatter(corrupt)}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
          onShowMarkdown={() => undefined}
          onShowSource={() => undefined}
        />
      </HostProvider>,
    );
    expect(corruptHtml).toContain('data-excalidraw-fallback="missing_drawing"');
    expect(corruptHtml).toContain('Broken');

    const validMd = makeSampleDrawingMd();
    const phoneHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <ExcalidrawView
          vaultId="v1"
          path="Excalidraw/Arch.excalidraw.md"
          content={validMd}
          version="v1"
          frontmatter={parseFrontmatter(validMd)}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(phoneHtml).toContain('data-excalidraw-readonly="phone"');
    expect(phoneHtml).toContain('View only on phone');
    expect(phoneHtml).toContain('2 elements');
  });

  it('renders the New drawing button in VaultFileTree toolbar when onCreateDrawing is provided', () => {
    const html = renderToStaticMarkup(
      <VaultFileTree
        entries={SAMPLE_ENTRIES}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={vi.fn()}
        onSelectFile={vi.fn()}
        onCreateNote={vi.fn(async () => undefined)}
        onCreateBoard={vi.fn(async () => undefined)}
        onCreateDrawing={vi.fn(async () => undefined)}
        onCreateFolder={vi.fn(async () => undefined)}
        onPreviewRename={vi.fn(async () => ({
          fromPath: '',
          toPath: '',
          isDir: false,
          movedFileCount: 0,
          affectedNoteCount: 0,
          totalLinkUpdates: 0,
          linkStyle: 'wikilink' as const,
          affectedNotes: [],
        }))}
        onRenameEntry={vi.fn(async () => undefined)}
        onDeleteEntry={vi.fn(async () => undefined)}
        onRestoreTrash={vi.fn(async () => undefined)}
        onUploadAttachment={vi.fn(async () => undefined)}
      />,
    );

    expect(html).toContain('title="New Excalidraw drawing"');
    expect(html).toContain('>Drawing<');
  });
});
