/**
 * PA-254: Lazy loader for the English word list. The list is a separate
 * bundler chunk, requested the first time a prompt box needs it, so the main
 * bundle is unchanged and an idle prompt box never fetches it.
 */

let cached: readonly string[] | null = null;
let inflight: Promise<readonly string[]> | null = null;

export function getLoadedEnglishWords(): readonly string[] | null {
  return cached;
}

export function loadEnglishWords(): Promise<readonly string[]> {
  if (cached) return Promise.resolve(cached);
  inflight ??= import('./dictionary/english-words.txt?raw')
    .then((mod) => {
      const words = mod.default.split('\n').filter((w) => w.length > 0);
      cached = words;
      return words;
    })
    .catch((err: unknown) => {
      // A failed chunk load must not wedge the feature until reload.
      inflight = null;
      throw err;
    });
  return inflight;
}
