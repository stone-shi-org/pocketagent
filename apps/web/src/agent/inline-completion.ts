/**
 * PA-242 + PA-243: Pure inline ghost-text autocomplete helpers for `PromptBox`.
 *
 * Runs entirely in the browser with zero network calls while typing.
 *
 * Priority & matching rules (one ghost at a time):
 * 1. PA-239 follow-up suggestion (when idle and not explicitly dismissed):
 *    shown when the box is empty OR while the typed text is still a
 *    case-insensitive prefix of the suggestion (longer than the typed text).
 * 2. Whole prompt-history entry ranked by frecency (`useCount` + `lastUsedAt`,
 *    ties broken by most recent) matching the typed text case-insensitively
 *    once at least `MIN_HISTORY_COMPLETION_CHARS` (3) characters are typed.
 * 3. Model-free local prediction when no whole history entry matches:
 *    - Mid-word: current-token completion from session/project vocabulary
 *      (project files, session transcript files & symbols, branches, Jira keys,
 *      slash commands), or mid-word continuation of a confident n-gram phrase.
 *      Last, PA-254 finishes a plain English word from the frequency dictionary.
 *    - After words / trailing space: 1-3 word next-word prediction from the
 *      scope's history n-gram table (2-3 words of context, gated by count and
 *      share confidence thresholds).
 *
 * Multi-line completions display only the rest of the current line plus `…`
 * in the ghost layer; accepting the full completion inserts the entire entry.
 */

import type { AutocompleteContextLevel, PromptCompletionWireMode } from '@pocketagent/protocol';
import { findBestFrecencyMatch, type HistoryCandidate } from './frecency.js';
import { predictNextWords, trailingLineWords, type NgramTable } from './ngram.js';
import {
  resolveStillContinuingModelSuffix,
  type PendingModelCompletion,
} from './prompt-autocomplete.js';
import { extractDictionaryToken, matchDictionaryWord, type WordDictionary } from './dictionary.js';
import {
  extractTrailingToken,
  matchVocabularyToken,
  type CompletionVocabulary,
} from './vocabulary.js';

export const MIN_HISTORY_COMPLETION_CHARS = 3;

export type InlineCompletionSource =
  | 'suggestion'
  | 'history'
  | 'ngram'
  | 'vocabulary'
  | 'dictionary'
  | 'model';

export interface InlineCompletion {
  /** Full resulting text if the whole completion is accepted. */
  fullText: string;
  /** Exact suffix to insert after `text` when accepting the whole completion. */
  remainder: string;
  /** Suffix rendered in the ghost mirror (truncated at newline + `…` for multi-line). */
  displayRemainder: string;
  /** Origin of the completion. */
  source: InlineCompletionSource;
  /** True when `remainder` spans additional lines beyond the current line. */
  multiline: boolean;
  /** PA-246 / PA-247: Optional correlation metadata propagated from `source === 'model'`. */
  requestId?: string | null;
  modelId?: string | null;
  wireMode?: PromptCompletionWireMode | null;
  latencyMs?: number | null;
  contextLevel?: AutocompleteContextLevel;
}

export interface InlineCompletionCaret {
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

export interface InlineCompletionOptions {
  /** True when the agent is currently generating a turn (suppresses PA-239 follow-up suggestion, not history/local). */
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
  /** PA-243: Prebuilt n-gram next-word table for the current scope's history. */
  ngramTable?: NgramTable | null;
  /** PA-243: Prebuilt session/project vocabulary for mid-word token completion. */
  vocabulary?: CompletionVocabulary | null;
  /** PA-254: Lazily loaded English word dictionary (finishes the current word only). */
  wordDictionary?: WordDictionary | null;
  /** PA-244: Async model continuation from `POST /api/complete`. Only fills an
      empty ghost (never replaces Priorities 1-3). */
  modelCompletion?: PendingModelCompletion | null;
  /** Optional clock override (epoch ms) for deterministic frecency scoring. */
  now?: number;
}

function buildCompletionFromRemainder(
  text: string,
  remainder: string,
  source: InlineCompletionSource,
): InlineCompletion {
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

function buildCompletion(
  text: string,
  candidate: string,
  source: InlineCompletionSource,
): InlineCompletion {
  return buildCompletionFromRemainder(text, candidate.slice(text.length), source);
}

/**
 * Resolves the active inline ghost completion for the current prompt box state,
 * or `null` when no ghost should be displayed.
 *
 * `history` is expected **newest-first** (matching `GET /api/prompt-history`),
 * carrying `useCount` and `lastUsedAt` for frecency ranking (or plain strings
 * for legacy/test callers).
 */
export function resolveInlineCompletion(
  text: string,
  caret: InlineCompletionCaret | number | null | undefined,
  history: readonly HistoryCandidate[],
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

  // Priority 2: Whole history entry ranked by frecency (case-insensitive, min 3 chars).
  if (text.length >= MIN_HISTORY_COMPLETION_CHARS && text.trim().length > 0) {
    const bestHistory = findBestFrecencyMatch(history, text, options.now);
    if (bestHistory !== null) {
      return buildCompletion(text, bestHistory, 'history');
    }
  }

  // Priority 3: Next-word n-gram prediction / mid-word vocabulary completion.
  if (text.trim().length === 0) {
    return null;
  }

  const ngramTable = options.ngramTable ?? null;
  const vocabulary = options.vocabulary ?? null;
  const lastCode = text.charCodeAt(text.length - 1);
  const endsWithHorizontalSpace = lastCode === 32 || lastCode === 9;
  const endsWithNewline = lastCode === 10 || lastCode === 13;

  if (endsWithNewline) {
    return null;
  }

  if (endsWithHorizontalSpace) {
    if (ngramTable) {
      const words = trailingLineWords(text);
      const predicted = predictNextWords(ngramTable, words);
      if (predicted !== null) {
        return buildCompletionFromRemainder(text, predicted.join(' '), 'ngram');
      }
    }
  } else {
    // Cursor is mid-word (at the end of a non-whitespace token).
    const currentToken = extractTrailingToken(text);
    if (currentToken && vocabulary) {
      const vocabHit = matchVocabularyToken(currentToken, vocabulary);
      if (vocabHit !== null) {
        return buildCompletionFromRemainder(
          text,
          vocabHit.value.slice(currentToken.length),
          'vocabulary',
        );
      }
    }

    if (ngramTable) {
      const words = trailingLineWords(text);
      // Keep an active n-gram continuation alive while the user types into its first word.
      if (words.length >= 3) {
        const partial = words[words.length - 1]!;
        const preceding = words.slice(0, -1);
        const midWordPredicted = predictNextWords(ngramTable, preceding, { prefixFilter: partial });
        if (midWordPredicted !== null) {
          const phrase = midWordPredicted.join(' ');
          if (phrase.length > partial.length) {
            return buildCompletionFromRemainder(text, phrase.slice(partial.length), 'ngram');
          }
        }
      }

      // Complete word at end of 2+ word context -> offer next 1-3 words with a leading space.
      if (words.length >= 2) {
        const nextWords = predictNextWords(ngramTable, words);
        if (nextWords !== null) {
          return buildCompletionFromRemainder(text, ` ${nextWords.join(' ')}`, 'ngram');
        }
      }
    }

    // PA-254: finish a plain English word. Lowest of the local sources, so a
    // file name, branch, history match or confident phrase always wins.
    if (options.wordDictionary) {
      const wordToken = extractDictionaryToken(text);
      if (wordToken) {
        const word = matchDictionaryWord(wordToken, options.wordDictionary);
        if (word !== null) {
          return buildCompletionFromRemainder(text, word.slice(wordToken.length), 'dictionary');
        }
      }
    }
  }

  // Priority 4 (PA-244): Async model continuation — strictly fills an empty ghost
  // when phases 1-2 have nothing to show, and only if it still continues `text`.
  const modelSuffix = resolveStillContinuingModelSuffix(text, options.modelCompletion);
  if (modelSuffix !== null) {
    const base = buildCompletionFromRemainder(text, modelSuffix, 'model');
    const meta = options.modelCompletion;
    return {
      ...base,
      ...(meta?.requestId !== undefined ? { requestId: meta.requestId } : {}),
      ...(meta?.modelId !== undefined ? { modelId: meta.modelId } : {}),
      ...(meta?.wireMode !== undefined ? { wireMode: meta.wireMode } : {}),
      ...(meta?.latencyMs !== undefined ? { latencyMs: meta.latencyMs } : {}),
      ...(meta?.contextLevel !== undefined ? { contextLevel: meta.contextLevel } : {}),
    };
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

export {
  FRECENCY_HALF_LIFE_MS,
  findBestFrecencyMatch,
  rankHistoryByFrecency,
  scoreFrecency,
  type FrecencyHistoryEntry,
  type HistoryCandidate,
} from './frecency.js';
export {
  NGRAM_MAX_PREDICT_WORDS,
  NGRAM_MIN_COUNT,
  NGRAM_MIN_SHARE,
  buildNgramTable,
  predictNextWords,
  tokenizePromptLines,
  trailingLineWords,
  type BuildNgramOptions,
  type NgramBestContinuation,
  type NgramHistoryInput,
  type NgramTable,
  type PredictNextWordsOptions,
} from './ngram.js';
export {
  buildWordDictionary,
  countPersonalWords,
  extractDictionaryToken,
  matchDictionaryWord,
  MIN_DICTIONARY_PREFIX_CHARS,
  type WordDictionary,
} from './dictionary.js';
export {
  MIN_VOCAB_PREFIX_CHARS,
  buildCompletionVocabulary,
  extractBranchNames,
  extractJiraKeys,
  extractJiraKeysFromBranch,
  extractSymbolsFromText,
  extractTrailingToken,
  extractTranscriptVocabulary,
  matchVocabularyToken,
  type CompletionVocabulary,
  type ExtractedTranscriptVocabulary,
  type VocabularyEntry,
  type VocabularyKind,
  type VocabularySources,
} from './vocabulary.js';
