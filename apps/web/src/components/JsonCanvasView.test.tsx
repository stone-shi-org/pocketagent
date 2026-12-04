import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { EditorState } from '@codemirror/state';
import {
  createNewCanvasContent,
  parseCanvasDocument,
  type DocFileEntry,
  type ObsidianVaultConfig,
} from '@pocketagent/protocol';
import type * as markdownModule from '../agent/markdown.js';
import { DEFAULT_HOST } from '../api/host.js';
import type * as mediaQueryModule from '../hooks/useMediaQuery.js';
import { HostProvider } from '../hosts/HostContext.js';
import {
  renderCanvasStaticSvg,
  renderCanvasStaticSvgDataUrl,
  sanitizeCanvasSvg,
} from '../notes/canvas-svg.js';
import {
  buildLivePreviewBlockLayout,
  livePreviewContextField,
} from '../notes/cm-live-preview.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { extractEmbeddedNotePaths } from '../notes/note-markdown.js';
import { registerBuiltInNoteViews } from '../notes/register-views.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';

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
import { JsonCanvasRenderer } from './JsonCanvasRenderer.js';
import JsonCanvasView, { JsonCanvasCorruptFallback } from './JsonCanvasView.js';
import { VaultFileTree } from './VaultFileTree.js';

function file(filePath: string): DocFileEntry {
  return {
    path: filePath,
    name: filePath.split('/').pop() ?? filePath,
    isDir: false,
    size: 256,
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
  file('Notes/Backend.md'),
  file('Assets/arch.png'),
  file('Boards/Arch.canvas'),
];

const SAMPLE_CANVAS_JSON = `{
	"nodes":[
		{"id":"grp1","type":"group","label":"Core Services","x":-40,"y":-60,"width":760,"height":420,"color":"5"},
		{"id":"txt1","type":"text","text":"# API Gateway\\n\\nRoutes traffic to [[Notes/Backend]].","x":0,"y":0,"width":260,"height":140,"color":"1"},
		{"id":"fil1","type":"file","file":"Notes/Backend.md","subpath":"#Overview","x":340,"y":0,"width":300,"height":180,"color":"4"},
		{"id":"img1","type":"file","file":"Assets/arch.png","x":0,"y":180,"width":240,"height":140},
		{"id":"lnk1","type":"link","url":"https://jsoncanvas.org/spec/1.0/","x":340,"y":210,"width":280,"height":110,"color":"#3b82f6"},
		{"id":"bad1","type":"link","url":"javascript:alert(1)","x":0,"y":360,"width":200,"height":80}
	],
	"edges":[
		{"id":"e1","fromNode":"txt1","fromSide":"right","toNode":"fil1","toSide":"left","color":"2","label":"calls"},
		{"id":"e2","fromNode":"fil1","fromSide":"bottom","toNode":"lnk1","toSide":"top","fromEnd":"arrow","toEnd":"arrow","label":"spec"}
	]
}`;

describe('PA-210: JSON Canvas view registration, static SVG embeds, reusable renderer & fallback', () => {
  beforeEach(() => {
    mockIsDesktop.mockReturnValue(true);
  });

  it('registers JSON Canvas view for .canvas files without a PocketAgent formatVersion stamp', () => {
    registerBuiltInNoteViews();

    expect(defaultNoteViewRegistry.hasExtensionMatch('Boards/Arch.canvas')).toBe(true);
    const match = defaultNoteViewRegistry.matchNoteView(
      'Boards/Arch.canvas',
      parseFrontmatter(SAMPLE_CANVAS_JSON),
    );
    expect(match?.id).toBe('json-canvas');
    expect(match?.label).toBe('Canvas');
    expect(match?.formatVersion).toBeUndefined();
  });

  it('generates sanitized static SVG previews and strips script/foreignObject/event/external payloads', () => {
    const parsed = parseCanvasDocument(SAMPLE_CANVAS_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const svg = renderCanvasStaticSvg(parsed.document);
    expect(svg).toContain('<svg ');
    expect(svg).toContain('Core Services');
    expect(svg).toContain('API Gateway');
    expect(svg).toContain('calls');
    expect(svg).toContain('UNSAFE LINK');
    expect(svg).not.toContain('<iframe');
    expect(svg).not.toContain('<script');

    const dataUrl = renderCanvasStaticSvgDataUrl(parsed.document);
    expect(dataUrl).not.toBeNull();
    expect(dataUrl?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

    // Explicitly verify sanitizer strips hostile SVG vectors
    const hostile =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' +
      '<script>alert(1)</script>' +
      '<foreignObject><div>xss</div></foreignObject>' +
      '<image href="https://evil.example/tracker.png" />' +
      '<rect width="10" height="10" onclick="evil()" fill="url(https://evil.example/a)" />' +
      '</svg>';
    const cleaned = sanitizeCanvasSvg(hostile);
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('foreignObject');
    expect(cleaned).not.toContain('onload');
    expect(cleaned).not.toContain('onclick');
    expect(cleaned).not.toContain('evil.example');
  });

  it('extracts and renders both wikilink ![[x.canvas]] and Markdown ![alt](x.canvas) embeds as safe img data URLs', () => {
    const md = [
      'Diagram 1: ![[Boards/Arch.canvas|480]]',
      'Diagram 2: ![Architecture](../Boards/Arch.canvas)',
    ].join('\n\n');

    const extracted = extractEmbeddedNotePaths(md, SAMPLE_ENTRIES, 'Notes/Overview.md');
    expect(extracted).toEqual(['Boards/Arch.canvas']);

    const html = markdownToHtml(md, null, {
      entries: SAMPLE_ENTRIES,
      sourcePath: 'Notes/Overview.md',
      resolveDownloadUrl: (p) => `/download/${encodeURIComponent(p)}`,
      embeddedNotes: new Map([['Boards/Arch.canvas', SAMPLE_CANVAS_JSON]]),
    });

    expect(html).toContain('class="note-embed note-embed-canvas"');
    expect(html).toContain('data-embed-path="Boards/Arch.canvas"');
    expect(html).toContain('src="data:image/svg+xml;charset=utf-8,');
    expect(html).toContain('width="480"');
    // Never inject raw inline <svg> directly into note HTML
    expect(html).not.toContain('<svg ');

    // Corrupt embedded canvas shows a non-crashing fallback notice
    const corruptHtml = markdownToHtml('![[Boards/Arch.canvas]]', null, {
      entries: SAMPLE_ENTRIES,
      sourcePath: 'Notes/Overview.md',
      resolveDownloadUrl: (p) => `/download/${encodeURIComponent(p)}`,
      embeddedNotes: new Map([['Boards/Arch.canvas', '{BROKEN']]),
    });
    expect(corruptHtml).toContain('Could not preview canvas');
  });

  it('builds Live Preview block decorations for ![[x.canvas]] and ![alt](x.canvas)', () => {
    const state = EditorState.create({
      doc: '![[Boards/Arch.canvas]]\n\n![System](../Boards/Arch.canvas)',
      extensions: [
        livePreviewContextField.init(() => ({
          vaultId: 'v1',
          entries: SAMPLE_ENTRIES,
          sourcePath: 'Notes/Overview.md',
          resolveDownloadUrl: (p) => `/download/${encodeURIComponent(p)}`,
          embeddedNotes: new Map([['Boards/Arch.canvas', SAMPLE_CANVAS_JSON]]),
          aliasesByPath: new Map(),
          onNavigateNote: () => undefined,
          onCreateNote: () => undefined,
          onSelectTag: () => undefined,
        })),
      ],
    });
    const layout = buildLivePreviewBlockLayout(state);
    let count = 0;
    const iter = layout.decorations.iter();
    while (iter.value) {
      count++;
      iter.next();
    }
    expect(count).toBeGreaterThanOrEqual(2);
  });

  it('renders reusable JsonCanvasRenderer in static, readonly (phone), and interactive (desktop) modes without iframes', () => {
    const parsed = parseCanvasDocument(SAMPLE_CANVAS_JSON);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const previews = new Map([['Notes/Backend.md', '# Overview\n\nService handles requests.']]);

    // 1. Static mode (dashboard widget / thumbnail)
    const staticHtml = renderToStaticMarkup(
      <JsonCanvasRenderer
        document={parsed.document}
        mode="static"
        vaultId="v1"
        canvasPath="Boards/Arch.canvas"
        entries={SAMPLE_ENTRIES}
        resolveDownloadUrl={(p) => `/dl/${p}`}
      />,
    );
    expect(staticHtml).toContain('data-canvas-mode="static"');
    expect(staticHtml).toContain('src="data:image/svg+xml;charset=utf-8,');

    // 2. Read-only mode (phone / read-only widget)
    const readonlyHtml = renderToStaticMarkup(
      <JsonCanvasRenderer
        document={parsed.document}
        mode="readonly"
        vaultId="v1"
        canvasPath="Boards/Arch.canvas"
        entries={SAMPLE_ENTRIES}
        filePreviews={previews}
        resolveDownloadUrl={(p) => `/dl/${p}`}
      />,
    );
    expect(readonlyHtml).toContain('data-canvas-mode="readonly"');
    expect(readonlyHtml).toContain('Core Services');
    expect(readonlyHtml).toContain('API Gateway');
    expect(readonlyHtml).toContain('Service handles requests.');
    expect(readonlyHtml).toContain('/dl/Assets/arch.png');
    expect(readonlyHtml).toContain('https://jsoncanvas.org/spec/1.0/');
    expect(readonlyHtml).toContain('Unsafe URL scheme blocked');
    expect(readonlyHtml).not.toContain('<iframe');
    expect(readonlyHtml).not.toContain('javascript:alert(1)');
    // Editing controls hidden in readonly mode
    expect(readonlyHtml).not.toContain('Add text card');
    expect(readonlyHtml).not.toContain('json-canvas-port');

    // 3. Interactive mode (desktop)
    const interactiveHtml = renderToStaticMarkup(
      <JsonCanvasRenderer
        document={parsed.document}
        mode="interactive"
        vaultId="v1"
        canvasPath="Boards/Arch.canvas"
        entries={SAMPLE_ENTRIES}
        filePreviews={previews}
        resolveDownloadUrl={(p) => `/dl/${p}`}
      />,
    );
    expect(interactiveHtml).toContain('data-canvas-mode="interactive"');
    expect(interactiveHtml).toContain('Add text card');
    expect(interactiveHtml).toContain('Add vault note or image');
    expect(interactiveHtml).toContain('Add web link card');
    expect(interactiveHtml).toContain('Add group container');
    expect(interactiveHtml).toContain('json-canvas-port');
  });

  it('renders JsonCanvasView in interactive mode on desktop, View-only on phone, and raw fallback on corrupt JSON', () => {
    const emptyCanvas = createNewCanvasContent();

    // Desktop
    mockIsDesktop.mockReturnValue(true);
    const desktopHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <JsonCanvasView
          vaultId="v1"
          path="Boards/Arch.canvas"
          content={emptyCanvas}
          version="ver-1"
          frontmatter={parseFrontmatter(emptyCanvas)}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(desktopHtml).toContain('data-canvas-mode="interactive"');
    expect(desktopHtml).toContain('Saved');

    // Phone
    mockIsDesktop.mockReturnValue(false);
    const phoneHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <JsonCanvasView
          vaultId="v1"
          path="Boards/Arch.canvas"
          content={SAMPLE_CANVAS_JSON}
          version="ver-1"
          frontmatter={parseFrontmatter(SAMPLE_CANVAS_JSON)}
          entries={SAMPLE_ENTRIES}
          vaultConfig={null}
        />
      </HostProvider>,
    );
    expect(phoneHtml).toContain('data-canvas-mode="readonly"');
    expect(phoneHtml).toContain('View-only');

    // Corrupt fallback
    const bad = '{ "nodes": [BROKEN }';
    const parsedBad = parseCanvasDocument(bad);
    expect(parsedBad.ok).toBe(false);
    if (!parsedBad.ok) {
      const fbHtml = renderToStaticMarkup(
        <JsonCanvasCorruptFallback
          path="Boards/Broken.canvas"
          content={bad}
          failure={parsedBad}
          onShowSource={() => undefined}
        />,
      );
      expect(fbHtml).toContain('role="alert"');
      expect(fbHtml).toContain('Could not open JSON Canvas');
      expect(fbHtml).toContain('Source');
      expect(fbHtml).toContain('BROKEN');
    }
  });

  it('exposes New Canvas button in VaultFileTree when onCreateCanvas is wired', () => {
    const html = renderToStaticMarkup(
      <VaultFileTree
        entries={SAMPLE_ENTRIES}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={() => undefined}
        onSelectFile={() => undefined}
        onCreateNote={async () => undefined}
        onCreateCanvas={async () => undefined}
        onCreateFolder={async () => undefined}
        onPreviewRename={async () => ({
          fromPath: 'a',
          toPath: 'b',
          isDir: false,
          movedFileCount: 1,
          affectedNoteCount: 0,
          totalLinkUpdates: 0,
          linkStyle: 'wikilink',
          affectedNotes: [],
        })}
        onRenameEntry={async () => undefined}
        onDeleteEntry={async () => undefined}
        onRestoreTrash={async () => undefined}
        onUploadAttachment={async () => undefined}
      />,
    );
    expect(html).toContain('title="New JSON Canvas"');
  });

  it('handles prototype-property colors (constructor/toString/valueOf/hasOwnProperty/__proto__) safely in static SVG and embeds', () => {
    const hostileColorsCanvas = JSON.stringify({
      nodes: [
        { id: 'g1', type: 'group', label: 'Proto Group', x: -20, y: -40, width: 640, height: 340, color: 'constructor' },
        { id: 'n1', type: 'text', text: 'Card 1', x: 0, y: 0, width: 200, height: 100, color: 'toString' },
        { id: 'n2', type: 'file', file: 'Notes/Backend.md', x: 260, y: 0, width: 220, height: 100, color: 'valueOf' },
        { id: 'n3', type: 'link', url: 'https://jsoncanvas.org/', x: 0, y: 140, width: 200, height: 100, color: 'hasOwnProperty' },
        { id: 'n4', type: 'text', text: 'Card 4', x: 260, y: 140, width: 200, height: 100, color: '__proto__' },
      ],
      edges: [
        { id: 'e1', fromNode: 'n1', toNode: 'n2', color: 'constructor', label: 'c' },
        { id: 'e2', fromNode: 'n2', toNode: 'n3', color: 'toString', label: 't' },
        { id: 'e3', fromNode: 'n3', toNode: 'n4', color: 'valueOf', label: 'v' },
        { id: 'e4', fromNode: 'n4', toNode: 'n1', color: 'hasOwnProperty', label: 'h' },
        { id: 'e5', fromNode: 'n1', toNode: 'n4', color: '__proto__', label: 'p' },
      ],
    });

    const parsed = parseCanvasDocument(hostileColorsCanvas);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const svg = renderCanvasStaticSvg(parsed.document);
    expect(svg).toContain('<svg ');
    expect(svg).not.toContain('undefined');
    expect(svg).not.toContain('function ');

    const dataUrl = renderCanvasStaticSvgDataUrl(parsed.document);
    expect(dataUrl).not.toBeNull();
    expect(dataUrl?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);

    const embedHtml = markdownToHtml('![[Boards/Arch.canvas]]', null, {
      entries: SAMPLE_ENTRIES,
      sourcePath: 'Notes/Overview.md',
      resolveDownloadUrl: (p) => `/download/${encodeURIComponent(p)}`,
      embeddedNotes: new Map([['Boards/Arch.canvas', hostileColorsCanvas]]),
    });
    expect(embedHtml).toContain('class="note-embed note-embed-canvas"');
    expect(embedHtml).toContain('src="data:image/svg+xml;charset=utf-8,');
  });
});
