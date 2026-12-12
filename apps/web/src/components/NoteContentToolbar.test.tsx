import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { extractOutlineHeadings } from '../notes/outline.js';
import { NoteContentToolbar } from './NoteContentToolbar.js';

describe('NoteContentToolbar', () => {
  it('renders the active top-two heading label and disables dropdown when there are no headings', () => {
    const headings = extractOutlineHeadings('# Overview\n## Architecture\n### Details\n');
    const html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={headings}
        activeHeadingId="details"
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="notes-content-toolbar"');
    expect(html).toContain('data-testid="notes-toolbar-heading-trigger"');
    // H3 "Details" maps back to its H2 ancestor "Architecture"
    expect(html).toContain('Architecture');
    expect(html).not.toContain('data-testid="notes-toolbar-heading-trigger" disabled=""');

    const emptyHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(emptyHtml).toContain('No headings');
    expect(emptyHtml).toContain('data-testid="notes-toolbar-heading-trigger" disabled=""');
  });

  it('renders search match counter, clear button, and enabled/disabled step buttons', () => {
    const htmlWithMatches = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="token"
        findMatchCount={4}
        findActiveIndex={1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );

    expect(htmlWithMatches).toContain('value="token"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-count"');
    expect(htmlWithMatches).toContain('2 / 4');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-clear"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-prev"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-next"');

    const htmlNoMatches = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="missing"
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(htmlNoMatches).toContain('0 / 0');
    expect(htmlNoMatches).toContain('is-empty');
  });
});
