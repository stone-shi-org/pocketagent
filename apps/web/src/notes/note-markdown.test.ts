import { describe, expect, it } from 'vitest';
import type { DocFileEntry } from '@pocketagent/protocol';
import { markdownToHtml } from '../agent/markdown.js';
import { extractEmbeddedNotePaths } from './note-markdown.js';

function file(path: string): DocFileEntry {
  return {
    path,
    name: path.split('/').pop() ?? path,
    isDir: false,
    size: 42,
    mtimeMs: 1_700_000_000_000,
    kind: path.endsWith('.md') ? 'text' : 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

const ENTRIES: DocFileEntry[] = [
  file('Welcome.md'),
  file('Topics/Architecture.md'),
  file('Topics/CycleA.md'),
  file('Topics/CycleB.md'),
  file('Assets/diagram.png'),
];

function makeCtx(overrides: {
  sourcePath?: string;
  embeddedNotes?: ReadonlyMap<string, string>;
} = {}) {
  return {
    entries: ENTRIES,
    sourcePath: overrides.sourcePath ?? 'Welcome.md',
    embeddedNotes: overrides.embeddedNotes,
    resolveDownloadUrl: (relPath: string, inline?: boolean) =>
      `/api/doc-workspaces/v1/files/download?path=${encodeURIComponent(relPath)}${inline ? '&inline=1' : ''}`,
  };
}

describe('markdownToHtml with Obsidian noteContext (PA-188)', () => {
  it('renders resolved wikilinks, aliases, heading links, and unresolved create-note links', () => {
    const md = [
      'Read [[Architecture]], [[Architecture|Arch Guide]], [[Architecture#Overview]], and [[New Idea]].',
    ].join('\n');

    const html = markdownToHtml(md, null, makeCtx());

    expect(html).toContain('data-note-path="Topics/Architecture.md"');
    expect(html).toContain('>Arch Guide</a>');
    expect(html).toContain('data-note-heading="Overview"');
    expect(html).toContain('note-wikilink-unresolved');
    expect(html).toContain('data-note-create="New Idea"');
  });

  it('renders image embeds with optional width and note embeds with heading extraction', () => {
    const embedded = new Map<string, string>([
      [
        'Topics/Architecture.md',
        '---\ntitle: Arch\n---\n\n# Architecture\n\nIntro\n\n## Overview\n\nSystem overview text.\n\n## Details\n\nHidden details.\n',
      ],
    ]);

    const md = '![[diagram.png|320]]\n\n![[Architecture#Overview]]';
    const html = markdownToHtml(md, null, makeCtx({ embeddedNotes: embedded }));

    expect(html).toContain('<img');
    expect(html).toContain('path=Assets%2Fdiagram.png&amp;inline=1');
    expect(html).toContain('width="320"');

    expect(html).toContain('data-embed-path="Topics/Architecture.md"');
    expect(html).toContain('System overview text.');
    expect(html).not.toContain('Hidden details.');
  });

  it('prevents infinite recursion on cyclic note embeds', () => {
    const embedded = new Map<string, string>([
      ['Topics/CycleA.md', 'From A: ![[CycleB]]'],
      ['Topics/CycleB.md', 'From B: ![[CycleA]]'],
    ]);

    const html = markdownToHtml('Start ![[CycleA]]', null, makeCtx({ sourcePath: 'Welcome.md', embeddedNotes: embedded }));
    expect(html).toContain('From A:');
    expect(html).toContain('From B:');
    expect(html).toContain('Nested embed skipped');
  });

  it('renders #tags in prose while ignoring code spans, headings, pure numbers, and URL fragments', () => {
    const md = [
      '# Heading',
      '',
      'Track #project/notes-1 and #urgent, not `#code-tag` or #123 or https://example.com/#frag.',
    ].join('\n');

    const html = markdownToHtml(md, null, makeCtx());
    expect(html).toContain('data-note-tag="project/notes-1"');
    expect(html).toContain('data-note-tag="urgent"');
    expect(html).not.toContain('data-note-tag="code-tag"');
    expect(html).not.toContain('data-note-tag="123"');
    expect(html).not.toContain('data-note-tag="frag"');
  });

  it('escapes HTML special characters inside wikilink targets', () => {
    const md = '[[<img src=x onerror=alert(3)>]]';
    const html = markdownToHtml(md, null, makeCtx());
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });

  it('syntax-highlights fenced code blocks while preserving raw mermaid fences for hydration', () => {
    const md = [
      '```ts',
      'export const mode = "read";',
      '```',
      '',
      '```mermaid',
      'graph TD',
      '  A --> B',
      '```',
    ].join('\n');
    const html = markdownToHtml(md, null, makeCtx());
    expect(html).toContain('<code class="language-ts">');
    expect(html).toContain('<span class="note-syn-keyword">export</span>');
    expect(html).toContain('<span class="note-syn-string">&quot;read&quot;</span>');
    expect(html).toContain('<code class="language-mermaid">graph TD');
  });

  it('extracts embedded markdown note paths while ignoring fenced code blocks and images', () => {
    const md = [
      '![[Architecture]]',
      '![[diagram.png]]',
      '```md',
      '![[CycleA]]',
      '```',
    ].join('\n');
    expect(extractEmbeddedNotePaths(md, ENTRIES, 'Welcome.md')).toEqual(['Topics/Architecture.md']);
  });

  it('emits 1-based data-source-line attributes only when sourceLineOffset is provided and never inside embeds (PA-256)', () => {
    const embedded = new Map<string, string>([
      ['Topics/Architecture.md', '# Embedded Title\n\nEmbedded paragraph.\n'],
    ]);
    const body = [
      '# Main Heading',
      '',
      'First paragraph.',
      '',
      '- item one',
      '- item two',
      '  - nested item',
      '',
      '> quoted line',
      '',
      '| Col | Val |',
      '| --- | --- |',
      '| a | 1 |',
      '',
      '```ts',
      'const x = 1;',
      '```',
      '',
      '![[Architecture]]',
    ].join('\n');

    // Default (no sourceLineOffset): emits zero data-source-line attributes
    const withoutOffset = markdownToHtml(body, null, makeCtx({ embeddedNotes: embedded }));
    expect(withoutOffset).not.toContain('data-source-line=');

    // With sourceLineOffset = 5 (e.g. after 4 lines of frontmatter):
    const withOffset = markdownToHtml(body, null, {
      ...makeCtx({ embeddedNotes: embedded }),
      sourceLineOffset: 5,
    });
    expect(withOffset).toContain('<h1 id="main-heading" data-source-line="5">Main Heading</h1>');
    expect(withOffset).toContain('<p data-source-line="7">First paragraph.</p>');
    expect(withOffset).toContain('<li data-source-line="9">item one</li>');
    expect(withOffset).toContain('<li data-source-line="10">item two');
    expect(withOffset).toContain('<li data-source-line="11">nested item</li>');
    expect(withOffset).toContain('<blockquote data-source-line="13">');
    expect(withOffset).toContain('<table data-source-line="15">');
    expect(withOffset).toContain('<tr data-source-line="17">');
    expect(withOffset).toContain('<pre data-source-line="19"><code class="language-ts">');
    // Embedded note content must NOT carry outer data-source-line attributes
    const embedIdx = withOffset.indexOf('class="note-embed-body"');
    expect(embedIdx).toBeGreaterThan(-1);
    expect(withOffset.slice(embedIdx)).not.toContain('data-source-line=');
  });

  it('renders task list checkboxes and metadata pills in Read mode without <input> tags', () => {
    const md = [
      '- [ ] Study group 2 [due::2026-12-15] [priority::high] `[due::2099-01-01]`',
      '- [x] Ship docs 📅 2026-12-10 ⏫ #release',
      '- [ ]',
      '- Regular bullet [due::2026-12-20]',
    ].join('\n');

    for (const offset of [undefined, 3]) {
      const html = markdownToHtml(
        md,
        null,
        offset !== undefined ? { ...makeCtx(), sourceLineOffset: offset } : makeCtx(),
      );
      expect(html).not.toContain('<input');
      expect(html).toContain('class="note-task-list-item" data-task-checked="false"');
      expect(html).toContain('class="note-task-list-item is-checked" data-task-checked="true"');
      expect(html).toContain('<span class="note-task-checkbox" role="checkbox" aria-checked="false"');
      expect(html).toContain('<span class="note-task-checkbox is-checked" role="checkbox" aria-checked="true"');
      expect(html).toContain('data-task-field="due" data-task-value="2026-12-15"');
      expect(html).toContain('>due 2026-12-15</span>');
      expect(html).toContain('data-task-field="priority" data-task-value="high"');
      expect(html).toContain('>high</span>');
      expect(html).toContain('data-task-field="due" data-task-value="2026-12-10"');
      expect(html).toContain('<code>[due::2099-01-01]</code>');
      // Non-task bullet must NOT convert [due::...] into a task pill
      expect(html).not.toContain('data-task-value="2026-12-20"');
    }
  });
});
