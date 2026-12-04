import { describe, expect, it } from 'vitest';
import type { DocFileEntry } from '@pocketagent/protocol';
import { markdownToHtml } from './markdown.js';
import {
  createMathSlotCollector,
  findNextInlineMath,
  hydrateMathSlots,
  matchBlockMath,
  withMathSlotCollector,
} from './math.js';

function makeEntry(path: string): DocFileEntry {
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

describe('LaTeX math in Markdown', () => {
  it('renders inline $...$ math including the logQ example', () => {
    const md = '- **logQ Correction:** Subtract $\\log Q(v)$ from the logit.';
    const html = markdownToHtml(md);

    expect(html).toContain('<strong>logQ Correction:</strong>');
    expect(html).toContain('class="md-math-inline"');
    expect(html).toContain('class="katex"');
    expect(html).toContain('log');
    expect(html).not.toContain('$\\log Q(v)$');
  });

  it('protects underscores and asterisks inside inline math from emphasis parsing', () => {
    const html = markdownToHtml('Compute $a_1 + b_2$ and $x * y * z$ here.');

    expect(html).toContain('class="katex"');
    expect(html).not.toContain('<em>');
    expect(html).not.toContain('$a_1 + b_2$');
    expect(html).not.toContain('$x * y * z$');
  });

  it('renders inline math adjacent to CJK characters, punctuation, and bold', () => {
    const html = markdownToHtml('减去$\\log Q(v)$得到结果，以及 **$O(n \\log n)$** 和 ($x^2$)。');
    const count = (html.match(/class="md-math-inline"/g) ?? []).length;
    expect(count).toBe(3);
    expect(html).toContain('<strong><span class="md-math-inline">');
  });

  it('renders LaTeX \\(...\\) inline math and \\[...\\] display math', () => {
    const inlineHtml = markdownToHtml('Inline \\(\\alpha + \\beta\\) formula.');
    expect(inlineHtml).toContain('class="md-math-inline"');
    expect(inlineHtml).toContain('class="katex"');
    expect(inlineHtml).not.toContain('\\(\\alpha');

    const blockHtml = markdownToHtml('\\[\n\\sum_{i=1}^n x_i\n\\]');
    expect(blockHtml).toContain('class="md-math-block"');
    expect(blockHtml).toContain('class="katex-display"');
  });

  it('renders multi-line and single-line $$...$$ display math blocks', () => {
    const multi = [
      'Here is the loss:',
      '$$',
      '\\mathcal{L} = -\\log \\frac{e^{s(u,v) - \\log Q(v)}}{Z}',
      '$$',
    ].join('\n');
    const multiHtml = markdownToHtml(multi);
    expect(multiHtml).toContain('<p>Here is the loss:</p>');
    expect(multiHtml).toContain('class="md-math-block"');
    expect(multiHtml).toContain('class="katex-display"');

    const singleHtml = markdownToHtml('$$E = mc^2$$');
    expect(singleHtml).toContain('class="md-math-block"');
    expect(singleHtml).toContain('class="katex-display"');
  });

  it('does not merge two inline $$...$$ spans on the same line into one block', () => {
    expect(matchBlockMath('$$x = 1$$ and $$y = 2$$')).toBeNull();
    const html = markdownToHtml('$$x = 1$$ and $$y = 2$$');
    const inlineCount = (html.match(/class="md-math-inline md-math-inline-display"/g) ?? []).length;
    expect(inlineCount).toBe(2);
    expect(html).toContain(' and ');
  });

  it('does not misparse currency amounts, escaped dollars, or identifier dollars as math', () => {
    const cases = [
      'Costs $5 and $10 today.',
      'Range is $5-$10 or $5/$10.',
      'Price is $5 ($10 total).',
      'Escaped \\$5 and \\$10.',
      'Literal 100$ and foo$bar$baz.',
      'Single amount $42 only.',
    ];
    for (const c of cases) {
      const html = markdownToHtml(c);
      expect(html, `case: ${c}`).not.toContain('class="katex"');
    }
  });

  it('still renders valid math on the same line after currency amounts', () => {
    const html = markdownToHtml('Costs $5 and $10, with formula $x^2 + 1$.');
    expect(html).toContain('$5 and $10');
    expect(html).toContain('class="md-math-inline"');
    expect(html).toContain('class="katex"');
  });

  it('supports escaped literal dollar sign inside math ($\\$5$)', () => {
    const match = findNextInlineMath('Value $\\$5$ end');
    expect(match).not.toBeNull();
    expect(match?.tex).toBe('\\$5');
    const html = markdownToHtml('Value $\\$5$ end');
    expect(html).toContain('class="katex"');
  });

  it('never parses math inside inline code spans or fenced code blocks', () => {
    const md = [
      'Use `$\\log Q(v)$` literally.',
      '',
      '```tex',
      '$$',
      '\\log Q(v)',
      '$$',
      '```',
    ].join('\n');
    const html = markdownToHtml(md);
    expect(html).not.toContain('class="katex"');
    expect(html).toContain('<code>$\\log Q(v)$</code>');
  });

  it('renders math inside GFM table cells and Obsidian noteContext (including embeds)', () => {
    const md = [
      '| Term | Formula |',
      '| --- | --- |',
      '| logQ | $\\log Q(v)$ |',
      '',
      'See [[MathNote]] and ![[MathNote]] #ml/math',
    ].join('\n');

    const html = markdownToHtml(md, null, {
      entries: [makeEntry('Welcome.md'), makeEntry('MathNote.md')],
      sourcePath: 'Welcome.md',
      embeddedNotes: new Map([['MathNote.md', 'Embedded $\\sigma(z)$']]),
      resolveDownloadUrl: (p) => p,
    });

    expect((html.match(/class="katex"/g) ?? []).length).toBe(2);
    expect(html).toContain('data-note-path="MathNote.md"');
    expect(html).toContain('data-note-tag="ml/math"');
  });

  it('does not throw on invalid LaTeX and blocks unsafe KaTeX commands (trust: false)', () => {
    const broken = markdownToHtml('Bad $\\nonexistentMacro{\\frac{1}}$ text');
    expect(broken).toContain('class="katex-error"');

    const unsafe = markdownToHtml('$\\href{javascript:alert(1)}{click}$');
    expect(unsafe).not.toContain('<a ');
    expect(unsafe).not.toContain('href=');
  });

  it('shields KaTeX inline styles via nonce-keyed MathSlotCollector and ignores forged slots', () => {
    const collector = createMathSlotCollector();
    const intermediate = withMathSlotCollector(collector, () =>
      markdownToHtml('Subtract $\\log Q(v)$ and <span data-math-slot="forged-0"></span>'),
    );

    // Intermediate HTML emitted to DOMPurify carries only benign placeholders without inline styles.
    expect(intermediate).toContain('data-math-slot="');
    expect(intermediate).not.toContain('style="');
    expect(collector.slots.size).toBe(1);

    const hydrated = hydrateMathSlots(intermediate, collector);
    expect(hydrated).toContain('class="katex"');
    expect(hydrated).toContain('style="');
    expect(hydrated).toContain('data-math-slot="forged-0"');
  });
});
