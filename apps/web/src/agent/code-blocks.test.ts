import { describe, expect, it, vi } from 'vitest';
import {
  CODE_WRAP_PREF_STORAGE_KEY,
  loadCodeWrapPref,
  saveCodeWrapPref,
} from '../notes/code-wrap-pref.js';
import { enhanceCodeBlocks, handleCodeBlockClick, syncCodeBlockWrap } from './code-blocks.js';

interface MockEl {
  tagName: string;
  className: string;
  innerHTML: string;
  textContent: string;
  children: MockEl[];
  parentElement: MockEl | null;
  parentNode: MockEl | null;
  firstChild: MockEl | null;
  attributes: Record<string, string>;
  setAttribute: (name: string, val: string) => void;
  getAttribute: (name: string) => string | null;
  appendChild: (child: MockEl) => MockEl;
  insertBefore: (child: MockEl, ref: MockEl | null) => MockEl;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
  };
  querySelector: (sel: string) => MockEl | null;
  querySelectorAll: (sel: string) => MockEl[];
  closest: (sel: string) => MockEl | null;
}

function matchesSimpleSelector(el: MockEl, selector: string): boolean {
  if (selector.startsWith('.')) {
    return el.classList.contains(selector.slice(1));
  }
  return el.tagName.toLowerCase() === selector.toLowerCase();
}

function createMockElement(tagName: string): MockEl {
  const el: MockEl = {
    tagName: tagName.toUpperCase(),
    className: '',
    innerHTML: '',
    textContent: '',
    children: [],
    parentElement: null,
    parentNode: null,
    get firstChild() {
      return el.children[0] ?? null;
    },
    attributes: {},
    setAttribute(name: string, val: string) {
      el.attributes[name] = val;
    },
    getAttribute(name: string) {
      return name in el.attributes ? el.attributes[name]! : null;
    },
    appendChild(child: MockEl) {
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      el.children.push(child);
      child.parentElement = el;
      child.parentNode = el;
      return child;
    },
    insertBefore(child: MockEl, ref: MockEl | null) {
      if (child.parentElement) {
        const oldIdx = child.parentElement.children.indexOf(child);
        if (oldIdx >= 0) child.parentElement.children.splice(oldIdx, 1);
      }
      const idx = ref ? el.children.indexOf(ref) : -1;
      if (idx >= 0) {
        el.children.splice(idx, 0, child);
      } else {
        el.children.push(child);
      }
      child.parentElement = el;
      child.parentNode = el;
      return child;
    },
    classList: {
      contains: (cls: string) => el.className.split(/\s+/).filter(Boolean).includes(cls),
      add: (cls: string) => {
        const parts = el.className.split(/\s+/).filter(Boolean);
        if (!parts.includes(cls)) el.className = [...parts, cls].join(' ');
      },
      remove: (cls: string) => {
        el.className = el.className
          .split(/\s+/)
          .filter((c) => c && c !== cls)
          .join(' ');
      },
    },
    querySelector(sel: string) {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll(sel: string) {
      const results: MockEl[] = [];
      const walk = (node: MockEl) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, sel)) results.push(child);
          walk(child);
        }
      };
      walk(el);
      return results;
    },
    closest(sel: string) {
      let cur: MockEl | null = el;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
  };
  return el;
}

describe('code-blocks helper', () => {
  it('safely handles null container', () => {
    expect(() => enhanceCodeBlocks(null)).not.toThrow();
  });

  it('safely handles click with non-matching target', () => {
    const fakeEvent = {
      target: {
        closest: () => null,
      },
    } as unknown as MouseEvent;
    expect(() => handleCodeBlockClick(fakeEvent)).not.toThrow();
  });

  it('enhances pre elements and extracts language without adding wrap toggle by default', () => {
    // Construct lightweight mock DOM
    const createdElements: { tagName: string; className: string; innerHTML?: string; textContent?: string }[] = [];
    const mockDocument = {
      createElement: (tagName: string) => {
        const el: any = {
          tagName,
          className: '',
          innerHTML: '',
          textContent: '',
          children: [],
          attributes: {},
          setAttribute: (name: string, val: string) => {
            el.attributes[name] = val;
          },
          getAttribute: (name: string) => el.attributes[name],
          appendChild: (child: any) => {
            el.children.push(child);
            child.parentElement = el;
          },
          classList: {
            contains: (cls: string) => el.className.split(' ').includes(cls),
            add: (cls: string) => {
              el.className = `${el.className} ${cls}`.trim();
            },
          },
        };
        createdElements.push(el);
        return el;
      },
    };

    vi.stubGlobal('document', mockDocument);

    try {
      const codeNode: any = {
        className: 'language-typescript',
        textContent: 'const a = 1;',
      };
      const preNode: any = {
        parentElement: null,
        parentNode: {
          insertBefore: vi.fn(),
        },
        querySelector: (sel: string) => (sel === 'code' ? codeNode : null),
      };
      const container: any = {
        querySelectorAll: (sel: string) => (sel === 'pre' ? [preNode] : []),
      };

      enhanceCodeBlocks(container);

      expect(preNode.parentNode.insertBefore).toHaveBeenCalled();
      const wrapper = createdElements.find((e) => e.className === 'code-block-container');
      expect(wrapper).toBeDefined();
      const langSpan = createdElements.find((e) => e.className === 'code-block-lang');
      expect(langSpan?.textContent).toBe('typescript');
      const copyBtn = createdElements.find((e) => e.className === 'code-copy-btn');
      expect(copyBtn).toBeDefined();
      const wrapBtn = createdElements.find((e) => e.className.includes('code-wrap-btn'));
      expect(wrapBtn).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defaults language to code when no language class is specified', () => {
    const createdElements: any[] = [];
    const mockDocument = {
      createElement: (tagName: string) => {
        const el: any = {
          tagName,
          className: '',
          children: [],
          attributes: {},
          setAttribute: vi.fn(),
          appendChild: vi.fn(),
          classList: {
            contains: () => false,
          },
        };
        createdElements.push(el);
        return el;
      },
    };

    vi.stubGlobal('document', mockDocument);

    try {
      const preNode: any = {
        parentElement: null,
        parentNode: { insertBefore: vi.fn() },
        querySelector: () => null,
      };
      const container: any = {
        querySelectorAll: () => [preNode],
      };

      enhanceCodeBlocks(container);
      const langSpan = createdElements.find((e) => e.className === 'code-block-lang');
      expect(langSpan?.textContent).toBe('code');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('adds wrap toggle in note view mode, remembers persisted setting, and syncs all blocks on click', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    });
    vi.stubGlobal('document', {
      createElement: (tag: string) => createMockElement(tag),
    });

    try {
      // Seed saved preference = true before rendering.
      saveCodeWrapPref(true);

      const reader = createMockElement('article');
      reader.className = 'notes-reader answer';

      const pre1 = createMockElement('pre');
      const code1 = createMockElement('code');
      code1.className = 'language-ts';
      code1.textContent = 'const longLine = "abc";';
      pre1.appendChild(code1);

      const pre2 = createMockElement('pre');
      const code2 = createMockElement('code');
      code2.className = 'language-bash';
      code2.textContent = 'echo hello';
      pre2.appendChild(code2);

      reader.appendChild(pre1);
      reader.appendChild(pre2);

      enhanceCodeBlocks(reader as unknown as HTMLElement, { wrapToggle: true });

      const containers = reader.querySelectorAll('.code-block-container');
      expect(containers).toHaveLength(2);
      for (const c of containers) {
        expect(c.classList.contains('code-block-wrap')).toBe(true);
        const wrapBtn = c.querySelector('.code-wrap-btn');
        expect(wrapBtn).not.toBeNull();
        expect(wrapBtn!.classList.contains('active')).toBe(true);
        expect(wrapBtn!.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn!.getAttribute('title')).toBe('Disable line wrap');
      }

      // Click Wrap button on the first code block -> disables wrap across BOTH blocks and persists false.
      const firstWrapBtn = containers[0]!.querySelector('.code-wrap-btn')!;
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      handleCodeBlockClick({
        target: firstWrapBtn,
        preventDefault,
        stopPropagation,
      } as unknown as MouseEvent);

      expect(preventDefault).toHaveBeenCalled();
      expect(stopPropagation).toHaveBeenCalled();
      expect(store.get(CODE_WRAP_PREF_STORAGE_KEY)).toBe('false');
      expect(loadCodeWrapPref()).toBe(false);
      for (const c of containers) {
        expect(c.classList.contains('code-block-wrap')).toBe(false);
        const wrapBtn = c.querySelector('.code-wrap-btn')!;
        expect(wrapBtn.classList.contains('active')).toBe(false);
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
        expect(wrapBtn.getAttribute('title')).toBe('Enable line wrap');
      }

      // syncCodeBlockWrap toggles all containers cleanly in-place.
      syncCodeBlockWrap(reader as unknown as HTMLElement, true);
      for (const c of containers) {
        expect(c.classList.contains('code-block-wrap')).toBe(true);
        expect(c.querySelector('.code-wrap-btn')!.getAttribute('aria-pressed')).toBe('true');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('upgrades already-enhanced containers when called with wrapToggle: true', () => {
    vi.stubGlobal('document', {
      createElement: (tag: string) => createMockElement(tag),
    });
    try {
      const reader = createMockElement('article');
      const pre = createMockElement('pre');
      pre.appendChild(createMockElement('code'));
      reader.appendChild(pre);

      // First enhanced without wrap toggle.
      enhanceCodeBlocks(reader as unknown as HTMLElement);
      expect(reader.querySelector('.code-wrap-btn')).toBeNull();

      // Re-enhanced with wrapToggle + wrapped: true.
      enhanceCodeBlocks(reader as unknown as HTMLElement, { wrapToggle: true, wrapped: true });
      const container = reader.querySelector('.code-block-container')!;
      const wrapBtn = container.querySelector('.code-wrap-btn');
      const copyBtn = container.querySelector('.code-copy-btn');
      expect(wrapBtn).not.toBeNull();
      expect(copyBtn).not.toBeNull();
      expect(container.classList.contains('code-block-wrap')).toBe(true);
      expect(wrapBtn!.getAttribute('aria-pressed')).toBe('true');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
