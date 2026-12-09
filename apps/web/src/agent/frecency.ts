/**
 * PA-243: Pure frecency scoring and ranking for prompt history completion.
 *
 * Combines frequency (`useCount`) and exponential recency decay (`lastUsedAt`)
 * so prompts sent regularly outrank one-off recent prompts, while old stale
 * prompts decay gracefully. Ties always go to the most recent entry.
 */

/** Recency half-life: 7 days in milliseconds. */
export const FRECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FrecencyHistoryEntry {
  text: string;
  useCount?: number;
  lastUsedAt?: number;
}

export type HistoryCandidate = string | FrecencyHistoryEntry;

const SCORE_TIE_EPSILON = 1e-12;

/**
 * Computes a frecency score from `useCount` and `lastUsedAt`:
 *
 *   score = log2(useCount + 1) * 0.5 ^ (ageMs / halfLifeMs)
 *
 * Using `log2(useCount + 1)` rather than raw linear `useCount` ensures a daily
 * prompt (e.g. `useCount = 7`, `age = 1d` -> ~2.72) decisively beats a one-off
 * sent yesterday (`useCount = 1`, `age = 1d` -> ~0.91) or even today (`1.0`),
 * while a prompt abandoned a month ago still decays below recent ones.
 */
export function scoreFrecency(
  entry: { useCount?: number; lastUsedAt?: number },
  now = Date.now(),
  halfLifeMs = FRECENCY_HALF_LIFE_MS,
): number {
  const count = Math.max(1, entry.useCount ?? 1);
  const lastUsed = entry.lastUsedAt ?? now;
  const ageMs = Math.max(0, now - lastUsed);
  const decay = halfLifeMs > 0 ? Math.pow(0.5, ageMs / halfLifeMs) : 1;
  return Math.log2(count + 1) * decay;
}

/**
 * Returns a new array sorted by descending frecency score.
 * Ties go to the most recent `lastUsedAt`, then original (newest-first) order.
 */
export function rankHistoryByFrecency<T extends FrecencyHistoryEntry>(
  entries: readonly T[],
  now = Date.now(),
  halfLifeMs = FRECENCY_HALF_LIFE_MS,
): T[] {
  const decorated = entries.map((entry, index) => {
    const effectiveLastUsed = entry.lastUsedAt ?? now - index;
    return {
      entry,
      index,
      lastUsedAt: effectiveLastUsed,
      score: scoreFrecency(
        { useCount: entry.useCount ?? 1, lastUsedAt: effectiveLastUsed },
        now,
        halfLifeMs,
      ),
    };
  });

  decorated.sort((a, b) => {
    const diff = b.score - a.score;
    if (Math.abs(diff) > SCORE_TIE_EPSILON) return diff;
    if (b.lastUsedAt !== a.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
    return a.index - b.index;
  });

  return decorated.map((item) => item.entry);
}

/**
 * Finds the highest-frecency history entry that starts with `typedText`
 * (case-insensitive) and is strictly longer than `typedText`.
 *
 * Accepts either plain `string[]` (newest-first, preserving PA-242 behavior)
 * or `FrecencyHistoryEntry[]` carrying `useCount` and `lastUsedAt`.
 */
export function findBestFrecencyMatch(
  history: readonly HistoryCandidate[],
  typedText: string,
  now = Date.now(),
  halfLifeMs = FRECENCY_HALF_LIFE_MS,
): string | null {
  const lowerTyped = typedText.toLowerCase();
  const typedLen = typedText.length;

  let bestText: string | null = null;
  let bestScore = -1;
  let bestLastUsed = -Infinity;
  let bestIndex = Infinity;

  for (let i = 0; i < history.length; i += 1) {
    const raw = history[i];
    if (raw === undefined) continue;
    const text = typeof raw === 'string' ? raw : raw.text;
    if (text.length <= typedLen || !text.toLowerCase().startsWith(lowerTyped)) {
      continue;
    }

    const useCount = typeof raw === 'string' ? 1 : (raw.useCount ?? 1);
    const lastUsedAt = typeof raw === 'string' ? now - i : (raw.lastUsedAt ?? now - i);
    const score = scoreFrecency({ useCount, lastUsedAt }, now, halfLifeMs);

    const betterScore = score - bestScore > SCORE_TIE_EPSILON;
    const tiedScore = Math.abs(score - bestScore) <= SCORE_TIE_EPSILON;
    const betterRecency =
      tiedScore && (lastUsedAt > bestLastUsed || (lastUsedAt === bestLastUsed && i < bestIndex));

    if (bestText === null || betterScore || betterRecency) {
      bestText = text;
      bestScore = score;
      bestLastUsed = lastUsedAt;
      bestIndex = i;
    }
  }

  return bestText;
}
