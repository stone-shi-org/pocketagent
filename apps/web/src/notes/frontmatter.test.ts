import { describe, expect, it } from 'vitest';
import { frontmatterBodyStartLine, parseFrontmatter } from './frontmatter.js';

describe('parseFrontmatter (PA-188)', () => {
  it('parses scalars, booleans, numbers, flow lists, and block lists', () => {
    const src = [
      '---',
      'title: "Architecture Notes"',
      'published: true',
      'priority: 2',
      'tags: [design, notes/v1]',
      'aliases:',
      '  - Arch',
      '  - System Design',
      'empty_key:',
      '---',
      '',
      '# Architecture',
      '',
      'Body text.',
    ].join('\n');

    const parsed = parseFrontmatter(src);
    expect(parsed.properties).toEqual([
      { key: 'title', value: { kind: 'string', value: 'Architecture Notes' } },
      { key: 'published', value: { kind: 'boolean', value: true } },
      { key: 'priority', value: { kind: 'number', value: 2 } },
      { key: 'tags', value: { kind: 'list', items: ['design', 'notes/v1'] } },
      { key: 'aliases', value: { kind: 'list', items: ['Arch', 'System Design'] } },
      { key: 'empty_key', value: { kind: 'null' } },
    ]);
    expect(parsed.body).toBe('\n# Architecture\n\nBody text.');
  });

  it('handles empty frontmatter and ignores horizontal rules in the body', () => {
    expect(parseFrontmatter('---\n---\nHello')).toEqual({
      properties: [],
      body: 'Hello',
      raw: '',
    });

    const noFm = '# Heading\n\n---\n\nBelow rule';
    expect(parseFrontmatter(noFm)).toEqual({
      properties: [],
      body: noFm,
      raw: null,
    });
  });

  it('tolerates UTF-8 BOM and CRLF line endings', () => {
    const src = '\uFEFF---\r\nstatus: draft\r\n---\r\nBody';
    const parsed = parseFrontmatter(src);
    expect(parsed.properties).toEqual([{ key: 'status', value: { kind: 'string', value: 'draft' } }]);
    expect(parsed.body).toBe('Body');
  });

  it('computes exact 1-based frontmatterBodyStartLine for no frontmatter, empty, LF, and BOM+CRLF', () => {
    expect(frontmatterBodyStartLine('# No frontmatter\nBody')).toBe(1);
    expect(frontmatterBodyStartLine('---\n---\nHello')).toBe(3);
    expect(frontmatterBodyStartLine('---\ntitle: Demo\n---\n\n# Heading')).toBe(4);
    expect(frontmatterBodyStartLine('\uFEFF---\r\nstatus: draft\r\n---\r\nBody')).toBe(4);
  });
});
