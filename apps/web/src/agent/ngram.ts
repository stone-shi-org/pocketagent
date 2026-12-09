/**
 * PA-243: Pure browser-side n-gram next-word predictor trained on the scope's
 * own human prompt history.
 *
 * Builds 2-word and 3-word context tables (3-grams and 4-grams) on history load
 * and cheaply rebuilds on each send. Precomputes only continuations that clear
 * both count and share confidence thresholds so per-keystroke lookups are O(1)
 * and low-confidence guesses are suppressed completely.
 */

/** Minimum weighted occurrences required for a continuation to be offered. */
export const NGRAM_MIN_COUNT = 2;
/** Minimum share of all continuations for that context (strict majority). */
export const NGRAM_MIN_SHARE = 0.6;
/** Maximum words predicted in a single ghost continuation. */
export const NGRAM_MAX_PREDICT_WORDS = 3;
/** Per-entry token cap so a single huge pasted prompt never bloats build time. */
export const NGRAM_MAX_TOKENS_PER_ENTRY = 200;

export interface NgramHistoryInput {
  text: string;
  useCount?: number;
}

export interface NgramBestContinuation {
  /** Surface form with original casing (most frequent / most recent casing). */
  word: string;
  /** Lowercased token for chaining subsequent context keys. */
  lower: string;
  /** Weighted occurrence count for this continuation. */
  count: number;
  /** Total weighted occurrences across all continuations for this context. */
  total: number;
  /** `count / total` share in `(0, 1]`. */
  share: number;
}

export interface NgramTable {
  /** 2-word context (`w1\0w2`) -> best confident continuation. */
  readonly bigrams: ReadonlyMap<string, NgramBestContinuation>;
  /** 3-word context (`w1\0w2\0w3`) -> best confident continuation. */
  readonly trigrams: ReadonlyMap<string, NgramBestContinuation>;
  readonly entryCount: number;
  readonly tokenCount: number;
  readonly minCount: number;
  readonly minShare: number;
}

export interface BuildNgramOptions {
  minCount?: number;
  minShare?: number;
  maxTokensPerEntry?: number;
}

export interface PredictNextWordsOptions {
  maxWords?: number;
  /**
   * Optional partial prefix of the first predicted word (case-insensitive).
   * Used when the user keeps typing into an active n-gram prediction so the
   * ghost text continues smoothly without flickering away.
   */
  prefixFilter?: string;
}

interface WordCountBucket {
  count: number;
  /** Preferred display casing (first seen from newest-first history or highest weighted form). */
  word: string;
  wordWeight: number;
}

/**
 * Splits a prompt into per-line word arrays so n-gram context never bridges
 * across unrelated lines.
 */
export function tokenizePromptLines(
  text: string,
  maxTokens = NGRAM_MAX_TOKENS_PER_ENTRY,
): string[][] {
  if (!text) return [];
  const lines: string[][] = [];
  let remaining = maxTokens;
  let lineStart = 0;
  const len = text.length;

  for (let i = 0; i <= len && remaining > 0; i += 1) {
    const isEnd = i === len || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13;
    if (!isEnd) continue;

    if (i > lineStart) {
      const tokens: string[] = [];
      let tokStart = -1;
      for (let j = lineStart; j <= i && remaining > 0; j += 1) {
        const ch = j < i ? text.charCodeAt(j) : 32;
        const isSpace = ch === 32 || ch === 9 || ch === 160 || ch === 12 || ch === 11;
        if (isSpace) {
          if (tokStart !== -1) {
            tokens.push(text.slice(tokStart, j));
            remaining -= 1;
            tokStart = -1;
          }
        } else if (tokStart === -1) {
          tokStart = j;
        }
      }
      if (tokens.length > 0) {
        lines.push(tokens);
      }
    }

    lineStart = i + 1;
  }

  return lines;
}

function recordTransition(
  map: Map<string, Map<string, WordCountBucket>>,
  contextKey: string,
  nextRaw: string,
  nextLower: string,
  weight: number,
): void {
  let inner = map.get(contextKey);
  if (inner === undefined) {
    inner = new Map<string, WordCountBucket>();
    map.set(contextKey, inner);
  }
  const existing = inner.get(nextLower);
  if (existing === undefined) {
    inner.set(nextLower, { count: weight, word: nextRaw, wordWeight: weight });
  } else {
    existing.count += weight;
    // Prefer whichever casing appeared with higher weight (ties keep the newer entry's casing).
    if (weight > existing.wordWeight) {
      existing.word = nextRaw;
      existing.wordWeight = weight;
    }
  }
}

function finalizeTransitions(
  raw: Map<string, Map<string, WordCountBucket>>,
  minCount: number,
  minShare: number,
): Map<string, NgramBestContinuation> {
  const result = new Map<string, NgramBestContinuation>();
  for (const [key, inner] of raw) {
    let total = 0;
    let bestLower = '';
    let bestBucket: WordCountBucket | null = null;
    for (const [lower, bucket] of inner) {
      total += bucket.count;
      if (bestBucket === null || bucket.count > bestBucket.count) {
        bestBucket = bucket;
        bestLower = lower;
      }
    }
    if (bestBucket === null || total === 0) continue;
    if (bestBucket.count < minCount) continue;
    const share = bestBucket.count / total;
    if (share < minShare) continue;
    result.set(key, {
      word: bestBucket.word,
      lower: bestLower,
      count: bestBucket.count,
      total,
      share,
    });
  }
  return result;
}

/**
 * Builds a 2-word and 3-word context n-gram table from the scope's prompt
 * history (typically <= 500 entries). Runs in ~1-2 ms for 500 entries.
 *
 * Each entry is weighted by its `useCount` (default 1) because SQLite dedupes
 * identical prompts into one row with `use_count`.
 */
export function buildNgramTable(
  entries: readonly (string | NgramHistoryInput)[],
  options: BuildNgramOptions = {},
): NgramTable {
  const minCount = options.minCount ?? NGRAM_MIN_COUNT;
  const minShare = options.minShare ?? NGRAM_MIN_SHARE;
  const maxTokensPerEntry = options.maxTokensPerEntry ?? NGRAM_MAX_TOKENS_PER_ENTRY;

  const rawBigrams = new Map<string, Map<string, WordCountBucket>>();
  const rawTrigrams = new Map<string, Map<string, WordCountBucket>>();
  let tokenCount = 0;

  for (let e = 0; e < entries.length; e += 1) {
    const entry = entries[e];
    if (entry === undefined) continue;
    const text = typeof entry === 'string' ? entry : entry.text;
    const weight = Math.max(1, typeof entry === 'string' ? 1 : (entry.useCount ?? 1));
    const lines = tokenizePromptLines(text, maxTokensPerEntry);

    for (let l = 0; l < lines.length; l += 1) {
      const tokens = lines[l]!;
      const len = tokens.length;
      tokenCount += len;
      if (len < 3) continue;

      const lowers = new Array<string>(len);
      for (let i = 0; i < len; i += 1) {
        lowers[i] = tokens[i]!.toLowerCase();
      }

      for (let i = 2; i < len; i += 1) {
        const nextRaw = tokens[i]!;
        const nextLower = lowers[i]!;
        const biKey = `${lowers[i - 2]}\0${lowers[i - 1]}`;
        recordTransition(rawBigrams, biKey, nextRaw, nextLower, weight);
        if (i >= 3) {
          const triKey = `${lowers[i - 3]}\0${lowers[i - 2]}\0${lowers[i - 1]}`;
          recordTransition(rawTrigrams, triKey, nextRaw, nextLower, weight);
        }
      }
    }
  }

  return {
    bigrams: finalizeTransitions(rawBigrams, minCount, minShare),
    trigrams: finalizeTransitions(rawTrigrams, minCount, minShare),
    entryCount: entries.length,
    tokenCount,
    minCount,
    minShare,
  };
}

function lookupBestContinuation(
  table: NgramTable,
  contextLowers: readonly string[],
): NgramBestContinuation | null {
  const len = contextLowers.length;
  if (len >= 3) {
    const triKey = `${contextLowers[len - 3]}\0${contextLowers[len - 2]}\0${contextLowers[len - 1]}`;
    const triHit = table.trigrams.get(triKey);
    if (triHit !== undefined) return triHit;
  }
  if (len >= 2) {
    const biKey = `${contextLowers[len - 2]}\0${contextLowers[len - 1]}`;
    const biHit = table.bigrams.get(biKey);
    if (biHit !== undefined) return biHit;
  }
  return null;
}

/**
 * Predicts 1 to `maxWords` (default 3) next words given the preceding words on
 * the current line. Tries 3-word context first and backs off to 2-word context.
 * Returns `null` when no continuation clears the table's confidence threshold.
 */
export function predictNextWords(
  table: NgramTable,
  contextWords: readonly string[],
  options: PredictNextWordsOptions = {},
): string[] | null {
  if (contextWords.length < 2) return null;
  if (table.bigrams.size === 0 && table.trigrams.size === 0) return null;

  const maxWords = Math.max(1, Math.min(options.maxWords ?? NGRAM_MAX_PREDICT_WORDS, 3));
  const prefixLower = options.prefixFilter ? options.prefixFilter.toLowerCase() : null;

  // Keep only the trailing 3 context tokens to bound array work.
  const ctx: string[] = [];
  const start = Math.max(0, contextWords.length - 3);
  for (let i = start; i < contextWords.length; i += 1) {
    ctx.push(contextWords[i]!.toLowerCase());
  }

  const predicted: string[] = [];
  for (let step = 0; step < maxWords; step += 1) {
    const hit = lookupBestContinuation(table, ctx);
    if (hit === null) break;

    if (step === 0 && prefixLower !== null) {
      if (!hit.lower.startsWith(prefixLower) || hit.word.length <= prefixLower.length) {
        return null;
      }
    }

    // Avoid repeating the same word twice in a row inside a chained prediction.
    if (step > 0 && hit.lower === ctx[ctx.length - 1]) {
      break;
    }

    predicted.push(hit.word);
    ctx.push(hit.lower);
  }

  return predicted.length > 0 ? predicted : null;
}

/**
 * Extracts the words on the final line of `text` for n-gram context lookup.
 */
export function trailingLineWords(text: string): string[] {
  const lastNewline = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
  const line = lastNewline === -1 ? text : text.slice(lastNewline + 1);
  const trimmed = line.trim();
  if (!trimmed) return [];
  return trimmed.split(/\s+/);
}
