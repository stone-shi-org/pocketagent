/**
 * PA-242: Pure inline ghost-text autocomplete helpers for `PromptBox`.
 *
 * Runs entirely in the browser with zero network calls while typing.
 *
 * Priority & matching rules:
 * 1. PA-239 follow-up suggestion (when idle and not explicitly dismissed):
 *    shown when the box is empty OR while the typed text is still a
 *    case-insensitive prefix of the suggestion (longer than the typed text).
 * 2. Newest prompt-history entry that starts with the typed text
 *    (case-insensitive) and is strictly longer than it, once at least
 *    `MIN_HISTORY_COMPLETION_CHARS` (3) characters have been typed.
 *
 * Multi-line completions display only the rest of the current line plus `…`
 * in the ghost layer; accepting the full completion inserts the entire entry.
 */

export const MIN_HISTORY_COMPLETION_CHARS = 3;

export interface InlineCompletion {
  /** Full resulting text if the whole completion is accepted. */
  fullText: string;
  /** Exact suffix to insert after `text` when accepting the whole completion. */
  remainder: string;
  /** Suffix rendered in the ghost mirror (truncated at newline + `…` for multi-line). */
  displayRemainder: string;
  /** Origin of the completion: PA-239 follow-up suggestion or prompt history. */
  source: 'suggestion' | 'history';
  /** True when `remainder` spans additional lines beyond the current line. */
  multiline: boolean;
}

export interface InlineCompletionCaret {
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

export interface InlineCompletionOptions {
  /** True when the agent is currently generating a turn (suppresses PA-239 follow-up suggestion, not history). */
  busy?: boolean;
  disabled?: boolean;
  isComposing?: boolean;
  pickerOpen?: boolean;
  mentionOpen?: boolean;
  historyPickerOpen?: boolean;
  isVoiceRecording?: boolean;
  isTranscribing?: boolean;
  /** True when user pressed Esc for the current `text` (cleared as soon as `text` changes). */
  dismissed?: boolean;
  /** True when PA-239 follow-up suggestion was explicitly dismissed/consumed for this turn. */
  suggestionDismissed?: boolean;
}

function buildCompletion(
  text: string,
  candidate: string,
  source: 'suggestion' | 'history',
): InlineCompletion {
  const remainder = candidate.slice(text.length);
  const newlineIndex = remainder.search(/\r?\n/);
  const multiline = newlineIndex !== -1;
  const displayRemainder = multiline ? `${remainder.slice(0, newlineIndex)}…` : remainder;
  return {
    fullText: text + remainder,
    remainder,
    displayRemainder,
    source,
    multiline,
  };
}

/**
 * Resolves the active inline ghost completion for the current prompt box state,
 * or `null` when no ghost should be displayed.
 *
 * `history` is expected **newest-first** (matching `GET /api/prompt-history`).
 */
export function resolveInlineCompletion(
  text: string,
  caret: InlineCompletionCaret | number | null | undefined,
  history: readonly string[],
  agentSuggestion: string | null | undefined,
  options: InlineCompletionOptions = {},
): InlineCompletion | null {
  if (
    options.disabled ||
    options.isComposing ||
    options.pickerOpen ||
    options.mentionOpen ||
    options.historyPickerOpen ||
    options.isVoiceRecording ||
    options.isTranscribing ||
    options.dismissed
  ) {
    return null;
  }

  // Caret must be collapsed at the very end of `text` (no mid-text cursor or selection).
  if (typeof caret === 'number') {
    if (caret !== text.length) return null;
  } else if (caret != null) {
    const start = caret.selectionStart;
    const end = caret.selectionEnd;
    if (start != null && end != null) {
      if (start !== text.length || end !== text.length) return null;
    } else if (start != null && start !== text.length) {
      return null;
    }
  }

  const lowerTyped = text.toLowerCase();

  // Priority 1: PA-239 follow-up suggestion (idle, not dismissed, stays alive while typed text is a prefix).
  const trimmedSuggestion = agentSuggestion?.trim() ?? '';
  if (!options.busy && !options.suggestionDismissed && trimmedSuggestion.length > 0) {
    if (text.length === 0) {
      return buildCompletion(text, trimmedSuggestion, 'suggestion');
    }
    if (
      trimmedSuggestion.length > text.length &&
      trimmedSuggestion.toLowerCase().startsWith(lowerTyped)
    ) {
      return buildCompletion(text, trimmedSuggestion, 'suggestion');
    }
  }

  // Priority 2: Newest history entry starting with typed text (case-insensitive, min 3 chars).
  if (text.length < MIN_HISTORY_COMPLETION_CHARS || text.trim().length === 0) {
    return null;
  }

  for (const entry of history) {
    if (entry.length > text.length && entry.toLowerCase().startsWith(lowerTyped)) {
      return buildCompletion(text, entry, 'history');
    }
  }

  return null;
}

/**
 * Extracts the next word chunk from `remainder` (fish-shell Ctrl/Alt+Right style):
 * consumes any leading whitespace/punctuation plus the following alphanumeric word.
 * Falls back to the full remainder when only punctuation/whitespace remains so
 * repeated presses always finish the completion.
 */
export function extractNextWord(remainder: string): string {
  if (!remainder) return '';
  const match = /^[^\p{L}\p{N}]*[\p{L}\p{N}]+/u.exec(remainder);
  return match ? match[0] : remainder;
}

export type InlineCompletionKeyAction = 'accept_all' | 'accept_word' | 'dismiss' | null;

/**
 * Decides what keyboard action (if any) should apply to an active inline
 * completion on desktop.
 *
 * - `Tab` (unmodified): accept the whole completion (only intercepted while a
 *   completion is visible; otherwise focus moves normally).
 * - `Ctrl+ArrowRight` or `Alt+ArrowRight` (without Shift/Meta): accept the next word.
 * - Unmodified `ArrowRight` when empty with a PA-239 suggestion: preserves PA-239 accept.
 * - `Escape`: dismiss until text changes.
 */
export function resolveInlineCompletionKeyAction(
  event: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
  },
  ctx: {
    text: string;
    completion: InlineCompletion | null;
    pickerOpen: boolean;
    mentionOpen: boolean;
    historyPickerOpen?: boolean;
    inHistoryRecall?: boolean;
  },
): InlineCompletionKeyAction {
  if (!ctx.completion || ctx.pickerOpen || ctx.mentionOpen || ctx.historyPickerOpen) {
    return null;
  }

  if (event.key === 'Tab') {
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return null;
    return 'accept_all';
  }

  if (event.key === 'ArrowRight') {
    if (event.shiftKey || event.metaKey) return null;
    if (event.ctrlKey || event.altKey) {
      return 'accept_word';
    }
    // Preserve PA-239 empty-box ArrowRight accept for agent follow-up suggestions.
    if (ctx.text === '' && ctx.completion.source === 'suggestion') {
      return 'accept_all';
    }
    return null;
  }

  if (event.key === 'Escape' && !ctx.inHistoryRecall) {
    return 'dismiss';
  }

  return null;
}
