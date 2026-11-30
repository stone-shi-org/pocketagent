import type { VaultIndexNoteItem } from '@pocketagent/protocol';

/**
 * PA-193 (Notes 6): Obsidian-style fuzzy matcher & ranker for the per-vault
 * Quick Switcher (`Ctrl/Cmd+O`).
 *
 * Matches case-insensitive subsequences (and multi-token space-separated
 * queries) across each note's title, frontmatter aliases, and vault-relative
 * path, returning highlight indices and prioritizing exact/prefix/word-boundary
 * and consecutive character matches.
 */

export interface FuzzyScoreResult {
  score: number;
  indices: number[];
}

export interface QuickSwitcherMatch {
  note: VaultIndexNoteItem;
  score: number;
  matchedField: 'title' | 'alias' | 'path' | 'recent';
  matchedAlias: string | null;
  titleIndices: number[];
  aliasIndices: number[];
  pathIndices: number[];
}

function isBoundaryChar(ch: string): boolean {
  return ch === '/' || ch === '\\' || ch === '-' || ch === '_' || ch === ' ' || ch === '.';
}

/**
 * Computes a fuzzy subsequence match of `needle` inside `haystack`.
 * Returns `null` when `needle` is not a subsequence of `haystack`.
 */
export function fuzzyMatchString(needleRaw: string, haystack: string): FuzzyScoreResult | null {
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return { score: 0, indices: [] };
  if (!haystack) return null;

  const hayLower = haystack.toLowerCase();
  const nLen = needle.length;
  const hLen = hayLower.length;
  if (nLen > hLen) return null;

  // Fast exact / prefix / contiguous substring check gives the strongest score & clean highlights.
  const exactSubIdx = hayLower.indexOf(needle);
  if (exactSubIdx !== -1) {
    const indices = Array.from({ length: nLen }, (_, k) => exactSubIdx + k);
    let score = nLen * 16;
    if (exactSubIdx === 0 && nLen === hLen) {
      score += 120; // Exact match
    } else if (exactSubIdx === 0) {
      score += 75; // Prefix match
    } else if (isBoundaryChar(haystack[exactSubIdx - 1]!)) {
      score += 55; // Word-boundary contiguous match
    } else {
      score += 25; // Mid-word contiguous match
    }
    score -= Math.min(30, (hLen - nLen) * 0.5);
    return { score, indices };
  }

  // Greedy best-boundary subsequence DP so e.g. `ar` in `architecture-review` prefers `a` + `r` at boundaries.
  const indices: number[] = [];
  let qi = 0;
  let score = 0;
  let prevIdx = -1;
  let consecutive = 0;

  for (let hi = 0; hi < hLen && qi < nLen; hi++) {
    if (hayLower[hi] !== needle[qi]) continue;

    // Look ahead for a better word-boundary occurrence if the remaining needle still fits.
    let chosen = hi;
    if (hi > 0 && !isBoundaryChar(haystack[hi - 1]!) && prevIdx !== hi - 1) {
      const alt = findNextBoundaryMatch(haystack, hayLower, needle, qi, hi + 1);
      if (alt !== -1) {
        chosen = alt;
        hi = alt;
      }
    }

    indices.push(chosen);
    let charScore = 8;
    if (chosen === 0) {
      charScore += 18;
    } else if (isBoundaryChar(haystack[chosen - 1]!)) {
      charScore += 14;
    } else if (
      haystack[chosen]! >= 'A' &&
      haystack[chosen]! <= 'Z' &&
      haystack[chosen - 1]! >= 'a' &&
      haystack[chosen - 1]! <= 'z'
    ) {
      charScore += 10; // CamelCase boundary
    }

    if (prevIdx !== -1 && chosen === prevIdx + 1) {
      consecutive++;
      charScore += Math.min(18, consecutive * 6);
    } else {
      consecutive = 0;
      if (prevIdx !== -1) {
        charScore -= Math.min(8, (chosen - prevIdx - 1) * 0.6);
      }
    }

    score += charScore;
    prevIdx = chosen;
    qi++;
  }

  if (qi < nLen) return null;

  score -= Math.min(25, (hLen - nLen) * 0.35);
  return { score, indices };
}

function findNextBoundaryMatch(
  haystack: string,
  hayLower: string,
  needle: string,
  qi: number,
  fromIdx: number,
): number {
  const ch = needle[qi]!;
  for (let i = fromIdx; i < hayLower.length; i++) {
    if (hayLower[i] !== ch) continue;
    const atBoundary =
      isBoundaryChar(haystack[i - 1]!) ||
      (haystack[i]! >= 'A' && haystack[i]! <= 'Z' && haystack[i - 1]! >= 'a' && haystack[i - 1]! <= 'z');
    if (!atBoundary) continue;
    // Verify remaining needle characters still exist after `i`.
    let rem = qi + 1;
    for (let j = i + 1; j < hayLower.length && rem < needle.length; j++) {
      if (hayLower[j] === needle[rem]) rem++;
    }
    if (rem === needle.length) return i;
  }
  return -1;
}

function mergeHighlightIndices(lists: number[][]): number[] {
  const set = new Set<number>();
  for (const list of lists) {
    for (const idx of list) set.add(idx);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Ranks notes across the current vault by fuzzy match over title, frontmatter
 * aliases, and vault-relative path. On an empty query, recently opened notes
 * appear first followed by most recently modified notes.
 */
export function rankQuickSwitcherNotes(
  notes: readonly VaultIndexNoteItem[],
  queryRaw: string,
  recentPaths: readonly string[] = [],
  limit = 60,
): QuickSwitcherMatch[] {
  const query = queryRaw.trim();
  const recentRank = new Map<string, number>();
  for (let i = 0; i < recentPaths.length; i++) {
    if (!recentRank.has(recentPaths[i]!)) {
      recentRank.set(recentPaths[i]!, i);
    }
  }

  if (!query) {
    const ordered = [...notes].sort((a, b) => {
      const ra = recentRank.get(a.path);
      const rb = recentRank.get(b.path);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      if (a.isMarkdown !== b.isMarkdown) return a.isMarkdown ? -1 : 1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.path.localeCompare(b.path);
    });
    return ordered.slice(0, limit).map((note) => ({
      note,
      score: 0,
      matchedField: 'recent',
      matchedAlias: null,
      titleIndices: [],
      aliasIndices: [],
      pathIndices: [],
    }));
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  const scored: QuickSwitcherMatch[] = [];

  for (const note of notes) {
    // 1. Try single-query full match against each field first for best ranking.
    const fullTitle = fuzzyMatchString(query, note.title);
    let bestAlias: { alias: string; res: FuzzyScoreResult } | null = null;
    for (const alias of note.aliases) {
      const r = fuzzyMatchString(query, alias);
      if (r && (!bestAlias || r.score > bestAlias.res.score)) {
        bestAlias = { alias, res: r };
      }
    }
    const fullPath = fuzzyMatchString(query, note.path);

    let bestScore = -Infinity;
    let matchedField: 'title' | 'alias' | 'path' = 'path';
    let matchedAlias: string | null = null;
    let titleIndices: number[] = [];
    let aliasIndices: number[] = [];
    let pathIndices: number[] = [];

    if (fullTitle) {
      const s = fullTitle.score * 1.35 + (note.isMarkdown ? 15 : 0);
      if (s > bestScore) {
        bestScore = s;
        matchedField = 'title';
        titleIndices = fullTitle.indices;
      }
    }
    if (bestAlias) {
      const s = bestAlias.res.score * 1.25 + (note.isMarkdown ? 12 : 0);
      if (s > bestScore) {
        bestScore = s;
        matchedField = 'alias';
        matchedAlias = bestAlias.alias;
        aliasIndices = bestAlias.res.indices;
      }
    }
    if (fullPath) {
      const s = fullPath.score + (note.isMarkdown ? 10 : 0);
      if (s > bestScore) {
        bestScore = s;
        matchedField = 'path';
        pathIndices = fullPath.indices;
      }
    }

    // 2. Multi-token fallback: e.g. `"proj alpha"` where `"proj"` matches path and `"alpha"` matches title/alias.
    if (bestScore === -Infinity && tokens.length > 1) {
      let tokenSum = 0;
      let allMatched = true;
      const tTitle: number[][] = [];
      const tPath: number[][] = [];
      let pickedAlias: string | null = null;
      const tAlias: number[][] = [];

      for (const tok of tokens) {
        const tm = fuzzyMatchString(tok, note.title);
        let am: { alias: string; res: FuzzyScoreResult } | null = null;
        for (const alias of note.aliases) {
          const r = fuzzyMatchString(tok, alias);
          if (r && (!am || r.score > am.res.score)) {
            am = { alias, res: r };
          }
        }
        const pm = fuzzyMatchString(tok, note.path);

        if (!tm && !am && !pm) {
          allMatched = false;
          break;
        }
        const ts = tm ? tm.score * 1.3 : -Infinity;
        const as = am ? am.res.score * 1.2 : -Infinity;
        const ps = pm ? pm.score : -Infinity;
        if (ts >= as && ts >= ps && tm) {
          tokenSum += ts;
          tTitle.push(tm.indices);
        } else if (as >= ps && am) {
          tokenSum += as;
          if (!pickedAlias) pickedAlias = am.alias;
          if (pickedAlias === am.alias) tAlias.push(am.res.indices);
        } else if (pm) {
          tokenSum += ps;
          tPath.push(pm.indices);
        }
      }

      if (allMatched) {
        bestScore = tokenSum + (note.isMarkdown ? 8 : 0);
        titleIndices = mergeHighlightIndices(tTitle);
        aliasIndices = mergeHighlightIndices(tAlias);
        pathIndices = mergeHighlightIndices(tPath);
        matchedAlias = pickedAlias;
        matchedField = titleIndices.length > 0 ? 'title' : pickedAlias ? 'alias' : 'path';
      }
    }

    if (bestScore === -Infinity) continue;

    // Gentle recency tie-breaker.
    const rIdx = recentRank.get(note.path);
    if (rIdx !== undefined) {
      bestScore += Math.max(0, 8 - rIdx * 0.5);
    }

    scored.push({
      note,
      score: bestScore,
      matchedField,
      matchedAlias,
      titleIndices,
      aliasIndices,
      pathIndices,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.note.path.localeCompare(b.note.path);
  });

  return scored.slice(0, limit);
}
