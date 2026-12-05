import { describe, expect, it } from 'vitest';
import {
  highlightCodeToHtml,
  normalizeCodeLanguage,
  tokenizeCode,
} from './code-highlight.js';

function assertLossless(code: string, lang?: string): ReturnType<typeof tokenizeCode> {
  const tokens = tokenizeCode(code, lang);
  expect(tokens.map((t) => t.text).join('')).toBe(code);
  let cursor = 0;
  for (const tok of tokens) {
    expect(tok.from).toBe(cursor);
    expect(tok.to).toBeGreaterThan(tok.from);
    expect(code.slice(tok.from, tok.to)).toBe(tok.text);
    cursor = tok.to;
  }
  expect(cursor).toBe(code.length);
  return tokens;
}

describe('code-highlight', () => {
  it('returns null family and plain unhighlighted output for empty or plaintext languages', () => {
    expect(normalizeCodeLanguage('')).toBeNull();
    expect(normalizeCodeLanguage('text')).toBeNull();
    expect(normalizeCodeLanguage('plaintext')).toBeNull();
    expect(normalizeCodeLanguage('TS')).toBe('js');
    expect(normalizeCodeLanguage('python3')).toBe('generic');
    expect(normalizeCodeLanguage('py')).toBe('python');

    const src = 'const notHighlighted = "plain";';
    const tokens = assertLossless(src, 'text');
    expect(tokens).toEqual([{ kind: 'plain', text: src, from: 0, to: src.length }]);
    expect(highlightCodeToHtml(src, '')).toBe('const notHighlighted = &quot;plain&quot;;');
  });

  it('highlights TypeScript/JavaScript keywords, strings, numbers, comments, types, and functions', () => {
    const src = [
      '// comment with const "string"',
      'export const mode: string = "live-preview";',
      'function run(n: number) { return Math.max(n, 42); }',
    ].join('\n');

    const tokens = assertLossless(src, 'ts');
    expect(tokens.some((t) => t.kind === 'comment' && t.text.includes('comment with const'))).toBe(true);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'export')).toBe(true);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tokens.some((t) => t.kind === 'type' && t.text === 'string')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"live-preview"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'function' && t.text === 'run')).toBe(true);
    expect(tokens.some((t) => t.kind === 'function' && t.text === 'max')).toBe(true);
    expect(tokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);

    const html = highlightCodeToHtml(src, 'ts');
    expect(html).toContain('<span class="note-syn-keyword">export</span>');
    expect(html).toContain('<span class="note-syn-string">&quot;live-preview&quot;</span>');
  });

  it('highlights Python, JSON, YAML, Bash, SQL, HTML, CSS, and Diff losslessly', () => {
    const pyTokens = assertLossless('@cache\ndef fib(n: int) -> int:\n    """doc"""\n    return n # end', 'python');
    expect(pyTokens.some((t) => t.kind === 'meta' && t.text === '@cache')).toBe(true);
    expect(pyTokens.some((t) => t.kind === 'keyword' && t.text === 'def')).toBe(true);
    expect(pyTokens.some((t) => t.kind === 'string' && t.text === '"""doc"""')).toBe(true);
    expect(pyTokens.some((t) => t.kind === 'comment' && t.text === '# end')).toBe(true);

    const jsonTokens = assertLossless('{"name": "PocketAgent", "port": 8787, "ok": true}', 'json');
    expect(jsonTokens.some((t) => t.kind === 'property' && t.text === '"name"')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === 'string' && t.text === '"PocketAgent"')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === 'number' && t.text === '8787')).toBe(true);
    expect(jsonTokens.some((t) => t.kind === 'constant' && t.text === 'true')).toBe(true);

    const yamlTokens = assertLossless('---\ntitle: Notes\nenabled: true # flag\n', 'yaml');
    expect(yamlTokens.some((t) => t.kind === 'meta' && t.text === '---')).toBe(true);
    expect(yamlTokens.some((t) => t.kind === 'property' && t.text === 'title')).toBe(true);
    expect(yamlTokens.some((t) => t.kind === 'constant' && t.text === 'true')).toBe(true);
    expect(yamlTokens.some((t) => t.kind === 'comment' && t.text === '# flag')).toBe(true);

    const shTokens = assertLossless('export PORT=8787\ncurl --silent "$URL" # fetch', 'bash');
    expect(shTokens.some((t) => t.kind === 'keyword' && t.text === 'export')).toBe(true);
    expect(shTokens.some((t) => t.kind === 'variable' && t.text === 'PORT')).toBe(true);
    expect(shTokens.some((t) => t.kind === 'attr' && t.text === '--silent')).toBe(true);
    expect(shTokens.some((t) => t.kind === 'string' && t.text === '"$URL"')).toBe(true);

    const sqlTokens = assertLossless("SELECT COUNT(*) FROM notes WHERE id = 1 -- check", 'sql');
    expect(sqlTokens.some((t) => t.kind === 'keyword' && t.text === 'SELECT')).toBe(true);
    expect(sqlTokens.some((t) => t.kind === 'function' && t.text === 'COUNT')).toBe(true);
    expect(sqlTokens.some((t) => t.kind === 'comment' && t.text === '-- check')).toBe(true);

    const htmlTokens = assertLossless('<!-- hi --><div class="box">ok</div>', 'html');
    expect(htmlTokens.some((t) => t.kind === 'comment' && t.text === '<!-- hi -->')).toBe(true);
    expect(htmlTokens.some((t) => t.kind === 'tag' && t.text === 'div')).toBe(true);
    expect(htmlTokens.some((t) => t.kind === 'attr' && t.text === 'class')).toBe(true);

    const cssTokens = assertLossless('.box { color: #1f2328; padding: 12px; }', 'css');
    expect(cssTokens.some((t) => t.kind === 'property' && t.text === 'color')).toBe(true);
    expect(cssTokens.some((t) => t.kind === 'number' && t.text === '#1f2328')).toBe(true);

    const diffTokens = assertLossless('@@ -1,2 +1,2 @@\n-old\n+new\n ctx', 'diff');
    expect(diffTokens.some((t) => t.kind === 'meta' && t.text.startsWith('@@'))).toBe(true);
    expect(diffTokens.some((t) => t.kind === 'deletion' && t.text === '-old')).toBe(true);
    expect(diffTokens.some((t) => t.kind === 'addition' && t.text === '+new')).toBe(true);
  });

  it('escapes HTML special characters safely in highlightCodeToHtml', () => {
    const html = highlightCodeToHtml('const x = "<script>alert(1)</script>";', 'ts');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});
