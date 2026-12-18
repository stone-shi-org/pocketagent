/**
 * Self-contained on-demand webpage content extractor injected into any
 * readable Chrome tab via `chrome.scripting.executeScript({ func, args })`.
 *
 * IMPORTANT: `extractReadablePageInTab` is serialized via `Function.prototype.toString`
 * by Chrome MV3, so it MUST remain 100% self-contained with zero references to
 * module-scope helpers or imports.
 *
 * Privacy & security invariants:
 * - Never reads `<input>`, `<textarea>`, `<select>`, `[type="password"]`,
 *   `[contenteditable]`, `[data-sensitive]`, `[autocomplete*="cc-"]`, or hidden
 *   DOM elements.
 * - Prefers semantic main/article containers over full-body page chrome, and
 *   preserves headings, code blocks, blockquotes, lists, and table rows.
 */

export interface ExtractedWebPagePayload {
  ok: boolean;
  error?: string;
  title?: string;
  url?: string;
  siteName?: string;
  byline?: string;
  description?: string;
  lang?: string;
  selection?: string;
  headings?: string[];
  content?: string;
  contentChars?: number;
  truncated?: boolean;
  extractionMode?: 'article' | 'main' | 'body';
}

export function extractReadablePageInTab(maxCharsArg = 24_000): ExtractedWebPagePayload {
  const maxChars = Math.min(48_000, Math.max(500, Math.floor(Number(maxCharsArg) || 24_000)));

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'CANVAS',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'AUDIO',
    'VIDEO',
    'INPUT',
    'TEXTAREA',
    'SELECT',
    'OPTION',
    'OPTGROUP',
    'DIALOG',
    'HEAD',
  ]);
  const CHROME_TAGS = new Set(['NAV', 'FOOTER', 'ASIDE', 'HEADER']);
  const BLOCK_TAGS = new Set([
    'P',
    'DIV',
    'SECTION',
    'ARTICLE',
    'MAIN',
    'UL',
    'OL',
    'DL',
    'DT',
    'DD',
    'FIGURE',
    'FIGCAPTION',
    'DETAILS',
    'SUMMARY',
    'TABLE',
    'THEAD',
    'TBODY',
    'TFOOT',
    'HR',
  ]);
  const CHROME_ROLE_RE = /^(navigation|banner|contentinfo|complementary|search|menu|menubar|toolbar|dialog)$/i;
  const CHROME_CLASS_RE =
    /\b(cookie|consent|gdpr|banner|sidebar|side-bar|navbar|nav-bar|breadcrumb|share-buttons|social-share|newsletter|subscribe|promo|advert|ad-slot|comments?-section|related-posts)\b/i;

  function isSensitiveOrHidden(el: Element, stripChrome: boolean): boolean {
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (SKIP_TAGS.has(tag)) return true;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
    if (el.hasAttribute('data-sensitive')) return true;

    const contentEditable = (el.getAttribute('contenteditable') || '').toLowerCase();
    if (contentEditable === '' && el.hasAttribute('contenteditable')) return true;
    if (contentEditable === 'true' || contentEditable === 'plaintext-only') return true;

    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (autocomplete.includes('cc-') || autocomplete.includes('password') || autocomplete.includes('one-time-code')) {
      return true;
    }

    const htmlEl = el as HTMLElement;
    if (htmlEl.style) {
      if (htmlEl.style.display === 'none' || htmlEl.style.visibility === 'hidden') return true;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      } catch {
        // ignore in non-browser mocks
      }
    }

    if (stripChrome) {
      if (CHROME_TAGS.has(tag)) return true;
      const role = el.getAttribute('role') || '';
      if (role && CHROME_ROLE_RE.test(role)) return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      const id = el.id || '';
      if ((cls && CHROME_CLASS_RE.test(cls)) || (id && CHROME_CLASS_RE.test(id))) {
        return true;
      }
    }
    return false;
  }

  function metaContent(selectors: string[]): string {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const val = el?.getAttribute('content')?.trim() || el?.textContent?.trim() || '';
      if (val) return val;
    }
    return '';
  }

  function pickContentRoot(): { root: Element | null; mode: 'article' | 'main' | 'body' } {
    const pickBest = (elements: Element[], minChars: number): Element | null => {
      let best: Element | null = null;
      let bestLen = 0;
      for (const el of elements) {
        if (isSensitiveOrHidden(el, false)) continue;
        const len = (el.textContent || '').trim().length;
        if (len >= minChars && len > bestLen) {
          best = el;
          bestLen = len;
        }
      }
      return best;
    };

    const articles = Array.from(document.querySelectorAll('article'));
    const bestArticle = pickBest(articles, 200);
    if (bestArticle) return { root: bestArticle, mode: 'article' };

    const mains = Array.from(
      document.querySelectorAll(
        'main, [role="main"], .markdown-body, .article-body, .article-content, .post-content, #mw-content-text, #content',
      ),
    );
    const bestMain = pickBest(mains, 160);
    if (bestMain) return { root: bestMain, mode: 'main' };

    return { root: document.body || document.documentElement, mode: 'body' };
  }

  function walkNode(
    node: Node,
    out: string[],
    state: { chars: number; limit: number; truncated: boolean },
    stripChrome: boolean,
  ): void {
    if (state.truncated) return;
    if (node.nodeType === 3) {
      const raw = (node.nodeValue || '').replace(/\s+/g, ' ');
      if (!raw || (raw === ' ' && (out.length === 0 || /\s$/.test(out[out.length - 1] || '')))) {
        return;
      }
      out.push(raw);
      state.chars += raw.length;
      if (state.chars >= state.limit) state.truncated = true;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isSensitiveOrHidden(el, stripChrome)) return;

    const tag = el.tagName ? el.tagName.toUpperCase() : '';

    if (tag === 'BR') {
      out.push('\n');
      state.chars += 1;
      return;
    }

    if (tag === 'PRE') {
      const codeText = (el.textContent || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trimEnd();
      if (codeText.trim()) {
        const block = `\n\`\`\`\n${codeText}\n\`\`\`\n`;
        out.push(block);
        state.chars += block.length;
        if (state.chars >= state.limit) state.truncated = true;
      }
      return;
    }

    if (/^H[1-6]$/.test(tag)) {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) {
        const level = Number(tag.slice(1)) || 2;
        const heading = `\n${'#'.repeat(Math.min(6, Math.max(1, level)))} ${txt}\n`;
        out.push(heading);
        state.chars += heading.length;
        if (state.chars >= state.limit) state.truncated = true;
      }
      return;
    }

    if (tag === 'TR') {
      const cells = Array.from(el.children || [])
        .filter((c) => {
          const ct = c.tagName ? c.tagName.toUpperCase() : '';
          return ct === 'TH' || ct === 'TD';
        })
        .map((c) => (c.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((s) => s.length > 0);
      if (cells.length > 0) {
        const row = `\n${cells.join(' | ')}\n`;
        out.push(row);
        state.chars += row.length;
        if (state.chars >= state.limit) state.truncated = true;
      }
      return;
    }

    if (tag === 'LI') {
      out.push('\n- ');
      state.chars += 3;
      const children = Array.from(el.childNodes || []);
      for (const child of children) {
        walkNode(child, out, state, stripChrome);
        if (state.truncated) break;
      }
      out.push('\n');
      state.chars += 1;
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) {
        const quote = `\n> ${txt}\n`;
        out.push(quote);
        state.chars += quote.length;
        if (state.chars >= state.limit) state.truncated = true;
      }
      return;
    }

    if (tag === 'BUTTON') {
      // Skip bare UI buttons so nav/action clutter does not drown article prose.
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) {
      out.push('\n');
      state.chars += 1;
    }
    const children = Array.from(el.childNodes || []);
    for (const child of children) {
      walkNode(child, out, state, stripChrome);
      if (state.truncated) break;
    }
    if (isBlock) {
      out.push('\n');
      state.chars += 1;
    }
  }

  try {
    const { root, mode } = pickContentRoot();
    if (!root) {
      return { ok: false, error: 'Page has no readable document body.' };
    }

    const headings: string[] = [];
    const seenHeadings = new Set<string>();
    const headingEls = Array.from(root.querySelectorAll('h1, h2, h3, h4')).slice(0, 80);
    for (const h of headingEls) {
      if (isSensitiveOrHidden(h, false)) continue;
      const txt = (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      if (txt && !seenHeadings.has(txt)) {
        seenHeadings.add(txt);
        headings.push(txt);
        if (headings.length >= 40) break;
      }
    }

    const out: string[] = [];
    const state = { chars: 0, limit: maxChars + 1024, truncated: false };
    walkNode(root, out, state, true);

    let text = out
      .join('')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    // If strict chrome stripping yielded very little on a web app, retry without chrome stripping.
    if (text.length < 80 && mode === 'body') {
      const retryOut: string[] = [];
      const retryState = { chars: 0, limit: maxChars + 1024, truncated: false };
      walkNode(root, retryOut, retryState, false);
      const retryText = retryOut
        .join('')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (retryText.length > text.length) {
        text = retryText;
        state.truncated = retryState.truncated;
      }
    }

    const truncated = state.truncated || text.length > maxChars;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars).trimEnd();
    }

    let selection = '';
    try {
      selection = (window.getSelection?.()?.toString() || '').trim().slice(0, 8_000);
    } catch {
      // ignore
    }

    const title =
      (document.title || '').trim() ||
      metaContent(['meta[property="og:title"]', 'meta[name="twitter:title"]']) ||
      headings[0] ||
      '';
    const siteName = metaContent(['meta[property="og:site_name"]', 'meta[name="application-name"]']);
    const byline = metaContent(['meta[name="author"]', 'meta[property="article:author"]', '[rel="author"]']);
    const description = metaContent([
      'meta[name="description"]',
      'meta[property="og:description"]',
    ]);
    const lang = (document.documentElement?.getAttribute('lang') || '').trim().slice(0, 32);

    return {
      ok: true,
      title: title.slice(0, 300),
      url: typeof window !== 'undefined' && window.location ? String(window.location.href).slice(0, 2048) : '',
      ...(siteName ? { siteName: siteName.slice(0, 160) } : {}),
      ...(byline ? { byline: byline.slice(0, 200) } : {}),
      ...(description ? { description: description.slice(0, 600) } : {}),
      ...(lang ? { lang } : {}),
      ...(selection ? { selection } : {}),
      ...(headings.length > 0 ? { headings } : {}),
      content: text,
      contentChars: text.length,
      truncated,
      extractionMode: mode,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to extract page content.',
    };
  }
}
