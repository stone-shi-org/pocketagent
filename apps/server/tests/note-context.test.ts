import { describe, expect, it } from 'vitest';
import {
  ATTACHED_FILE_NOTE_PREFIX,
  ATTACHED_IMAGE_NOTE_PREFIX,
  NOTE_SELECTION_DATA_PREAMBLE,
  appendNoteContextToPrompt,
  clampSelectionText,
  formatNoteContextBlock,
  isNoContextSlashCommand,
  MAX_NOTE_CONTEXT_SELECTION_CHARS,
  parseAttachedFileNotes,
  parseNoteContextBlock,
  splitTrailingAttachedImageNotes,
} from '@pocketagent/protocol';

describe('PA-191 protocol note context helpers', () => {
  it('formats and round-trips a note-path-only context block', () => {
    const prompt = 'Summarize this note';
    const combined = appendNoteContextToPrompt(prompt, {
      notePath: 'Projects/Roadmap.md',
      selection: null,
    });
    expect(combined).toBe('Summarize this note\n\n[Current note: Projects/Roadmap.md]');

    const parsed = parseNoteContextBlock(combined);
    expect(parsed.text).toBe('Summarize this note');
    expect(parsed.noteContext).toEqual({
      notePath: 'Projects/Roadmap.md',
      selection: null,
    });
  });

  it('formats and round-trips a single-line and multi-line selection with line numbers', () => {
    const single = appendNoteContextToPrompt('Tighten this sentence', {
      notePath: 'Inbox/Ideas.md',
      selection: {
        notePath: 'Inbox/Ideas.md',
        text: 'Ship Notes 4 with visible chips.',
        startLine: 7,
        endLine: 7,
      },
    });
    expect(single).toContain('[Current note: Inbox/Ideas.md]');
    expect(single).toContain('[Selected text: Inbox/Ideas.md (line 7)]');
    expect(single).toContain(NOTE_SELECTION_DATA_PREAMBLE);
    expect(parseNoteContextBlock(single)).toEqual({
      text: 'Tighten this sentence',
      noteContext: {
        notePath: 'Inbox/Ideas.md',
        selection: {
          notePath: 'Inbox/Ideas.md',
          text: 'Ship Notes 4 with visible chips.',
          startLine: 7,
          endLine: 7,
        },
      },
    });

    const multi = appendNoteContextToPrompt('Rewrite these bullets', {
      notePath: 'Projects/Plan.md',
      selection: {
        notePath: 'Projects/Plan.md',
        text: '- item one\n- item two\n- item three',
        startLine: 12,
        endLine: 14,
      },
    });
    expect(multi).toContain('[Selected text: Projects/Plan.md (lines 12-14)]');
    expect(parseNoteContextBlock(multi)).toEqual({
      text: 'Rewrite these bullets',
      noteContext: {
        notePath: 'Projects/Plan.md',
        selection: {
          notePath: 'Projects/Plan.md',
          text: '- item one\n- item two\n- item three',
          startLine: 12,
          endLine: 14,
        },
      },
    });
  });

  it('supports selection-only context (when note chip was dismissed or line range is unknown)', () => {
    const combined = appendNoteContextToPrompt('Explain this quote', {
      notePath: null,
      selection: {
        notePath: 'Reading/Notes.md',
        text: 'Rendered paragraph from Read mode.',
        startLine: null,
        endLine: null,
      },
    });
    expect(combined).not.toContain('[Current note:');
    expect(combined).toContain('[Selected text: Reading/Notes.md]');
    expect(parseNoteContextBlock(combined)).toEqual({
      text: 'Explain this quote',
      noteContext: {
        notePath: null,
        selection: {
          notePath: 'Reading/Notes.md',
          text: 'Rendered paragraph from Read mode.',
          startLine: null,
          endLine: null,
        },
      },
    });
  });

  it('uses a longer backtick fence when the selection itself contains triple/quadruple backticks', () => {
    const trickySelection = 'Here is a code block:\n```ts\nconst x = 1;\n```\nAnd four ticks:\n````md\nhi\n````';
    const combined = appendNoteContextToPrompt('Check this fence', {
      notePath: 'Docs/Fences.md',
      selection: {
        notePath: 'Docs/Fences.md',
        text: trickySelection,
        startLine: 3,
        endLine: 10,
      },
    });
    expect(combined).toContain('`````text\n');
    expect(combined).toContain('\n`````');

    const parsed = parseNoteContextBlock(combined);
    expect(parsed.text).toBe('Check this fence');
    expect(parsed.noteContext?.selection?.text).toBe(trickySelection);
    expect(parsed.noteContext?.selection?.startLine).toBe(3);
    expect(parsed.noteContext?.selection?.endLine).toBe(10);
  });

  it('clamps oversized selections to MAX_NOTE_CONTEXT_SELECTION_CHARS and preserves truncation metadata', () => {
    const huge = 'a'.repeat(MAX_NOTE_CONTEXT_SELECTION_CHARS + 250);
    const clamped = clampSelectionText(huge);
    expect(clamped.text).toHaveLength(MAX_NOTE_CONTEXT_SELECTION_CHARS);
    expect(clamped.truncatedChars).toBe(250);

    const combined = appendNoteContextToPrompt('Summarize', {
      notePath: 'Big.md',
      selection: {
        notePath: 'Big.md',
        text: huge,
        startLine: 1,
        endLine: 500,
      },
    });
    expect(combined).toContain('(truncated, 250 chars omitted)');
    const parsed = parseNoteContextBlock(combined);
    expect(parsed.noteContext?.selection?.text).toHaveLength(MAX_NOTE_CONTEXT_SELECTION_CHARS);
    expect(parsed.noteContext?.selection?.truncatedChars).toBe(250);
  });

  it('omits note context for built-in control slash commands while preserving it for custom slash commands', () => {
    const ctx = {
      notePath: 'Welcome.md',
      selection: { notePath: 'Welcome.md', text: 'selected', startLine: 1, endLine: 1 },
    };
    expect(isNoContextSlashCommand('/clear')).toBe(true);
    expect(isNoContextSlashCommand('/compact focus on tasks')).toBe(true);
    expect(isNoContextSlashCommand('  /context')).toBe(true);
    expect(isNoContextSlashCommand('/mcp')).toBe(true);
    expect(isNoContextSlashCommand('/review explain this')).toBe(false);
    expect(isNoContextSlashCommand('/explain')).toBe(false);

    expect(appendNoteContextToPrompt('/clear', ctx)).toBe('/clear');
    expect(appendNoteContextToPrompt('/compact focus on tasks', ctx)).toBe('/compact focus on tasks');
    expect(appendNoteContextToPrompt('  /context', ctx)).toBe('  /context');

    const custom = appendNoteContextToPrompt('/review explain this', ctx);
    expect(custom).toContain('/review explain this');
    expect(custom).toContain('[Current note: Welcome.md]');
    expect(custom).toContain('[Selected text: Welcome.md (line 1)]');
    expect(custom).toContain(NOTE_SELECTION_DATA_PREAMBLE);
    expect(parseNoteContextBlock(custom).text).toBe('/review explain this');
  });

  it('parses legacy selection blocks without the data-boundary preamble for backward compatibility', () => {
    const legacy =
      'Tighten this\n\n[Current note: Projects/Plan.md]\n[Selected text: Projects/Plan.md (lines 2-3)]\n```text\nline two\nline three\n```';
    expect(parseNoteContextBlock(legacy)).toEqual({
      text: 'Tighten this',
      noteContext: {
        notePath: 'Projects/Plan.md',
        selection: {
          notePath: 'Projects/Plan.md',
          text: 'line two\nline three',
          startLine: 2,
          endLine: 3,
        },
      },
    });
  });

  it('interoperates cleanly when [Attached image saved to: ...] and [Attached file saved to: ...] follow the note context block', () => {
    const withNote = appendNoteContextToPrompt('Compare this screenshot and PDF with my note', {
      notePath: 'Meeting Notes/Q4 Plan.md',
      selection: {
        notePath: 'Meeting Notes/Q4 Plan.md',
        text: 'Target launch: Q4',
        startLine: 4,
        endLine: 4,
      },
    });
    const withImageAndFile =
      `${withNote}\n\n` +
      `${ATTACHED_IMAGE_NOTE_PREFIX}.pocketagent/attachments/attachment_1_ab.png]\n` +
      `${ATTACHED_FILE_NOTE_PREFIX}.pocketagent/uploads/spec.pdf]`;

    const afterFiles = parseAttachedFileNotes(withImageAndFile);
    expect(afterFiles.paths).toEqual(['.pocketagent/uploads/spec.pdf']);

    const afterImage = splitTrailingAttachedImageNotes(afterFiles.text);
    expect(afterImage.imageNotes).toEqual([
      `${ATTACHED_IMAGE_NOTE_PREFIX}.pocketagent/attachments/attachment_1_ab.png]`,
    ]);

    const afterNote = parseNoteContextBlock(afterImage.text);
    expect(afterNote.text).toBe('Compare this screenshot and PDF with my note');
    expect(afterNote.noteContext).toEqual({
      notePath: 'Meeting Notes/Q4 Plan.md',
      selection: {
        notePath: 'Meeting Notes/Q4 Plan.md',
        text: 'Target launch: Q4',
        startLine: 4,
        endLine: 4,
      },
    });
  });

  it('preserves mid-prompt literal [Current note: ...] text untouched when not trailing', () => {
    const prompt = 'Why does [Current note: example.md] appear in my log?\nPlease explain.';
    const parsed = parseNoteContextBlock(prompt);
    expect(parsed.noteContext).toBeNull();
    expect(parsed.text).toBe(prompt);
  });

  it('returns empty string for empty or null context', () => {
    expect(formatNoteContextBlock(null)).toBe('');
    expect(formatNoteContextBlock({ notePath: null, selection: null })).toBe('');
    expect(appendNoteContextToPrompt('hello', null)).toBe('hello');
  });
});
