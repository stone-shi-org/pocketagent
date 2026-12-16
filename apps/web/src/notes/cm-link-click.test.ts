import { describe, expect, it } from 'vitest';
import type { DocFileEntry } from '@pocketagent/protocol';
import { resolveRawMarkdownLinkAtColumn } from './cm-link-click.js';

function file(path: string): DocFileEntry {
  return {
    path,
    name: path.split('/').pop() ?? path,
    isDir: false,
    size: 100,
    mtimeMs: 1,
    kind: path.endsWith('.md') ? 'text' : 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

const entries: DocFileEntry[] = [
  file('Home.md'),
  file('Docs/Spec.md'),
  file('Docs/My Note.md'),
];

describe('resolveRawMarkdownLinkAtColumn', () => {
  it('resolves wikilinks with heading and alias', () => {
    const line = 'See [[Spec#API|the spec]] for details.';
    const hit = resolveRawMarkdownLinkAtColumn(line, 10, {
      entries,
      sourcePath: 'Home.md',
    });
    expect(hit).toEqual({ kind: 'note', path: 'Docs/Spec.md', heading: 'API' });
  });

  it('resolves relative markdown links and angle-bracket spaced paths', () => {
    const line = 'Read [Spec](Docs/Spec.md#Overview) or [Note](<Docs/My Note.md>).';
    const hit1 = resolveRawMarkdownLinkAtColumn(line, 14, {
      entries,
      sourcePath: 'Home.md',
    });
    expect(hit1).toEqual({ kind: 'note', path: 'Docs/Spec.md', heading: 'Overview' });

    const hit2 = resolveRawMarkdownLinkAtColumn(line, 48, {
      entries,
      sourcePath: 'Home.md',
    });
    expect(hit2).toEqual({ kind: 'note', path: 'Docs/My Note.md', heading: null });
  });

  it('returns create targets for unresolved wikilinks and relative .md links', () => {
    const wikiLine = 'Open [[Missing Note]] here.';
    expect(
      resolveRawMarkdownLinkAtColumn(wikiLine, 12, { entries, sourcePath: 'Home.md' }),
    ).toEqual({ kind: 'create', target: 'Missing Note' });

    const mdLine = 'Open [Draft](./New%20Idea.md) here.';
    expect(
      resolveRawMarkdownLinkAtColumn(mdLine, 15, { entries, sourcePath: 'Home.md' }),
    ).toEqual({ kind: 'create', target: './New Idea.md' });
  });

  it('resolves external URLs and ignores inline code spans or plain text', () => {
    const line = 'Check `[[Spec]]` or [Example](https://example.com) now.';
    expect(
      resolveRawMarkdownLinkAtColumn(line, 10, { entries, sourcePath: 'Home.md' }),
    ).toBeNull();
    expect(
      resolveRawMarkdownLinkAtColumn(line, 25, { entries, sourcePath: 'Home.md' }),
    ).toEqual({ kind: 'external', href: 'https://example.com' });
    expect(
      resolveRawMarkdownLinkAtColumn(line, 2, { entries, sourcePath: 'Home.md' }),
    ).toBeNull();
  });
});
