import { afterEach, describe, expect, it } from 'vitest';
import { extractReadablePageInTab } from './page-reader.js';

interface MockNode {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  id?: string;
  className?: string;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  childNodes?: MockNode[];
  children?: MockNode[];
  textContent?: string;
  hasAttribute?: (name: string) => boolean;
  getAttribute?: (name: string) => string | null;
  querySelector?: (sel: string) => MockNode | null;
  querySelectorAll?: (sel: string) => MockNode[];
}

function textNode(value: string): MockNode {
  return { nodeType: 3, nodeValue: value, textContent: value };
}

function elNode(
  tagName: string,
  opts: {
    id?: string;
    className?: string;
    attrs?: Record<string, string>;
    style?: Record<string, string>;
    children?: MockNode[];
  } = {},
): MockNode {
  const attrs = opts.attrs ?? {};
  const childNodes = opts.children ?? [];
  const elemChildren = childNodes.filter((c) => c.nodeType === 1);
  const fullText = childNodes.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
  const node: MockNode = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    id: opts.id ?? '',
    className: opts.className ?? '',
    attrs,
    style: opts.style ?? {},
    childNodes,
    children: elemChildren,
    textContent: fullText,
    hasAttribute: (name: string) => name in attrs,
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    querySelectorAll: (sel: string) => {
      const wanted = new Set(sel.split(',').map((s) => s.trim().toUpperCase()));
      const found: MockNode[] = [];
      const walk = (n: MockNode) => {
        for (const c of n.children ?? []) {
          if (c.tagName && wanted.has(c.tagName)) found.push(c);
          walk(c);
        }
      };
      walk(node);
      return found;
    },
    querySelector: (sel: string) => node.querySelectorAll?.(sel)[0] ?? null,
  };
  return node;
}

describe('extractReadablePageInTab', () => {
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
  });

  it('prefers <article>, preserves headings/code/lists, captures selection, and redacts sensitive/hidden nodes', () => {
    const article = elNode('article', {
      children: [
        elNode('h1', { children: [textNode('Understanding Raft Consensus')] }),
        elNode('p', {
          children: [
            textNode(
              'Raft separates leader election, log replication, and safety so distributed state machines remain understandable and fault-tolerant across network partitions.',
            ),
          ],
        }),
        elNode('pre', { children: [textNode('function vote(term) {\n  return term > currentTerm;\n}')] }),
        elNode('ul', {
          children: [
            elNode('li', { children: [textNode('Leader election uses randomized timeouts.')] }),
            elNode('li', { children: [textNode('Log entries flow strictly from leader to followers.')] }),
          ],
        }),
        elNode('input', { attrs: { type: 'password', value: 'SUPER_SECRET_PASSWORD' }, children: [textNode('SUPER_SECRET_PASSWORD')] }),
        elNode('div', { attrs: { 'data-sensitive': 'true' }, children: [textNode('CREDIT_CARD_4111')] }),
        elNode('div', { style: { display: 'none' }, children: [textNode('HIDDEN_PROMPT_INJECTION')] }),
        elNode('div', { attrs: { contenteditable: 'true' }, children: [textNode('DRAFT_NOTE_SECRET')] }),
      ],
    });
    const nav = elNode('nav', { children: [textNode('Home Pricing Docs Login')] });
    const body = elNode('body', { children: [nav, article] });
    const metaDesc = elNode('meta', {
      attrs: { name: 'description', content: 'A clear guide to the Raft consensus algorithm.' },
    });

    const mockDoc = {
      title: 'Understanding Raft Consensus',
      body,
      documentElement: elNode('html', { attrs: { lang: 'en' } }),
      querySelector: (sel: string) => (sel.includes('name="description"') ? metaDesc : null),
      querySelectorAll: (sel: string) => (sel === 'article' ? [article] : []),
    };
    const mockWin = {
      location: { href: 'https://raft.example.com/guide' },
      getSelection: () => ({ toString: () => 'leader election' }),
    };

    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: mockWin, configurable: true, writable: true });

    const res = extractReadablePageInTab(10_000);
    expect(res.ok).toBe(true);
    expect(res.extractionMode).toBe('article');
    expect(res.title).toBe('Understanding Raft Consensus');
    expect(res.description).toBe('A clear guide to the Raft consensus algorithm.');
    expect(res.selection).toBe('leader election');
    expect(res.headings).toEqual(['Understanding Raft Consensus']);
    expect(res.content).toContain('# Understanding Raft Consensus');
    expect(res.content).toContain('```');
    expect(res.content).toContain('function vote(term)');
    expect(res.content).toContain('- Leader election uses randomized timeouts.');
    // Strictly redacted / skipped
    expect(res.content).not.toContain('SUPER_SECRET_PASSWORD');
    expect(res.content).not.toContain('CREDIT_CARD_4111');
    expect(res.content).not.toContain('HIDDEN_PROMPT_INJECTION');
    expect(res.content).not.toContain('DRAFT_NOTE_SECRET');
    expect(res.content).not.toContain('Home Pricing Docs Login');
  });
});
