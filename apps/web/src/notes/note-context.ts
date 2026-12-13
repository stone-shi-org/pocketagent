import {
  clampSelectionText,
  MAX_NOTE_CONTEXT_SELECTION_CHARS,
  type NotebookPagePromptContext,
  type NotePromptContext,
  type NoteSelectionAnchor,
  type NoteSelectionContext,
} from '@pocketagent/protocol';

/**
 * Live IDE-style context tracked by `NotesVaultPage` and surfaced as visible,
 * removable chips above the chat composer.
 */
export interface ActiveNoteContext {
  /** Vault-relative path of the currently open note, or `null` if no note is open. */
  notePath: string | null;
  /** Whether the current-note chip is attached (can be dismissed and restored). */
  includeNotePath: boolean;
  /** Captured text selection from Edit mode or Read mode, or `null`. */
  selection: NoteSelectionContext | null;
  /** Whether the selection chip is attached (can be dismissed before sending). */
  includeSelection: boolean;
  /** PA-284: Anchored Read-mode selection metadata for Ask AI → Annotate. */
  selectionAnchor?: NoteSelectionAnchor | null;
  /** PA-297: Active ink notebook page metadata (page number, detected date, view). */
  notebookPage?: NotebookPagePromptContext | null;
}

/**
 * Resolves the effective `NotePromptContext` to append when sending a prompt,
 * or `null` if no context chips are currently active.
 */
export function buildEffectiveNotePromptContext(
  active: ActiveNoteContext | null | undefined,
): NotePromptContext | null {
  if (!active) return null;
  const notePath = active.includeNotePath && active.notePath ? active.notePath : null;
  const selection =
    active.includeSelection && active.selection && active.selection.text.length > 0
      ? active.selection
      : null;
  const notebookPage = active.includeNotePath && active.notebookPage ? active.notebookPage : null;
  if (!notePath && !selection && !notebookPage) return null;
  return { notePath, selection, ...(notebookPage ? { notebookPage } : {}) };
}

/**
 * PA-284: Returns the active Read-mode `NoteSelectionAnchor` iff the selection
 * note-context chip is currently attached and matches the active selection.
 */
export function buildEffectiveSelectionAnchor(
  active: ActiveNoteContext | null | undefined,
): NoteSelectionAnchor | null {
  if (!active || !active.includeSelection || !active.selection || !active.selection.text.length) {
    return null;
  }
  const anchor = active.selectionAnchor ?? null;
  if (!anchor || !anchor.exact.trim()) return null;
  if (active.selection.notePath && anchor.notePath !== active.selection.notePath) {
    return null;
  }
  return anchor;
}

/**
 * Computes 1-based inclusive line numbers and clamped selection text from a
 * `<textarea>` selection range (`selectionStart`, `selectionEnd`).
 * Returns `null` when the selection is empty or whitespace-only.
 */
export function extractTextareaSelection(
  fullText: string,
  selectionStart: number,
  selectionEnd: number,
  notePath?: string | null,
): NoteSelectionContext | null {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd));
  const end = Math.min(fullText.length, Math.max(selectionStart, selectionEnd));
  if (end <= start) return null;

  const rawSelected = fullText.slice(start, end);
  if (!rawSelected.trim()) return null;

  const startLine = countLinesUpTo(fullText, start);
  // If selection ends immediately after a trailing newline, keep endLine on the
  // last actually-selected line rather than counting the empty next line.
  const effectiveEnd = rawSelected.endsWith('\n') && end > start + 1 ? end - 1 : end;
  const endLine = Math.max(startLine, countLinesUpTo(fullText, effectiveEnd));

  const clamped = clampSelectionText(rawSelected, MAX_NOTE_CONTEXT_SELECTION_CHARS);
  return {
    ...(notePath ? { notePath } : {}),
    text: clamped.text,
    startLine,
    endLine,
    ...(clamped.truncatedChars > 0 ? { truncatedChars: clamped.truncatedChars } : {}),
  };
}

function countLinesUpTo(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Best-effort line-range locator for a Read-mode DOM selection inside the raw
 * Markdown source. When the exact text appears once (or first match on exact
 * substring / line-trimmed substring), returns its 1-based inclusive range;
 * otherwise returns `startLine: null, endLine: null` while preserving the
 * selected text verbatim.
 */
export function locateSelectionLinesInMarkdown(
  markdown: string,
  selectedText: string,
  notePath?: string | null,
): NoteSelectionContext | null {
  if (!selectedText || !selectedText.trim()) return null;

  const normalized = selectedText.replace(/\r\n/g, '\n');
  const clamped = clampSelectionText(normalized, MAX_NOTE_CONTEXT_SELECTION_CHARS);

  // Exact match first (fast and unambiguous for prose/code lines).
  const directIdx = markdown.indexOf(normalized);
  if (directIdx >= 0) {
    const startLine = countLinesUpTo(markdown, directIdx);
    const effectiveEnd =
      normalized.endsWith('\n') && normalized.length > 1
        ? directIdx + normalized.length - 1
        : directIdx + normalized.length;
    const endLine = Math.max(startLine, countLinesUpTo(markdown, effectiveEnd));
    return {
      ...(notePath ? { notePath } : {}),
      text: clamped.text,
      startLine,
      endLine,
      ...(clamped.truncatedChars > 0 ? { truncatedChars: clamped.truncatedChars } : {}),
    };
  }

  // Fallback: match trimmed non-empty first and last lines when rendered HTML
  // collapsed Markdown syntax (e.g. `## Heading` -> `Heading`, `**bold**` -> `bold`).
  const selLines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (selLines.length > 0) {
    const mdLines = markdown.split('\n');
    const firstNeedle = selLines[0]!;
    const lastNeedle = selLines[selLines.length - 1]!;
    const firstIdx = mdLines.findIndex((line) => stripSimpleMarkdown(line).includes(firstNeedle));
    if (firstIdx >= 0) {
      let lastIdx = firstIdx;
      if (selLines.length > 1) {
        for (let i = firstIdx; i < mdLines.length; i++) {
          if (stripSimpleMarkdown(mdLines[i]!).includes(lastNeedle)) {
            lastIdx = i;
            break;
          }
        }
      }
      return {
        ...(notePath ? { notePath } : {}),
        text: clamped.text,
        startLine: firstIdx + 1,
        endLine: lastIdx + 1,
        ...(clamped.truncatedChars > 0 ? { truncatedChars: clamped.truncatedChars } : {}),
      };
    }
  }

  return {
    ...(notePath ? { notePath } : {}),
    text: clamped.text,
    startLine: null,
    endLine: null,
    ...(clamped.truncatedChars > 0 ? { truncatedChars: clamped.truncatedChars } : {}),
  };
}

function stripSimpleMarkdown(line: string): string {
  return line
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, '')
    .replace(/[*_`~]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1');
}

/** Compact label for a selection chip, e.g. `lines 12–18` or `3 lines` or `42 chars`. */
export function formatSelectionChipLabel(sel: NoteSelectionContext): string {
  if (sel.startLine !== null && sel.endLine !== null) {
    return sel.startLine === sel.endLine
      ? `L${sel.startLine}`
      : `L${sel.startLine}–${sel.endLine}`;
  }
  const lineCount = sel.text.split('\n').length;
  if (lineCount > 1) return `${lineCount} lines`;
  return `${sel.text.length} chars`;
}
