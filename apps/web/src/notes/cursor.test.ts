import { describe, expect, it } from 'vitest';
import { preserveCursorPosition } from './cursor.js';

describe('preserveCursorPosition (PA-189)', () => {
  it('keeps cursor offset unchanged when text is appended after cursor', () => {
    const prev = 'line 1\nline 2\nline 3';
    const next = 'line 1\nline 2\nline 3\nline 4 appended';
    expect(preserveCursorPosition(prev, next, 10, 10)).toEqual({ start: 10, end: 10 });
  });

  it('shifts cursor forward when text is inserted above cursor so it stays on the same word', () => {
    const prev = 'alpha\nbeta\ngamma';
    const next = 'PREFIX\nalpha\nbeta\ngamma';
    const prevOffset = prev.indexOf('gamma');
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(next.slice(mapped.start)).toBe('gamma');
  });

  it('shifts cursor backward when text is deleted above cursor', () => {
    const prev = 'PREFIX\nalpha\nbeta\ngamma';
    const next = 'alpha\nbeta\ngamma';
    const prevOffset = prev.indexOf('gamma');
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(next.slice(mapped.start)).toBe('gamma');
  });

  it('preserves a text selection shifted by an insertion before it', () => {
    const prev = 'one\ntwo\nthree';
    const next = 'zero\none\ntwo\nthree';
    const start = prev.indexOf('two');
    const end = start + 3;
    const mapped = preserveCursorPosition(prev, next, start, end);
    expect(next.slice(mapped.start, mapped.end)).toBe('two');
  });

  it('clamps to valid line/column when the edited region contains the cursor or shrinks', () => {
    const prev = 'short\nvery long edited line here\nend';
    const next = 'short\ntiny\nend';
    // Cursor at line 1, col 20 -> clamped to end of "tiny" (line 1, col 4).
    const prevOffset = 'short\n'.length + 20;
    const mapped = preserveCursorPosition(prev, next, prevOffset, prevOffset);
    expect(mapped.start).toBe('short\ntiny'.length);
    expect(mapped.end).toBe(mapped.start);
  });
});
