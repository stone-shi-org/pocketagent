import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseMindMap, type DocFileEntry } from '@pocketagent/protocol';
import type * as markdownModule from '../agent/markdown.js';
import { DEFAULT_HOST } from '../api/host.js';
import type * as mediaQueryModule from '../hooks/useMediaQuery.js';
import { HostProvider } from '../hosts/HostContext.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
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

import MindMapBlockView from './MindMapBlockView.js';
import { computeMindMapLayout } from './MindMapCanvas.js';
import MindMapView from './MindMapView.js';

const BASIC_MINDMAP_MD = [
  '---',
  '',
  'mindmap-plugin: basic',
  '',
  '---',
  '',
  '# Architecture Map',
  '',
  '## Frontend',
  '- **React** canvas with [[Design/MindMap|Mind Map Spec]]',
  '- [External Docs](https://example.com/docs)',
  '\t- Inline `code` node',
  '',
  '## Collapsed Section ^branch-1a',
  '- Hidden by default in Enhancing Mindmap',
  '',
].join('\n');

const RICH_MARKMIND_MD = [
  '---',
  '',
  'mindmap-plugin: rich',
  '',
  '---',
  '',
  '# md',
  '',
  '```json',
  '{"mindData":[{"id":"root","text":"Markmind Rich"}]}',
  '```',
  '',
].join('\n');

const ENTRIES: DocFileEntry[] = [
  {
    path: 'Maps/Arch.md',
    name: 'Arch.md',
    isDir: false,
    size: 400,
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
    path: 'Design/MindMap.md',
    name: 'MindMap.md',
    isDir: false,
    size: 200,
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

describe('PA-208: Mind Map registry, MindMapView, MindMapBlockView & layout', () => {
  beforeEach(() => {
    mockIsDesktop.mockReturnValue(true);
    registerBuiltInNoteViews();
  });

  it('registers mindmap note view (no PA stamp) and mindmap/markmap fenced-block view', () => {
    const basicMatch = defaultNoteViewRegistry.matchNoteView(
      'Maps/Arch.md',
      parseFrontmatter(BASIC_MINDMAP_MD),
    );
    expect(basicMatch?.id).toBe('mindmap');
    expect(basicMatch?.label).toBe('Mind Map');
    expect(basicMatch?.formatVersion).toBeUndefined();

    const richMatch = defaultNoteViewRegistry.matchNoteView(
      'Maps/Rich.md',
      parseFrontmatter(RICH_MARKMIND_MD),
    );
    expect(richMatch?.id).toBe('mindmap');

    const plainMatch = defaultNoteViewRegistry.matchNoteView(
      'Notes/Plain.md',
      parseFrontmatter('---\ntitle: Plain\n---\n\n# Hello\n'),
    );
    expect(plainMatch).toBeNull();

    const mindmapBlock = defaultNoteViewRegistry.matchBlockView('mindmap');
    expect(mindmapBlock?.id).toBe('mindmap-block');
    expect(mindmapBlock?.formatVersion).toBeUndefined();

    const markmapBlock = defaultNoteViewRegistry.matchBlockView('MARKMAP');
    expect(markmapBlock?.id).toBe('mindmap-block');

    const segments = defaultNoteViewRegistry.splitMarkdownByRegisteredBlocks(
      'Intro paragraph\n\n```mindmap\n# Root\n- A\n```\n\n```markmap\n- B\n- C\n```\n',
    );
    expect(segments).not.toBeNull();
    expect(segments!.filter((s) => s.kind === 'block')).toHaveLength(2);
  });

  it('renders interactive desktop MindMapView with inline Markdown, clickable wikilinks/links, SVG edges, and editing controls without mutating on open', () => {
    const onChangeContent = vi.fn();
    const onNoteSaved = vi.fn();

    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapView
          vaultId="v1"
          path="Maps/Arch.md"
          content={BASIC_MINDMAP_MD}
          version="ver-1"
          frontmatter={parseFrontmatter(BASIC_MINDMAP_MD)}
          entries={ENTRIES}
          vaultConfig={null}
          onChangeContent={onChangeContent}
          onNoteSaved={onNoteSaved}
        />
      </HostProvider>,
    );

    expect(html).toContain('data-mindmap-mode="basic"');
    expect(html).toContain('data-mindmap-editable="true"');
    expect(html).toContain('Architecture Map');
    expect(html).toContain('Frontend');
    expect(html).toContain('<strong>React</strong>');
    expect(html).toContain('data-note-path="Design/MindMap.md"');
    expect(html).toContain('Mind Map Spec');
    expect(html).toContain('https://example.com/docs');
    expect(html).toContain('<code>code</code>');
    // Collapsed section from ` ^branch-1a` starts collapsed without stripping the file
    expect(html).toContain('Collapsed Section');
    expect(html).not.toContain('Hidden by default in Enhancing Mindmap');
    expect(html).toContain('+1');
    // Desktop editing toolbar controls present
    expect(html).toContain('+ Sibling');
    expect(html).toContain('Rename');
    // SVG edges present
    expect(html).toContain('mm-edges-svg');
    expect(html).toContain('<path');
    // Byte-identical open: no writes triggered
    expect(onChangeContent).not.toHaveBeenCalled();
    expect(onNoteSaved).not.toHaveBeenCalled();
  });

  it('renders view-only MindMapView on phone without desktop editing controls', () => {
    mockIsDesktop.mockReturnValue(false);

    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapView
          vaultId="v1"
          path="Maps/Arch.md"
          content={BASIC_MINDMAP_MD}
          version="ver-1"
          frontmatter={parseFrontmatter(BASIC_MINDMAP_MD)}
          entries={ENTRIES}
          vaultConfig={null}
        />
      </HostProvider>,
    );

    expect(html).toContain('data-mindmap-editable="false"');
    expect(html).toContain('View only on phone');
    expect(html).toContain('Architecture Map');
    expect(html).not.toContain('+ Sibling');
    expect(html).not.toContain('Rename');
  });

  it('falls back to plain Markdown with an explanatory note for Markmind rich mode and unparseable bodies', () => {
    const richHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapView
          vaultId="v1"
          path="Maps/Rich.md"
          content={RICH_MARKMIND_MD}
          version="ver-1"
          frontmatter={parseFrontmatter(RICH_MARKMIND_MD)}
          entries={ENTRIES}
          vaultConfig={null}
          onShowMarkdown={() => {}}
          onShowSource={() => {}}
        />
      </HostProvider>,
    );

    expect(richHtml).toContain('data-mindmap-fallback="rich"');
    expect(richHtml).toContain('Markmind rich mode is not Markdown-based');
    expect(richHtml).toContain('mm-fallback-markdown');
    expect(richHtml).toContain('Source');

    const unparseableMd = '---\nmindmap-plugin: basic\n---\n\nJust plain text with no tree.\n';
    const unparseableHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapView
          vaultId="v1"
          path="Maps/Plain.md"
          content={unparseableMd}
          version="ver-1"
          frontmatter={parseFrontmatter(unparseableMd)}
          entries={ENTRIES}
          vaultConfig={null}
          onShowSource={() => {}}
        />
      </HostProvider>,
    );

    expect(unparseableHtml).toContain('data-mindmap-fallback="unparseable"');
    expect(unparseableHtml).toContain('No mind map headings or lists found');
    expect(unparseableHtml).toContain('Just plain text with no tree.');
  });

  it('renders read-only MindMapBlockView for mindmap/markmap fences with wikilinks and fallback for empty/unparseable fences', () => {
    const blockHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapBlockView
          vaultId="v1"
          path="Maps/Arch.md"
          language="markmap"
          source={'# Plan\n- Read [[Design/MindMap]]\n- Ship **v2**'}
          rawFence={'```markmap\n# Plan\n- Read [[Design/MindMap]]\n- Ship **v2**\n```'}
          startLine={5}
          vaultConfig={null}
          entries={ENTRIES}
        />
      </HostProvider>,
    );

    expect(blockHtml).toContain('data-mindmap-block-language="markmap"');
    expect(blockHtml).toContain('data-mindmap-editable="false"');
    expect(blockHtml).toContain('data-note-path="Design/MindMap.md"');
    expect(blockHtml).toContain('<strong>v2</strong>');
    expect(blockHtml).toContain('Source');

    const badBlockHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <MindMapBlockView
          vaultId="v1"
          path="Maps/Arch.md"
          language="mindmap"
          source="just prose without headings or lists"
          rawFence={'```mindmap\njust prose without headings or lists\n```'}
          startLine={12}
          vaultConfig={null}
          entries={ENTRIES}
        />
      </HostProvider>,
    );

    expect(badBlockHtml).toContain('data-mindmap-block-fallback="true"');
    expect(badBlockHtml).toContain('just prose without headings or lists');
  });

  it('computes deterministic layout coordinates and hides descendants when a branch is collapsed', () => {
    const parsed = parseMindMap('# Root\n## A\n- A1\n- A2\n## B\n- B1\n');
    const root = parsed.root!;
    const branchA = root.children[0]!;

    const expanded = computeMindMapLayout(root, new Set(), new Map());
    expect(expanded.nodes).toHaveLength(6);
    expect(expanded.edges).toHaveLength(5);
    expect(expanded.bounds.width).toBeGreaterThan(0);

    const collapsed = computeMindMapLayout(root, new Set([branchA.id]), new Map());
    expect(collapsed.nodes).toHaveLength(4);
    expect(collapsed.edges).toHaveLength(3);
    const placedA = collapsed.nodes.find((n) => n.node.id === branchA.id);
    expect(placedA?.collapsed).toBe(true);
    expect(placedA?.hiddenDescendants).toBe(2);
  });
});
