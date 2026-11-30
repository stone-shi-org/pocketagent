import { describe, expect, it } from 'vitest';
import { MAX_NOTE_CONTEXT_SELECTION_CHARS } from '@pocketagent/protocol';
import {
  buildEffectiveNotePromptContext,
  extractTextareaSelection,
  formatSelectionChipLabel,
  locateSelectionLinesInMarkdown,
} from './note-context.js';

describe('apps/web/src/notes/note-context', () => {
  it('extractTextareaSelection computes accurate 1-based line ranges', () => {
    const doc = 'line 1\nline 2\nline 3\nline 4';
    // Select "line 2"
    const s1 = extractTextareaSelection(doc, 7, 13, 'Notes/A.md');
    expect(s1).toEqual({
      notePath: 'Notes/A.md',
      text: 'line 2',
      startLine: 2,
      endLine: 2,
    });

    // Select "line 2\nline 3\n" (trailing newline should not count line 4)
    const s2 = extractTextareaSelection(doc, 7, 21, 'Notes/A.md');
    expect(s2).toEqual({
      notePath: 'Notes/A.md',
      text: 'line 2\nline 3\n',
      startLine: 2,
      endLine: 3,
    });

    // Empty or whitespace-only returns null
    expect(extractTextareaSelection(doc, 5, 5)).toBeNull();
    expect(extractTextareaSelection('   \n  ', 0, 6)).toBeNull();
  });

  it('extractTextareaSelection clamps selections longer than MAX_NOTE_CONTEXT_SELECTION_CHARS', () => {
    const big = 'x'.repeat(MAX_NOTE_CONTEXT_SELECTION_CHARS + 123);
    const sel = extractTextareaSelection(big, 0, big.length, 'Huge.md');
    expect(sel?.text).toHaveLength(MAX_NOTE_CONTEXT_SELECTION_CHARS);
    expect(sel?.truncatedChars).toBe(123);
  });

  it('locateSelectionLinesInMarkdown finds exact and Markdown-formatted lines and degrades gracefully', () => {
    const md = '# Overview\n\nThis has **bold text** and [[Roadmap|the roadmap]].\n\nSecond paragraph.';

    const exact = locateSelectionLinesInMarkdown(md, 'Second paragraph.', 'Doc.md');
    expect(exact).toEqual({
      notePath: 'Doc.md',
      text: 'Second paragraph.',
      startLine: 5,
      endLine: 5,
    });

    // Rendered Read mode strips `# ` and `**` and wikilink brackets
    const rendered = locateSelectionLinesInMarkdown(md, 'Overview\nThis has bold text and the roadmap.', 'Doc.md');
    expect(rendered?.startLine).toBe(1);
    expect(rendered?.endLine).toBe(3);

    // Unmappable text keeps text verbatim with null line numbers
    const unmappable = locateSelectionLinesInMarkdown(md, 'Completely unrelated text', 'Doc.md');
    expect(unmappable).toEqual({
      notePath: 'Doc.md',
      text: 'Completely unrelated text',
      startLine: null,
      endLine: null,
    });
  });

  it('buildEffectiveNotePromptContext respects chip dismissal flags', () => {
    const sel = { notePath: 'A.md', text: 'hello', startLine: 2, endLine: 2 };
    expect(
      buildEffectiveNotePromptContext({
        notePath: 'A.md',
        includeNotePath: true,
        selection: sel,
        includeSelection: true,
      }),
    ).toEqual({ notePath: 'A.md', selection: sel });

    // Dismissing selection keeps note path
    expect(
      buildEffectiveNotePromptContext({
        notePath: 'A.md',
        includeNotePath: true,
        selection: sel,
        includeSelection: false,
      }),
    ).toEqual({ notePath: 'A.md', selection: null });

    // Dismissing both yields null
    expect(
      buildEffectiveNotePromptContext({
        notePath: 'A.md',
        includeNotePath: false,
        selection: sel,
        includeSelection: false,
      }),
    ).toBeNull();
  });

  it('formatSelectionChipLabel formats single lines, ranges, and fallback counts', () => {
    expect(formatSelectionChipLabel({ text: 'a', startLine: 4, endLine: 4 })).toBe('L4');
    expect(formatSelectionChipLabel({ text: 'a\nb', startLine: 4, endLine: 9 })).toBe('L4–9');
    expect(formatSelectionChipLabel({ text: 'a\nb\nc', startLine: null, endLine: null })).toBe('3 lines');
    expect(formatSelectionChipLabel({ text: 'hello world', startLine: null, endLine: null })).toBe('11 chars');
  });
});
