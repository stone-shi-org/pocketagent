import {
  MAX_TRANSLATE_CONTEXT_CHARS,
  pickDefaultTargetLanguage,
  TRANSLATE_STORAGE_KEY,
  TRANSLATE_TARGET_LANGUAGES,
} from '@pocketagent/protocol';

/**
 * PA-286 (Epic PA-280, Notes Annotations 6/6):
 * Browser-only storage and DOM/CodeMirror context extraction helpers for
 * selection translation (complementing pure protocol helpers in `@pocketagent/protocol`).
 */

export function readSavedTargetLanguage(): string {
  if (typeof window === 'undefined') return 'zh-CN';
  try {
    const saved = window.localStorage.getItem(TRANSLATE_STORAGE_KEY);
    if (saved && TRANSLATE_TARGET_LANGUAGES.some((l) => l.code === saved)) {
      return saved;
    }
  } catch {
    /* ignore storage failures */
  }
  return pickDefaultTargetLanguage(typeof navigator !== 'undefined' ? navigator.language : null);
}

export function writeSavedTargetLanguage(code: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TRANSLATE_STORAGE_KEY, code);
  } catch {
    /* ignore storage failures */
  }
}

export function extractSurroundingContext(
  node: Node | null | undefined,
  container: HTMLElement | null | undefined,
): string | null {
  if (!node || !container) return null;
  let el: HTMLElement | null =
    node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  while (el && el !== container) {
    if (el.getAttribute?.('data-annotation-ui') === 'true') {
      el = el.parentElement;
      continue;
    }
    const tag = el.tagName?.toUpperCase();
    if (
      tag === 'P' ||
      tag === 'LI' ||
      tag === 'BLOCKQUOTE' ||
      tag === 'TD' ||
      tag === 'TH' ||
      tag === 'DD' ||
      tag === 'DT' ||
      tag === 'H1' ||
      tag === 'H2' ||
      tag === 'H3' ||
      tag === 'H4' ||
      tag === 'PRE'
    ) {
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) return txt.slice(0, MAX_TRANSLATE_CONTEXT_CHARS);
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * Extracts the surrounding paragraph block from raw Markdown source around
 * CodeMirror selection `[from, to]`, bounded by blank lines, for translation
 * disambiguation in Live and Source modes.
 */
export function extractMarkdownSurroundingContext(
  docText: string,
  from: number,
  to: number,
): string | null {
  if (!docText) return null;
  const clampedFrom = Math.max(0, Math.min(docText.length, from));
  const clampedTo = Math.max(clampedFrom, Math.min(docText.length, to));

  let blockStart = docText.lastIndexOf('\n\n', clampedFrom);
  blockStart = blockStart === -1 ? 0 : blockStart + 2;

  let blockEnd = docText.indexOf('\n\n', clampedTo);
  if (blockEnd === -1) blockEnd = docText.length;

  const snippet = docText.slice(blockStart, blockEnd).replace(/\s+/g, ' ').trim();
  if (!snippet) return null;
  return snippet.slice(0, MAX_TRANSLATE_CONTEXT_CHARS);
}
