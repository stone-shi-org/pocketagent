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
    // H3 "Details" maps back to its H2 ancestor "Architecture" at default L2 depth
    expect(html).toContain('Architecture');
    expect(html).not.toContain('data-testid="notes-toolbar-heading-trigger" disabled=""');
    // L2 is active by default, while L1 and L3 are inactive
    expect(html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="false"');
    expect(html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="true"');
    expect(html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="false"');

    // At L1 depth, H2/H3 headings collapse back to the top-level heading ("Overview")
    const l1Html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={headings}
        activeHeadingId="details"
        headingDepth={1}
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
    expect(l1Html).toContain('Overview');
    expect(l1Html).not.toContain('Architecture');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="true"');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="false"');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="false"');

    // At L3 depth, a note starting at H2 resolves an H4 (3rd relative level) directly
    const h2StartHeadings = extractOutlineHeadings('## Section\n### Topic\n#### Deep Note\n');
    const l3Html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={h2StartHeadings}
        activeHeadingId="deep-note"
        headingDepth={3}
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
    expect(l3Html).toContain('Deep Note');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="false"');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="false"');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="true"');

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

  it('renders the small replace toggle button and expanded replace row controls', () => {
    const closedHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="foo"
        findMatchCount={3}
        findActiveIndex={0}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        replaceOpen={false}
        onToggleReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
      />,
    );
    expect(closedHtml).toContain('data-testid="notes-toolbar-replace-toggle"');
    expect(closedHtml).toContain('aria-pressed="false"');
    expect(closedHtml).not.toContain('data-testid="notes-toolbar-replace-row"');

    const openHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="foo"
        findMatchCount={3}
        findActiveIndex={0}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        replaceOpen
        replaceText="bar"
        replaceStatus="Replaced 1"
        onToggleReplace={vi.fn()}
        onCloseReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
        onReplaceOne={vi.fn()}
        onReplaceAll={vi.fn()}
      />,
    );
    expect(openHtml).toContain('aria-pressed="true"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-row"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-input"');
    expect(openHtml).toContain('value="bar"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-clear"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-status"');
    expect(openHtml).toContain('Replaced 1');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-one"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-all"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-close"');

    const disabledReplaceHtml = renderToStaticMarkup(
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
        canReplace
        replaceOpen
        replaceText="bar"
        onToggleReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
        onReplaceOne={vi.fn()}
        onReplaceAll={vi.fn()}
      />,
    );
    expect(disabledReplaceHtml).toContain('disabled="" title="Replace current match (Enter)" data-testid="notes-toolbar-replace-one"');
    expect(disabledReplaceHtml).toContain('disabled="" title="Replace all matches (⌘↵ / Ctrl+Enter)" data-testid="notes-toolbar-replace-all"');
  });
});
