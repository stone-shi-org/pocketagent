import { describe, expect, it } from 'vitest';
import {
  collapseOutlineForPref,
  collapseOutlineToLevel,
  extractOutlineHeadings,
  filterTopOutlineLevels,
  filterTopTwoOutlineLevels,
  findActiveHeadingIndexByLine,
  findActiveHeadingIndexByOffsets,
  getOutlineLevels,
  isOutlineHeadingVisible,
  resolveActiveFilteredHeadingId,
  resolveEffectiveOutlineLevel,
  resolveVisibleActiveHeadingId,
  stripHeadingMarkdown,
} from './outline.js';

describe('extractOutlineHeadings (PA-204)', () => {
  it('extracts ATX headings H1-H6, strips optional closing hashes, and ignores tags/empty headings', () => {
    const md = [
      '# Title',
      '## Section One ##',
      '### C# Programming',
      '#### Sub-sub',
      '##### Level 5',
      '###### Level 6',
      '#tag-not-a-heading',
      '##   ',
      '## ###',
    ].join('\n');

    const headings = extractOutlineHeadings(md);
    expect(headings.map((h) => ({ level: h.level, text: h.text, lineNumber: h.lineNumber, style: h.style }))).toEqual([
      { level: 1, text: 'Title', lineNumber: 1, style: 'atx' },
      { level: 2, text: 'Section One', lineNumber: 2, style: 'atx' },
      { level: 3, text: 'C# Programming', lineNumber: 3, style: 'atx' },
      { level: 4, text: 'Sub-sub', lineNumber: 4, style: 'atx' },
      { level: 5, text: 'Level 5', lineNumber: 5, style: 'atx' },
      { level: 6, text: 'Level 6', lineNumber: 6, style: 'atx' },
    ]);
  });

  it('extracts Setext H1 (===) and H2 (---) headings while ignoring thematic breaks', () => {
    const md = [
      'Main Document',
      '=============',
      '',
      'A paragraph followed by blank line.',
      '',
      '---',
      '',
      'Sub Section',
      '-----------',
      '',
      '- list item',
      '---',
      '',
      '> blockquote',
      '---',
      '',
      'Multi-line',
      'Setext Heading',
      '===',
    ].join('\n');

    const headings = extractOutlineHeadings(md);
    expect(headings.map((h) => ({ level: h.level, text: h.text, lineNumber: h.lineNumber, style: h.style }))).toEqual([
      { level: 1, text: 'Main Document', lineNumber: 1, style: 'setext' },
      { level: 2, text: 'Sub Section', lineNumber: 8, style: 'setext' },
      { level: 1, text: 'Multi-line Setext Heading', lineNumber: 17, style: 'setext' },
    ]);
  });

  it('skips YAML frontmatter (with optional BOM) and fenced code blocks (backticks and tildes)', () => {
    const md = [
      '\uFEFF---',
      'title: Demo',
      '# comment inside frontmatter',
      '---',
      '',
      '# Real Intro',
      '',
      '```markdown',
      '# Fake Heading In Backticks',
      'Setext In Code',
      '==============',
      '```',
      '',
      '~~~~',
      '## Fake Heading In Tildes',
      '```',
      'Still inside tilde fence',
      '~~~~',
      '',
      '## Real Second',
      '',
      '```',
      '# Inside unclosed fence at EOF',
    ].join('\n');

    const headings = extractOutlineHeadings(md);
    expect(headings.map((h) => ({ level: h.level, text: h.text, lineNumber: h.lineNumber }))).toEqual([
      { level: 1, text: 'Real Intro', lineNumber: 6 },
      { level: 2, text: 'Real Second', lineNumber: 20 },
    ]);
  });

  it('tracks accurate character offsets for both LF and CRLF line endings', () => {
    const md = '---\r\ntitle: X\r\n---\r\n\r\n# First\r\n\r\nSecond\r\n------\r\n';
    const headings = extractOutlineHeadings(md);
    expect(headings).toHaveLength(2);
    expect(md.slice(headings[0]!.from, headings[0]!.from + 7)).toBe('# First');
    expect(headings[0]!.lineNumber).toBe(5);
    expect(md.slice(headings[1]!.from, headings[1]!.from + 6)).toBe('Second');
    expect(headings[1]!.lineNumber).toBe(7);
  });

  it('assigns unique IDs and slugIndex for duplicate headings', () => {
    const md = ['# Summary', '## Details', '# Summary', '## Summary'].join('\n');
    const headings = extractOutlineHeadings(md);
    expect(headings.map((h) => ({ id: h.id, slug: h.slug, slugIndex: h.slugIndex }))).toEqual([
      { id: 'summary', slug: 'summary', slugIndex: 0 },
      { id: 'details', slug: 'details', slugIndex: 0 },
      { id: 'summary-1', slug: 'summary', slugIndex: 1 },
      { id: 'summary-2', slug: 'summary', slugIndex: 2 },
    ]);
  });

  it('strips inline markdown formatting while preserving snake_case identifiers', () => {
    expect(stripHeadingMarkdown('**Bold** and *italic* `my_var` [docs](https://example.com)')).toBe(
      'Bold and italic my_var docs',
    );
    expect(stripHeadingMarkdown('See [[Target Note|Custom Alias]] and [[Plain]]')).toBe(
      'See Custom Alias and Plain',
    );
    expect(stripHeadingMarkdown('snake_case_identifier and _emphasis_')).toBe(
      'snake_case_identifier and emphasis',
    );
  });

  it('builds parent/child links and supports collapse/expand by level and ancestor resolution', () => {
    const md = [
      '# Chapter 1',
      '## Section 1.1',
      '### Detail 1.1.1',
      '## Section 1.2',
      '# Chapter 2',
    ].join('\n');

    const headings = extractOutlineHeadings(md);
    expect(headings.map((h) => ({ id: h.id, parentIndex: h.parentIndex, hasChildren: h.hasChildren }))).toEqual([
      { id: 'chapter-1', parentIndex: null, hasChildren: true },
      { id: 'section-11', parentIndex: 0, hasChildren: true },
      { id: 'detail-111', parentIndex: 1, hasChildren: false },
      { id: 'section-12', parentIndex: 0, hasChildren: false },
      { id: 'chapter-2', parentIndex: null, hasChildren: false },
    ]);

    expect(getOutlineLevels(headings)).toEqual([1, 2, 3]);

    // Collapse to H1 -> only Chapter 1 and Chapter 2 visible
    const lvl1 = collapseOutlineToLevel(headings, 1);
    expect(headings.filter((_, i) => isOutlineHeadingVisible(headings, i, lvl1)).map((h) => h.id)).toEqual([
      'chapter-1',
      'chapter-2',
    ]);
    // Active heading inside collapsed Chapter 1 bubbles up to Chapter 1
    expect(resolveVisibleActiveHeadingId(headings, 'detail-111', lvl1)).toBe('chapter-1');

    // Collapse to H2 -> H1 and H2 visible, H3 hidden
    const lvl2 = collapseOutlineToLevel(headings, 2);
    expect(headings.filter((_, i) => isOutlineHeadingVisible(headings, i, lvl2)).map((h) => h.id)).toEqual([
      'chapter-1',
      'section-11',
      'section-12',
      'chapter-2',
    ]);
    expect(resolveVisibleActiveHeadingId(headings, 'detail-111', lvl2)).toBe('section-11');
  });
});

describe('outline scroll-tracking helpers (PA-204)', () => {
  it('picks the last heading at or above the offset threshold in Read mode', () => {
    expect(findActiveHeadingIndexByOffsets([], 48)).toBe(-1);
    expect(findActiveHeadingIndexByOffsets([120, 400, 900], 48)).toBe(0);
    expect(findActiveHeadingIndexByOffsets([-300, 12, 420], 48)).toBe(1);
    expect(findActiveHeadingIndexByOffsets([-800, -400, -10], 48)).toBe(2);
  });

  it('picks the last heading at or above topLine in Live/Source modes', () => {
    const headings = extractOutlineHeadings('# A\n\n\n## B\n\n\n### C\n');
    expect(findActiveHeadingIndexByLine([], 5)).toBe(-1);
    expect(findActiveHeadingIndexByLine(headings, 1)).toBe(0);
    expect(findActiveHeadingIndexByLine(headings, 3)).toBe(0);
    expect(findActiveHeadingIndexByLine(headings, 4)).toBe(1);
    expect(findActiveHeadingIndexByLine(headings, 10)).toBe(2);
  });
});

describe('resolveEffectiveOutlineLevel & collapseOutlineForPref (PA-256)', () => {
  it('applies exact level when present, nearest shallower when absent, and all when none shallower', () => {
    const full = extractOutlineHeadings('# A\n## B\n### C\n#### D\n');
    expect(resolveEffectiveOutlineLevel(full, 'all')).toBe('all');
    expect(resolveEffectiveOutlineLevel(full, 2)).toBe(2);
    const collapsedH2 = collapseOutlineForPref(full, 2);
    expect(full.filter((_, i) => isOutlineHeadingVisible(full, i, collapsedH2)).map((h) => h.id)).toEqual([
      'a',
      'b',
    ]);

    // Missing H2 in an H1 + H3 note falls back to nearest shallower (H1), hiding H3
    const h1AndH3 = extractOutlineHeadings('# Chapter 1\n### Detail 1\n# Chapter 2\n');
    expect(resolveEffectiveOutlineLevel(h1AndH3, 2)).toBe(1);
    const collapsedFallback = collapseOutlineForPref(h1AndH3, 2);
    expect(h1AndH3.filter((_, i) => isOutlineHeadingVisible(h1AndH3, i, collapsedFallback)).map((h) => h.id)).toEqual([
      'chapter-1',
      'chapter-2',
    ]);

    // Missing H3 in an H1 + H2 + H4 note falls back to nearest shallower (H2), hiding H4
    const h1H2H4 = extractOutlineHeadings('# Top\n## Mid\n#### Deep\n');
    expect(resolveEffectiveOutlineLevel(h1H2H4, 3)).toBe(2);
    expect(collapseOutlineForPref(h1H2H4, 3).has('mid')).toBe(true);

    // Missing H3 in an H1 + H2-only note falls back to H2, keeping both H1 and H2 expanded
    const h1H2Only = extractOutlineHeadings('# Top\n## Mid A\n## Mid B\n');
    expect(resolveEffectiveOutlineLevel(h1H2Only, 3)).toBe(2);
    expect(collapseOutlineForPref(h1H2Only, 3).size).toBe(0);

    // Saved H1 on an H2 + H3 note (no shallower heading) falls back to 'all'
    const h2AndH3 = extractOutlineHeadings('## Section\n### Sub\n');
    expect(resolveEffectiveOutlineLevel(h2AndH3, 1)).toBe('all');
    expect(collapseOutlineForPref(h2AndH3, 1).size).toBe(0);

    // Empty heading list resolves safely to 'all'
    expect(resolveEffectiveOutlineLevel([], 2)).toBe('all');
  });
});

describe('filterTopTwoOutlineLevels & resolveActiveFilteredHeadingId', () => {
  it('limits to H1 and H2 when both exist', () => {
    const headings = extractOutlineHeadings('# Intro\n## Setup\n### Step 1\n#### Detail\n## Usage\n');
    const topTwo = filterTopTwoOutlineLevels(headings);
    expect(topTwo.map((h) => [h.level, h.text])).toEqual([
      [1, 'Intro'],
      [2, 'Setup'],
      [2, 'Usage'],
    ]);
  });

  it('uses the top two levels present when a note starts below H1 or skips a level', () => {
    const startsAtH2 = extractOutlineHeadings('## Alpha\n### Beta\n#### Gamma\n## Delta\n');
    expect(filterTopTwoOutlineLevels(startsAtH2).map((h) => [h.level, h.text])).toEqual([
      [2, 'Alpha'],
      [3, 'Beta'],
      [2, 'Delta'],
    ]);

    const skipsH2 = extractOutlineHeadings('# Main\n### Sub\n#### Deep\n');
    expect(filterTopTwoOutlineLevels(skipsH2).map((h) => [h.level, h.text])).toEqual([
      [1, 'Main'],
      [3, 'Sub'],
    ]);

    // Depth 1 includes only the shallowest heading level present
    expect(filterTopOutlineLevels(startsAtH2, 1).map((h) => [h.level, h.text])).toEqual([
      [2, 'Alpha'],
      [2, 'Delta'],
    ]);

    // Depth 3 includes the 3rd distinct level present (not necessarily H3)
    const startsAtH2WithH5 = extractOutlineHeadings('## Alpha\n### Beta\n#### Gamma\n##### Delta\n');
    expect(filterTopOutlineLevels(startsAtH2WithH5, 3).map((h) => [h.level, h.text])).toEqual([
      [2, 'Alpha'],
      [3, 'Beta'],
      [4, 'Gamma'],
    ]);
    expect(filterTopOutlineLevels(skipsH2, 3).map((h) => [h.level, h.text])).toEqual([
      [1, 'Main'],
      [3, 'Sub'],
      [4, 'Deep'],
    ]);

    expect(filterTopTwoOutlineLevels([])).toEqual([]);
    expect(filterTopOutlineLevels(startsAtH2, 0)).toEqual([]);
  });

  it('maps a deeper active heading back to its visible top-two ancestor', () => {
    const headings = extractOutlineHeadings('# Intro\n## Setup\n### Step 1\n#### Detail\n## Usage\n');
    const topTwo = filterTopTwoOutlineLevels(headings);

    expect(resolveActiveFilteredHeadingId(headings, topTwo, 'setup')).toBe('setup');
    expect(resolveActiveFilteredHeadingId(headings, topTwo, 'step-1')).toBe('setup');
    expect(resolveActiveFilteredHeadingId(headings, topTwo, 'detail')).toBe('setup');
    expect(resolveActiveFilteredHeadingId(headings, topTwo, 'usage')).toBe('usage');
    expect(resolveActiveFilteredHeadingId(headings, topTwo, null)).toBeNull();
    expect(resolveActiveFilteredHeadingId(headings, topTwo, 'unknown')).toBeNull();
  });
});
