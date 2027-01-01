/**
 * PA-254: Pure English dictionary word completion for the prompt box.
 *
 * Finishes only the word being typed (never predicts the next one). The word
 * list is a frequency-ordered asset loaded lazily (`dictionary-loader.ts`);
 * words the user has typed before (from the scope's prompt history) are
 * ranked ahead of the generic list so their own vocabulary wins.
 *
 * Runs entirely in the browser: zero network requests per keystroke.
 */

/** Shortest typed word that triggers dictionary completion. */
export const MIN_DICTIONARY_PREFIX_CHARS = 3;

/** Words must be at least this long to be offered (always longer than the prefix). */
export const MIN_DICTIONARY_WORD_CHARS = 4;

/**
 * A typed word that is itself a very common word is already complete
 * (`the` -> `then`, `test` -> `testing` would just be noise).
 */
export const COMPLETE_WORD_RANK = 2500;

/** The best candidate must outrank the runner-up by this score ratio... */
export const DICTIONARY_MIN_SCORE_RATIO = 1.5;
/** ...or this one once the typed prefix is long enough to be fairly specific. */
export const DICTIONARY_MIN_SCORE_RATIO_LONG = 1.2;
const LONG_PREFIX_CHARS = 5;

/** A personal word must have been typed at least this many times. */
export const MIN_PERSONAL_WORD_COUNT = 2;

/** Personal-word scores sit below (better than) nearly all dictionary ranks. */
const PERSONAL_SCORE_BASE = 100;

export interface DictionaryEntry {
  word: string;
  /** Lower is better. Dictionary words use their 0-based rank + 1. */
  score: number;
  personal: boolean;
}

export interface WordDictionary {
  readonly size: number;
  /** Indexed by the first 2 letters; each bucket is sorted best-first. */
  readonly byPrefix2: ReadonlyMap<string, readonly DictionaryEntry[]>;
  /** Score by word for the "typed word is already complete" check. */
  readonly scoreByWord: ReadonlyMap<string, number>;
  /** Optional per-scope personal score overrides (checked before `scoreByWord`). */
  readonly personalScores?: ReadonlyMap<string, number>;
}

interface BaseWordDictionary {
  readonly size: number;
  readonly byPrefix2: ReadonlyMap<string, readonly DictionaryEntry[]>;
  readonly scoreByWord: ReadonlyMap<string, number>;
}

/**
 * Cache the compiled base dictionary per immutable word list so multiple
 * mounted PromptBox tabs and history updates never re-index and re-sort all
 * ~40k generic English words repeatedly.
 */
const baseDictionaryCache = new WeakMap<readonly string[], BaseWordDictionary>();

function getBaseWordDictionary(words: readonly string[]): BaseWordDictionary {
  const cached = baseDictionaryCache.get(words);
  if (cached) return cached;

  const byPrefix2 = new Map<string, DictionaryEntry[]>();
  const scoreByWord = new Map<string, number>();

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word.length < MIN_DICTIONARY_WORD_CHARS || scoreByWord.has(word)) continue;
    const entry: DictionaryEntry = { word, score: i + 1, personal: false };
    scoreByWord.set(word, entry.score);
    const key = word.slice(0, 2);
    let bucket = byPrefix2.get(key);
    if (bucket === undefined) {
      bucket = [];
      byPrefix2.set(key, bucket);
    }
    bucket.push(entry);
  }
  for (const bucket of byPrefix2.values()) {
    bucket.sort((a, b) => a.score - b.score || (a.word < b.word ? -1 : 1));
  }

  const built: BaseWordDictionary = {
    size: scoreByWord.size,
    byPrefix2,
    scoreByWord,
  };
  baseDictionaryCache.set(words, built);
  return built;
}


/** Counts lowercase alphabetic words (>= 4 letters) across prompt texts. */
export function countPersonalWords(texts: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) {
    // Skip identifiers glued to other characters (paths, snake_case, camelCase) by
    // only counting a run of letters whose neighbours are not word characters.
    for (const match of text.matchAll(/(?<![\w./@#-])([A-Za-z]{4,24})(?![\w/@-])/g)) {
      const raw = match[1]!;
      // Mixed case inside a word (camelCase, ALLCAPS) is an identifier, not prose.
      if (/[A-Z]/.test(raw.slice(1))) continue;
      const word = raw.toLowerCase();
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Builds the index from a rank-ordered word list (most common first) plus
 * optional personal word counts.
 */
export function buildWordDictionary(
  words: readonly string[],
  personalCounts?: ReadonlyMap<string, number> | null,
): WordDictionary {
  const base = getBaseWordDictionary(words);
  if (!personalCounts || personalCounts.size === 0) {
    return base;
  }

  const overridesByPrefix = new Map<string, Map<string, DictionaryEntry>>();
  const personalScores = new Map<string, number>();
  let addedWords = 0;

  for (const [word, count] of personalCounts) {
    if (count < MIN_PERSONAL_WORD_COUNT || word.length < MIN_DICTIONARY_WORD_CHARS) continue;
    const score = PERSONAL_SCORE_BASE / count;
    const baseScore = base.scoreByWord.get(word);
    if (baseScore !== undefined && baseScore <= score) continue;
    if (baseScore === undefined) addedWords += 1;
    personalScores.set(word, score);
    const key = word.slice(0, 2);
    let prefixOverrides = overridesByPrefix.get(key);
    if (prefixOverrides === undefined) {
      prefixOverrides = new Map<string, DictionaryEntry>();
      overridesByPrefix.set(key, prefixOverrides);
    }
    prefixOverrides.set(word, { word, score, personal: true });
  }

  if (personalScores.size === 0) {
    return base;
  }

  const byPrefix2 = new Map<string, readonly DictionaryEntry[]>(base.byPrefix2);
  for (const [key, prefixOverrides] of overridesByPrefix) {
    const baseBucket = base.byPrefix2.get(key);
    const merged: DictionaryEntry[] = [];
    if (baseBucket) {
      for (let i = 0; i < baseBucket.length; i += 1) {
        const entry = baseBucket[i]!;
        if (!prefixOverrides.has(entry.word)) merged.push(entry);
      }
    }
    for (const override of prefixOverrides.values()) {
      merged.push(override);
    }
    merged.sort((a, b) => a.score - b.score || (a.word < b.word ? -1 : 1));
    byPrefix2.set(key, merged);
  }

  return {
    size: base.size + addedWords,
    byPrefix2,
    scoreByWord: base.scoreByWord,
    personalScores,
  };
}

/**
 * The word being typed at the end of `text`, or `''` when the caret is not at
 * the end of a plain-letters word that starts a token. Paths, identifiers,
 * mentions and slash commands (`src/refact`, `foo_bar`, `@file`, `/cmd`) are
 * left to the project vocabulary.
 */
export function extractDictionaryToken(text: string): string {
  const match = /(?:^|[\s("'`])([A-Za-z]{3,})$/.exec(text);
  const token = match?.[1] ?? '';
  if (!token) return '';
  // camelCase / ALLCAPS is an identifier; a leading capital alone is fine.
  if (/[A-Z]/.test(token.slice(1))) return '';
  return token;
}

/**
 * Best whole-word completion for `token`, or `null` when nothing is clearly
 * ahead. Returns the full word (lowercase); the caller inserts the remainder
 * after the user's own typed prefix, so their casing is preserved.
 */
export function matchDictionaryWord(
  token: string,
  dictionary: WordDictionary | null | undefined,
): string | null {
  if (!dictionary || token.length < MIN_DICTIONARY_PREFIX_CHARS) return null;
  const lower = token.toLowerCase();

  const ownScore = dictionary.personalScores?.get(lower) ?? dictionary.scoreByWord.get(lower);
  if (ownScore !== undefined && ownScore < COMPLETE_WORD_RANK) return null;

  const bucket = dictionary.byPrefix2.get(lower.slice(0, 2));
  if (!bucket || bucket.length === 0) return null;

  let best: DictionaryEntry | null = null;
  let runnerUp: DictionaryEntry | null = null;
  for (let i = 0; i < bucket.length; i += 1) {
    const entry = bucket[i]!;
    if (entry.word.length <= lower.length || !entry.word.startsWith(lower)) continue;
    if (best === null) {
      best = entry;
      continue;
    }
    // Longer forms of the winner (`refactor` / `refactoring`) never compete with it.
    if (entry.word.startsWith(best.word)) continue;
    runnerUp = entry;
    break;
  }
  if (best === null) return null;
  if (runnerUp === null) return best.word;

  const ratio =
    lower.length >= LONG_PREFIX_CHARS ? DICTIONARY_MIN_SCORE_RATIO_LONG : DICTIONARY_MIN_SCORE_RATIO;
  return runnerUp.score >= best.score * ratio ? best.word : null;
}

