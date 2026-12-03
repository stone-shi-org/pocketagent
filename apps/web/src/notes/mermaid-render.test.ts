import { describe, expect, it } from 'vitest';
import { applyMermaidRenderResult } from '../components/MermaidDiagram.js';
import { describeMermaidError } from './mermaid-render.js';

describe('mermaid helpers (PA-201)', () => {
  it('extracts message and 1-based line number from parser errors', () => {
    expect(describeMermaidError(new Error('Parse error on line 4: Unexpected token'))).toEqual({
      error: 'Parse error on line 4: Unexpected token',
      line: 4,
    });
    expect(
      describeMermaidError({ str: 'Syntax error', hash: { loc: { first_line: 7 } } }),
    ).toEqual({
      error: 'Syntax error',
      line: 7,
    });
    expect(describeMermaidError(null)).toEqual({ error: 'Invalid Mermaid diagram.' });
  });

  it('keeps the last valid SVG when a subsequent render fails (flicker-free)', () => {
    const identity = (s: string) => s;
    const ok = applyMermaidRenderResult(
      { svg: '', error: null },
      { svg: '<svg><g/></svg>' },
      identity,
    );
    expect(ok).toEqual({ svg: '<svg><g/></svg>', error: null });

    const failed = applyMermaidRenderResult(
      ok,
      { error: 'Lexical error', line: 2 },
      identity,
    );
    expect(failed).toEqual({
      svg: '<svg><g/></svg>',
      error: { error: 'Lexical error', line: 2 },
    });
  });
});
