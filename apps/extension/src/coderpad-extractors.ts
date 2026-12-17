/**
 * Pure extraction & normalization helpers for CoderPad.io (`app.coderpad.io`),
 * ported from PrepLeet CoderPad Bridge (IQB commits 145b8ce9 / c8ea8e20 / 16a5e7c1).
 * Bundled into `coderpad-content.js` AND directly unit-tested in Vitest.
 */

export interface ExtractedAiAssistMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  mode: string;
}

export function fnv1aHash(str: string): string {
  let h = 0x811c9dc5;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function fallbackFilenameForLanguage(languageId: string | undefined | null): string {
  const id = String(languageId || '').trim().toLowerCase();
  const map: Record<string, string> = {
    python: 'solution.py',
    python3: 'solution.py',
    java: 'Solution.java',
    cpp: 'solution.cpp',
    c: 'solution.c',
    javascript: 'solution.js',
    typescript: 'solution.ts',
    go: 'main.go',
    rust: 'main.rs',
    ruby: 'solution.rb',
    sql: 'query.sql',
    csharp: 'Solution.cs',
    kotlin: 'Solution.kt',
    swift: 'Solution.swift',
    php: 'solution.php',
    shell: 'script.sh',
  };
  return map[id] || 'solution.txt';
}

export function cleanMonacoPath(rawPath: string | undefined | null): string | null {
  let p = String(rawPath || '').trim();
  if (!p || /^inmemory:\/\//i.test(p)) return null;
  p = p.replace(/^file:\/\//i, '');
  p = p.replace(/\\/g, '/');
  p = p.replace(/^\.\//, '');
  p = p.replace(/^\/?(home\/coderpad\/app|workspace|project|app|~\/app)\//i, '');
  p = p.replace(/^PROJECT\//i, '');
  p = p.replace(/^\.\//, '');
  p = p.replace(/^\/+/, '');
  if (!p || p.includes('..') || !/^[A-Za-z0-9_./-]+$/.test(p)) return null;
  return p;
}

export function extractMonacoViewLinesText(editorRoot: Element | null): string {
  if (!editorRoot || typeof editorRoot.querySelectorAll !== 'function') return '';
  const lineEls = Array.from(editorRoot.querySelectorAll('.view-lines .view-line'));
  if (lineEls.length === 0) return '';
  const positioned = lineEls.map((el, idx) => {
    const htmlEl = el as HTMLElement;
    const topAttr = htmlEl.style && htmlEl.style.top ? parseFloat(htmlEl.style.top) : NaN;
    return {
      top: Number.isFinite(topAttr) ? topAttr : idx * 18,
      text: (el.textContent || '').replace(/\u00a0/g, ' '),
    };
  });
  positioned.sort((a, b) => a.top - b.top);
  return positioned.map((l) => l.text).join('\n');
}

export function findPaneContainerByAria(doc: Document | null, ariaLabel: string): Element | null {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const header = doc.querySelector(`[aria-label="${ariaLabel}"]`);
  if (!header) return null;
  let cur: Element | null = header.parentElement;
  for (let depth = 0; depth < 8 && cur; depth++) {
    if (
      cur.querySelector(
        '.xterm, .monaco-editor, textarea, [role="log"], [data-testid*="ai-assist"]',
      )
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return header.parentElement;
}

export function cleanXtermText(raw: string | undefined | null): string {
  return String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export function extractPaneXtermText(
  doc: Document | null,
  ariaLabel: string,
  fallbackIndex?: number,
): string {
  const pane = findPaneContainerByAria(doc, ariaLabel);
  if (pane) {
    const xterm = pane.querySelector('.xterm') as HTMLElement | null;
    if (xterm) {
      const txt = cleanXtermText(xterm.innerText || xterm.textContent || '');
      if (txt) return txt;
    }
  }
  if (typeof fallbackIndex === 'number' && doc && typeof doc.querySelectorAll === 'function') {
    const xterms = Array.from(doc.querySelectorAll('.xterm'));
    const el = xterms[fallbackIndex] as HTMLElement | undefined;
    if (el) return cleanXtermText(el.innerText || el.textContent || '');
  }
  return '';
}

export function extractRunTargetLabel(doc: Document | null): string {
  if (!doc || typeof doc.querySelectorAll !== 'function') return '';
  const btns = Array.from(doc.querySelectorAll('button'));
  for (const b of btns) {
    const txt = (b.innerText || b.textContent || '').trim().replace(/\s+/g, ' ');
    if (/^Run\b/i.test(txt) && txt.length < 80) {
      return txt;
    }
  }
  return '';
}

const SKIP_EXPLORER_DIRS = new Set([
  'data',
  'node_modules',
  'target',
  '.git',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'out',
  '.idea',
  '.vscode',
  '.mvn',
  '.pytest_cache',
]);

export function isSkippableExplorerDir(name: string | undefined | null): boolean {
  const clean = String(name || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  return SKIP_EXPLORER_DIRS.has(clean);
}

export function isScannableCodeFile(nameOrPath: string | undefined | null): boolean {
  const raw = String(nameOrPath || '').trim();
  if (!raw || raw.length > 200 || raw.includes('..')) return false;
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (isSkippableExplorerDir(parts[i])) return false;
  }
  const base = parts[parts.length - 1] || '';
  if (!base) return false;
  if (/_big\.txt$/i.test(base) || /monster\.txt$/i.test(base)) return false;
  if (
    /^(\.cpad|pom\.xml|requirements\.txt|package\.json|Makefile|Dockerfile|README\.md|Notes\.md)$/i.test(
      base,
    )
  ) {
    return true;
  }
  return /^[A-Za-z0-9_.-]+\.(py|java|js|ts|tsx|jsx|cpp|cc|cxx|c|h|hpp|go|rs|rb|kt|cs|php|sql|sh|md|xml|yml|yaml|toml|ini|cfg)$/i.test(
    base,
  );
}

export function findExplorerContainer(doc: Document | null): Element | null {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const upload = doc.querySelector('[data-testid="file-tree-upload-input"]');
  if (upload) {
    let cur: Element | null = upload.parentElement;
    for (let i = 0; i < 6 && cur; i++) {
      const htmlCur = cur as HTMLElement;
      const txt = htmlCur.innerText || cur.textContent || '';
      if (txt.includes('PROJECT') || cur.querySelector('[aria-label="File Tree"]')) {
        return cur;
      }
      cur = cur.parentElement;
    }
    if (upload.parentElement) return upload.parentElement;
  }
  return findPaneContainerByAria(doc, 'Explorer');
}

export function extractExplorerFileNames(doc: Document | null): string[] {
  const root = findExplorerContainer(doc);
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const nodes = Array.from(root.querySelectorAll('div, li, span, button')).slice(0, 400);
  for (const el of nodes) {
    if (el.children && el.children.length > 2) continue;
    const htmlEl = el as HTMLElement;
    const txt = (htmlEl.innerText || el.textContent || '').trim();
    if (!txt || txt.includes('\n') || txt.length > 100) continue;
    if (
      /^(\.cpad|pom\.xml|requirements\.txt|package\.json|Makefile|Dockerfile|[A-Za-z0-9_.-]+\.(py|java|js|ts|tsx|jsx|cpp|cc|cxx|c|h|hpp|go|rs|rb|kt|cs|php|sql|sh|md|txt|json|xml|yml|yaml|toml|csv))$/i.test(
        txt,
      )
    ) {
      if (!seen.has(txt)) {
        seen.add(txt);
        out.push(txt);
      }
    }
  }
  return out.slice(0, 200);
}

export function extractActiveEditorTabName(doc: Document | null): string {
  if (!doc || typeof doc.querySelector !== 'function') return '';
  const editorPane = findPaneContainerByAria(doc, 'Editor') || doc;
  const candidates = Array.from(
    editorPane.querySelectorAll(
      '[role="tab"][aria-selected="true"], [data-active="true"], button, [class*="tab"]',
    ),
  );
  for (const el of candidates) {
    const htmlEl = el as HTMLElement;
    const txt = (htmlEl.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    if (!txt || txt.length > 100) continue;
    if (
      /^(\.cpad|pom\.xml|requirements\.txt|README\.md|Notes\.md|[A-Za-z0-9_./-]+\.(py|java|js|ts|tsx|jsx|cpp|cc|c|h|go|rs|rb|txt|json|md|yml|yaml|sql|sh))$/i.test(
        txt,
      )
    ) {
      return txt;
    }
  }
  return '';
}

export function extractAiAssistMessages(doc: Document | null): ExtractedAiAssistMessage[] {
  const pane = findPaneContainerByAria(doc, 'AI Assist');
  if (!pane) return [];

  // If CoderPad AI Assist is showing a CLI terminal (Claude Code / Codex), extract terminal text
  const aiXterm = pane.querySelector('.xterm') as HTMLElement | null;
  if (aiXterm) {
    const txt = cleanXtermText(aiXterm.innerText || aiXterm.textContent || '');
    if (txt && txt.length > 10) {
      const mode = /codex/i.test(pane.textContent || '') ? 'Codex' : 'Claude Code';
      return [
        {
          id: `ai_cli_${fnv1aHash(txt)}`,
          role: 'assistant',
          text: txt.slice(-6000),
          mode,
        },
      ];
    }
  }

  const IGNORE_EXACT = new Set([
    'AI Assist',
    'Get started with AI Assist',
    'Pick an assistant. It runs against the files in this pad.',
    'Start Agent',
    'Agent',
    'Claude Code',
    'Codex',
    'Ask',
    'Edit',
    'Plan',
    'Send',
    'Clear',
  ]);

  const msgNodes = Array.from(
    pane.querySelectorAll(
      '[data-testid*="message"], [data-message-role], [data-role], [class*="message"], [class*="Message"], article',
    ),
  );
  const out: ExtractedAiAssistMessage[] = [];
  const seen = new Set<string>();

  for (const node of msgNodes) {
    if (node.querySelector('[data-testid*="message"], [data-message-role], [data-role]')) continue;
    const htmlNode = node as HTMLElement;
    const text = (htmlNode.innerText || node.textContent || '').trim();
    if (!text || text.length < 2 || IGNORE_EXACT.has(text)) continue;
    if (/^Pick an assistant\./i.test(text) || /running in this pad's workspace/i.test(text)) {
      continue;
    }

    const roleHint = [
      node.getAttribute('data-message-role'),
      node.getAttribute('data-role'),
      node.getAttribute('data-testid'),
      typeof node.className === 'string' ? node.className : '',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    const role: 'user' | 'assistant' = /\b(user|human|candidate|prompt)\b/.test(roleHint)
      ? 'user'
      : 'assistant';
    const id = `ai_${role}_${fnv1aHash(text)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      role,
      text: text.slice(0, 6000),
      mode: 'Agent',
    });
  }
  return out.slice(-30);
}
