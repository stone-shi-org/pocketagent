import { describe, expect, it } from 'vitest';
import {
  cleanMonacoPath,
  cleanXtermText,
  extractActiveEditorTabName,
  extractAiAssistMessages,
  extractExplorerFileNames,
  extractMonacoViewLinesText,
  extractPaneXtermText,
  extractRunTargetLabel,
  fallbackFilenameForLanguage,
  fnv1aHash,
  isScannableCodeFile,
  isSkippableExplorerDir,
} from './coderpad-extractors.js';

function makeMockElement(opts: {
  textContent?: string;
  innerText?: string;
  attrs?: Record<string, string>;
  queryMap?: Record<string, unknown[]>;
  style?: Record<string, string>;
  parent?: unknown;
  children?: unknown[];
}): Element {
  const attrs = opts.attrs ?? {};
  const queryMap = opts.queryMap ?? {};
  const el = {
    textContent: opts.textContent ?? '',
    innerText: opts.innerText ?? opts.textContent ?? '',
    style: opts.style ?? {},
    parentElement: opts.parent ?? null,
    children: opts.children ?? [],
    getAttribute: (name: string) => attrs[name] ?? null,
    querySelector: (sel: string) => queryMap[sel]?.[0] ?? null,
    querySelectorAll: (sel: string) => queryMap[sel] ?? [],
    closest: (sel: string) => (attrs['data-closest'] === sel ? el : null),
  };
  return el as unknown as Element;
}

describe('coderpad-extractors pure helpers', () => {
  it('computes deterministic fnv1aHash values', () => {
    expect(fnv1aHash('hello')).toBe(fnv1aHash('hello'));
    expect(fnv1aHash('hello')).not.toBe(fnv1aHash('world'));
  });

  it('normalizes Monaco URI paths and rejects internal/traversal paths', () => {
    expect(cleanMonacoPath('file:///src/main.py')).toBe('src/main.py');
    expect(cleanMonacoPath('/workspace/app/lru.ts')).toBe('app/lru.ts');
    expect(cleanMonacoPath('inmemory://model/1')).toBeNull();
    expect(cleanMonacoPath('../secret.txt')).toBeNull();
    expect(cleanMonacoPath('')).toBeNull();
  });

  it('maps language IDs to sensible fallback filenames', () => {
    expect(fallbackFilenameForLanguage('python')).toBe('solution.py');
    expect(fallbackFilenameForLanguage('typescript')).toBe('solution.ts');
    expect(fallbackFilenameForLanguage('java')).toBe('Solution.java');
    expect(fallbackFilenameForLanguage('cpp')).toBe('solution.cpp');
    expect(fallbackFilenameForLanguage('unknownlang')).toBe('solution.txt');
  });

  it('classifies skippable Explorer directories and scannable code files', () => {
    expect(isSkippableExplorerDir('node_modules')).toBe(true);
    expect(isSkippableExplorerDir('.git')).toBe(true);
    expect(isSkippableExplorerDir('__pycache__')).toBe(true);
    expect(isSkippableExplorerDir('src')).toBe(false);

    expect(isScannableCodeFile('src/lru.py')).toBe(true);
    expect(isScannableCodeFile('pom.xml')).toBe(true);
    expect(isScannableCodeFile('Dockerfile')).toBe(true);
    expect(isScannableCodeFile('logo.png')).toBe(false);
    expect(isScannableCodeFile('archive.zip')).toBe(false);
    expect(isScannableCodeFile('node_modules/pkg/index.js')).toBe(false);
  });

  it('extracts sorted Monaco view-lines text from DOM fallback', () => {
    const line2 = makeMockElement({ textContent: '  return x + 1', style: { top: '20px' } });
    const line1 = makeMockElement({ textContent: 'def f(x):', style: { top: '0px' } });
    const root = makeMockElement({
      queryMap: {
        '.view-lines .view-line': [line2, line1],
      },
    });
    expect(extractMonacoViewLinesText(root)).toBe('def f(x):\n  return x + 1');
  });

  it('cleans xterm text and extracts pane output by aria-label', () => {
    expect(cleanXtermText('hello\u00a0world\r\nline2   ')).toBe('hello world\nline2');

    const xtermEl = makeMockElement({
      innerText: 'AssertionError: expected 2\n1 failed, 3 passed',
    });
    const paneParent = makeMockElement({
      queryMap: {
        '.xterm': [xtermEl],
        '.xterm, .monaco-editor, textarea, [role="log"], [data-testid*="ai-assist"]': [xtermEl],
      },
    });
    const header = makeMockElement({
      attrs: { 'aria-label': 'Program Output' },
      parent: paneParent,
    });
    const doc = {
      querySelector: (sel: string) => (sel === '[aria-label="Program Output"]' ? header : null),
      querySelectorAll: () => [],
    } as unknown as Document;

    expect(extractPaneXtermText(doc, 'Program Output')).toBe(
      'AssertionError: expected 2\n1 failed, 3 passed',
    );
  });

  it('extracts run target label, Explorer file names, active tab name, and AI Assist CLI text', () => {
    const runBtn = makeMockElement({ textContent: 'Run Tests (pytest)' });

    const explorerFile1 = makeMockElement({ innerText: 'lru.py' });
    const explorerFile2 = makeMockElement({ innerText: 'README.md' });
    const explorerRoot = makeMockElement({
      innerText: 'PROJECT\nlru.py\nREADME.md',
      queryMap: {
        'div, li, span, button': [explorerFile1, explorerFile2],
      },
    });
    const uploadInput = makeMockElement({ parent: explorerRoot });

    const activeTab = makeMockElement({ innerText: 'lru.py' });
    const editorContainer = makeMockElement({
      queryMap: {
        '.xterm, .monaco-editor, textarea, [role="log"], [data-testid*="ai-assist"]': [activeTab],
        '[role="tab"][aria-selected="true"], [data-active="true"], button, [class*="tab"]': [activeTab],
      },
    });
    const editorHeader = makeMockElement({ parent: editorContainer });

    const aiXterm = makeMockElement({
      innerText: 'Claude Code session: check eviction order in lru.py',
    });
    const aiPane = makeMockElement({
      textContent: 'AI Assist Claude Code',
      queryMap: {
        '.xterm': [aiXterm],
        '.xterm, .monaco-editor, textarea, [role="log"], [data-testid*="ai-assist"]': [aiXterm],
      },
    });
    const aiHeader = makeMockElement({ parent: aiPane });

    const doc = {
      querySelector: (sel: string) => {
        if (sel === '[data-testid="file-tree-upload-input"]') return uploadInput;
        if (sel === '[aria-label="Editor"]') return editorHeader;
        if (sel === '[aria-label="AI Assist"]') return aiHeader;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('button')) return [runBtn];
        return [];
      },
    } as unknown as Document;

    expect(extractRunTargetLabel(doc)).toContain('pytest');
    expect(extractExplorerFileNames(doc)).toEqual(['lru.py', 'README.md']);
    expect(extractActiveEditorTabName(doc)).toBe('lru.py');
    const msgs = extractAiAssistMessages(doc);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.mode).toBe('Claude Code');
    expect(msgs[0]?.text).toContain('eviction order');
  });
});
