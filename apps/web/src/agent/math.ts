import katex from 'katex';
import type { TokenizerAndRendererExtension, Tokens } from 'marked';

/**
 * Shared LaTeX math parsing and KaTeX rendering for both Markdown views
 * (`renderMarkdown` / `note-markdown`) and CodeMirror 6 Live Preview.
 *
 * Security posture:
 * - KaTeX is always invoked with `trust: false`, `throwOnError: false`,
 *   `strict: false`, `maxSize: 500`, and `maxExpand: 1000` so untrusted TeX
 *   cannot emit scripts, event handlers, arbitrary URLs, or layout DoS.
 * - Because `renderMarkdown` keeps `FORBID_ATTR: ['style']` on DOMPurify for
 *   all untrusted Markdown HTML (and KaTeX layout relies on inline `style` and
 *   MathML/SVG elements), `renderMarkdown` collects KaTeX output into a
 *   per-call nonce-keyed `MathSlotCollector` and hydrates the placeholder slots
 *   only after DOMPurify finishes sanitizing the surrounding HTML.
 */

const KATEX_OPTIONS = {
  throwOnError: false,
  strict: false,
  trust: false,
  maxSize: 500,
  maxExpand: 1000,
  output: 'htmlAndMathml' as const,
};

/** Renders a TeX expression to a KaTeX HTML+MathML fragment (without outer wrapper). */
export function renderKatexFragment(tex: string, displayMode: boolean): string {
  return katex.renderToString(tex.trim(), {
    ...KATEX_OPTIONS,
    displayMode,
  });
}

/** Renders a block-level display math container (`<div class="md-math-block">...</div>`). */
export function renderMathBlockHtml(tex: string): string {
  return `<div class="md-math-block">${renderKatexFragment(tex, true)}</div>\n`;
}

/** Renders an inline math container (`<span class="md-math-inline">...</span>`). */
export function renderMathInlineHtml(tex: string, displayMode = false): string {
  const cls = displayMode ? 'md-math-inline md-math-inline-display' : 'md-math-inline';
  return `<span class="${cls}">${renderKatexFragment(tex, displayMode)}</span>`;
}

export interface MathSlotCollector {
  readonly nonce: string;
  readonly slots: Map<string, string>;
  register(renderedHtml: string, block: boolean): string;
}

function makeNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Creates a per-render collector that shields trusted KaTeX HTML from DOMPurify's `style` stripping. */
export function createMathSlotCollector(): MathSlotCollector {
  const nonce = makeNonce();
  const slots = new Map<string, string>();
  return {
    nonce,
    slots,
    register(renderedHtml: string, block: boolean): string {
      const id = `${nonce}-${slots.size}`;
      slots.set(id, renderedHtml);
      return block
        ? `<div class="md-math-block" data-math-slot="${id}"></div>\n`
        : `<span class="md-math-inline" data-math-slot="${id}"></span>`;
    },
  };
}

const MATH_SLOT_RE = /<(span|div)\b[^>]*\bdata-math-slot="([^"]+)"[^>]*><\/\1>/g;

let activeMathSlotCollector: MathSlotCollector | null = null;

/**
 * Runs a synchronous markdown parse while routing all KaTeX output (including
 * cached `Marked` instances and nested note transclusions) into `collector`.
 */
export function withMathSlotCollector<T>(collector: MathSlotCollector | null, fn: () => T): T {
  const prev = activeMathSlotCollector;
  activeMathSlotCollector = collector;
  try {
    return fn();
  } finally {
    activeMathSlotCollector = prev;
  }
}

/** Replaces nonce-keyed placeholder elements with their rendered KaTeX HTML after DOMPurify runs. */
export function hydrateMathSlots(sanitizedHtml: string, collector: MathSlotCollector): string {
  if (collector.slots.size === 0) return sanitizedHtml;
  return sanitizedHtml.replace(MATH_SLOT_RE, (full, _tag: string, id: string) => {
    const rendered = collector.slots.get(id);
    return rendered ?? full;
  });
}

// ---- Math delimiter scanners ------------------------------------------------

export interface InlineMathMatch {
  start: number;
  end: number;
  tex: string;
  displayMode: boolean;
  openLen: number;
  closeLen: number;
}

export interface BlockMathMatch {
  raw: string;
  tex: string;
}

function isEscapedAt(src: string, index: number): boolean {
  let backslashes = 0;
  let i = index - 1;
  while (i >= 0 && src[i] === '\\') {
    backslashes++;
    i--;
  }
  return (backslashes & 1) === 1;
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isSpaceOrTab(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function isLineBreak(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r';
}

/**
 * Attempts to match an inline math expression (`$...$`, `$$...$$`, `\(...\)`,
 * or `\[...\]`) starting at `index` in `src`. Stays within a single line so a
 * stray `$` can never swallow subsequent paragraphs.
 */
export function matchInlineMathAt(src: string, index: number): InlineMathMatch | null {
  const ch = src[index];
  if (ch === '$') {
    if (isEscapedAt(src, index)) return null;

    // Inline display math `$$...$$`
    if (src[index + 1] === '$') {
      // Do not match `$$$` as empty `$$` + `$`.
      if (src[index + 2] === '$') return null;
      let i = index + 2;
      while (i < src.length && !isLineBreak(src[i])) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '$') {
          const tex = src.slice(index + 2, i);
          if (!tex.trim()) return null;
          return {
            start: index,
            end: i + 2,
            tex,
            displayMode: true,
            openLen: 2,
            closeLen: 2,
          };
        }
        i++;
      }
      return null;
    }

    // Inline single-dollar math `$...$` (Pandoc / Obsidian / GitHub rules).
    // Reject ASCII word characters right before `$` (e.g. `100$`, `foo$bar$`)
    // while still permitting CJK characters, punctuation, and whitespace.
    if (index > 0 && (isAsciiAlphaNum(src[index - 1]) || src[index - 1] === '$')) {
      return null;
    }
    const next = src[index + 1];
    if (!next || isSpaceOrTab(next) || isLineBreak(next) || next === '$') {
      return null;
    }

    let i = index + 1;
    while (i < src.length && !isLineBreak(src[i])) {
      if (src[i] === '\\') {
        i += 2;
        continue;
      }
      if (src[i] === '$') {
        // In LaTeX an unescaped `$` always terminates math mode, so if this
        // closing `$` fails currency guards (preceded by whitespace or followed
        // by a digit / another `$`), abort this opening `$` immediately instead
        // of swallowing across `$5 and $10` into a later `$x$`.
        if (
          isSpaceOrTab(src[i - 1]) ||
          isAsciiDigit(src[i + 1]) ||
          src[i + 1] === '$' ||
          i === index + 1
        ) {
          return null;
        }
        return {
          start: index,
          end: i + 1,
          tex: src.slice(index + 1, i),
          displayMode: false,
          openLen: 1,
          closeLen: 1,
        };
      }
      i++;
    }
    return null;
  }

  // LaTeX inline `\(...\)` or inline `\[...\]`
  if (ch === '\\' && !isEscapedAt(src, index)) {
    const opener = src[index + 1];
    if (opener !== '(' && opener !== '[') return null;
    const closer = opener === '(' ? ')' : ']';
    let i = index + 2;
    while (i < src.length && !isLineBreak(src[i])) {
      if (src[i] === '\\') {
        if (src[i + 1] === closer) {
          const tex = src.slice(index + 2, i);
          if (!tex.trim()) return null;
          return {
            start: index,
            end: i + 2,
            tex,
            displayMode: opener === '[',
            openLen: 2,
            closeLen: 2,
          };
        }
        i += 2;
        continue;
      }
      i++;
    }
    return null;
  }

  return null;
}

/** Finds the first valid inline math span at or after `fromIndex`. */
export function findNextInlineMath(src: string, fromIndex = 0): InlineMathMatch | null {
  for (let i = fromIndex; i < src.length; i++) {
    const ch = src[i];
    if (ch !== '$' && ch !== '\\') continue;
    const match = matchInlineMathAt(src, i);
    if (match) return match;
    if (ch === '$' && src[i + 1] === '$') {
      // Skip past consecutive `$` so an unmatched `$$` is not re-checked as `$`.
      while (i + 1 < src.length && src[i + 1] === '$') i++;
    }
  }
  return null;
}

/**
 * Matches a block-level display math block at offset 0 of `src`:
 * - `$$ ... $$` (single-line or multi-line, optional 0-3 spaces indent)
 * - `\[ ... \]` (single-line or multi-line, optional 0-3 spaces indent)
 */
export function matchBlockMath(src: string): BlockMathMatch | null {
  const openMatch = /^[ \t]{0,3}(\$\$|\\\[)/.exec(src);
  if (!openMatch) return null;

  const delim = openMatch[1]!;
  const isDollar = delim === '$$';
  const contentStart = openMatch[0].length;
  // Do not treat `$$$` as a `$$` block delimiter.
  if (isDollar && src[contentStart] === '$') return null;

  let i = contentStart;
  while (i < src.length) {
    if (src[i] === '\\') {
      if (!isDollar && src[i + 1] === ']') {
        const afterClose = src.slice(i + 2);
        const tailMatch = /^[ \t]*(?:\r?\n|$)/.exec(afterClose);
        if (!tailMatch) return null;
        const tex = src.slice(contentStart, i);
        if (!tex.trim()) return null;
        return {
          raw: src.slice(0, i + 2 + tailMatch[0].length),
          tex,
        };
      }
      i += 2;
      continue;
    }

    if (isDollar && src[i] === '$' && src[i + 1] === '$' && src[i + 2] !== '$') {
      const afterClose = src.slice(i + 2);
      const tailMatch = /^[ \t]*(?:\r?\n|$)/.exec(afterClose);
      if (!tailMatch) return null;
      const tex = src.slice(contentStart, i);
      if (!tex.trim()) return null;
      return {
        raw: src.slice(0, i + 2 + tailMatch[0].length),
        tex,
      };
    }
    i++;
  }

  return null;
}

// ---- Marked extensions ------------------------------------------------------

interface MathBlockToken extends Tokens.Generic {
  type: 'mathBlock';
  raw: string;
  tex: string;
}

interface MathInlineToken extends Tokens.Generic {
  type: 'mathInline';
  raw: string;
  tex: string;
  displayMode: boolean;
}

/**
 * Builds block and inline `marked` extensions for LaTeX math.
 *
 * When invoked inside `withMathSlotCollector` (used by `renderMarkdown`),
 * rendered KaTeX HTML is parked in the active collector and a benign
 * `data-math-slot` placeholder is returned for DOMPurify to preserve. When no
 * collector is active (`markdownToHtml` callers and tests), rendered KaTeX HTML
 * is returned directly.
 */
export function createMathExtensions(): TokenizerAndRendererExtension[] {
  const mathBlock: TokenizerAndRendererExtension = {
    name: 'mathBlock',
    level: 'block',
    start(src) {
      const re = /^[ \t]{0,3}(?:\$\$|\\\[)/gm;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        if (matchBlockMath(src.slice(m.index))) {
          return m.index;
        }
      }
      return undefined;
    },
    tokenizer(src): MathBlockToken | undefined {
      const matched = matchBlockMath(src);
      if (!matched) return undefined;
      return {
        type: 'mathBlock',
        raw: matched.raw,
        tex: matched.tex,
      };
    },
    renderer(token) {
      const { tex } = token as MathBlockToken;
      const sourceLine = (token as { __sourceLine?: number }).__sourceLine;
      let rendered = renderMathBlockHtml(tex);
      if (typeof sourceLine === 'number' && sourceLine >= 1) {
        rendered = rendered.replace(/^<div\b/, `<div data-source-line="${sourceLine}"`);
      }
      return activeMathSlotCollector ? activeMathSlotCollector.register(rendered, true) : rendered;
    },
  };

  const mathInline: TokenizerAndRendererExtension = {
    name: 'mathInline',
    level: 'inline',
    start(src) {
      const matched = findNextInlineMath(src, 0);
      return matched ? matched.start : undefined;
    },
    tokenizer(src): MathInlineToken | undefined {
      const matched = matchInlineMathAt(src, 0);
      if (!matched) return undefined;
      return {
        type: 'mathInline',
        raw: src.slice(0, matched.end),
        tex: matched.tex,
        displayMode: matched.displayMode,
      };
    },
    renderer(token) {
      const { tex, displayMode } = token as MathInlineToken;
      const rendered = renderMathInlineHtml(tex, displayMode);
      return activeMathSlotCollector ? activeMathSlotCollector.register(rendered, false) : rendered;
    },
  };

  return [mathBlock, mathInline];
}
