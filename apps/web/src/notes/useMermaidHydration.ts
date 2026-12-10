import { createElement, useEffect, useRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MermaidDiagram } from '../components/MermaidDiagram.js';

export interface MermaidHydrationOptions {
  /**
   * False while a reply is still streaming: blocks stay plain code until the message is done.
   * Already hydrated diagrams in finished messages are kept. Default true.
   */
  enabled?: boolean;
}

const HOST_CLASS = 'dg-mermaid-host';
const HIDDEN_ATTR = 'data-mermaid-hydrated';

interface Entry {
  root: Root;
  code: string;
}

/**
 * PA-201 (ported from IQB IN-83): After rendered markdown HTML mounts (which emits
 * `<pre><code class="language-mermaid">`), replaces each Mermaid code block with
 * an interactive `<MermaidDiagram>` mounted in its own React root. The original
 * block is hidden rather than removed so React's `dangerouslySetInnerHTML` DOM
 * reconciliation remains intact.
 */
export function useMermaidHydration(
  containerRef: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
  opts: MermaidHydrationOptions = {},
): void {
  const rootsRef = useRef<Map<HTMLElement, Entry>>(new Map());
  const enabled = opts.enabled !== false;

  useEffect(() => {
    const roots = rootsRef.current;
    for (const [host, entry] of Array.from(roots.entries())) {
      if (!host.isConnected) {
        roots.delete(host);
        const r = entry.root;
        setTimeout(() => r.unmount(), 0);
      }
    }
    const container = containerRef.current;
    if (!enabled || !container) return;

    // If a hidden block was later wrapped by `enhanceCodeBlocks`, hide its wrapper too.
    container.querySelectorAll<HTMLElement>(`pre[${HIDDEN_ATTR}="1"]`).forEach((pre) => {
      const parent = pre.parentElement;
      if (parent?.classList.contains('code-block-container')) parent.style.display = 'none';
    });

    const codes = container.querySelectorAll<HTMLElement>('pre > code.language-mermaid');
    codes.forEach((codeEl) => {
      const pre = codeEl.parentElement;
      if (!pre || pre.getAttribute(HIDDEN_ATTR) === '1') return;
      if (pre.closest('[data-streaming="true"]')) return;
      const wrapper = pre.parentElement?.classList.contains('code-block-container')
        ? pre.parentElement
        : null;
      const block = wrapper ?? pre;
      const code = codeEl.textContent ?? '';
      const host = document.createElement('div');
      host.className = HOST_CLASS;
      const sourceLine = pre.getAttribute('data-source-line');
      if (sourceLine) host.setAttribute('data-source-line', sourceLine);
      block.parentNode?.insertBefore(host, block);
      pre.setAttribute(HIDDEN_ATTR, '1');
      pre.style.display = 'none';
      if (wrapper) wrapper.style.display = 'none';
      const root = createRoot(host);
      roots.set(host, { root, code });
      root.render(createElement(MermaidDiagram, { code }));
    });
  }, [...deps, enabled]);

  useEffect(() => {
    const roots = rootsRef.current;
    return () => {
      const all = Array.from(roots.values());
      roots.clear();
      setTimeout(() => all.forEach((e) => e.root.unmount()), 0);
    };
  }, []);
}
