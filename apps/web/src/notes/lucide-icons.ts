import {
  getNormalizedIconName,
  lucidePascalToKebab,
  splitIconizeName,
  svgToDataUrl,
} from '@pocketagent/protocol';

/**
 * PA-205 (Notes v2 3): Lazy-loaded bundled Lucide icon set (`@iconify-json/lucide`)
 * matching Obsidian's built-in Lucide icon pack (`Li` prefix in Iconize v2.14.7).
 *
 * Kept behind a dynamic `import()` so the ~160 KiB gzipped JSON stays in its own
 * Vite chunk and never bloats initial app startup. Every icon is encoded as a
 * `data:image/svg+xml;base64,...` URL for CSS `mask-image` — never injected as
 * DOM SVG markup.
 */

interface IconifyJson {
  width?: number;
  height?: number;
  icons: Record<string, { body: string; width?: number; height?: number }>;
  aliases?: Record<string, { parent: string }>;
}

export interface LucideCatalogItem {
  /** Iconize identifier with `Li` prefix (e.g. `LiArchive`). */
  iconId: string;
  /** PascalCase stem (e.g. `Archive`). */
  name: string;
  /** Original kebab-case Lucide key (e.g. `archive`). */
  kebab: string;
  /** Lowercased search terms (name + kebab). */
  searchKey: string;
}

let loadedDataset: IconifyJson | null = null;
let loadPromise: Promise<IconifyJson> | null = null;
let cachedCatalog: LucideCatalogItem[] | null = null;
let kebabByLowerName: Map<string, string> | null = null;
const dataUrlCache = new Map<string, string | null>();
const loadListeners = new Set<() => void>();

function buildLookups(data: IconifyJson): void {
  const catalog: LucideCatalogItem[] = [];
  const byLower = new Map<string, string>();

  for (const kebab of Object.keys(data.icons)) {
    const pascal = getNormalizedIconName(kebab);
    const iconId = `Li${pascal}`;
    byLower.set(kebab.toLowerCase(), kebab);
    byLower.set(pascal.toLowerCase(), kebab);
    catalog.push({
      iconId,
      name: pascal,
      kebab,
      searchKey: `${pascal.toLowerCase()} ${kebab.toLowerCase()} ${iconId.toLowerCase()}`,
    });
  }

  if (data.aliases) {
    for (const [aliasKebab, aliasDef] of Object.entries(data.aliases)) {
      if (!data.icons[aliasDef.parent]) continue;
      const pascal = getNormalizedIconName(aliasKebab);
      if (!byLower.has(aliasKebab.toLowerCase())) {
        byLower.set(aliasKebab.toLowerCase(), aliasDef.parent);
      }
      if (!byLower.has(pascal.toLowerCase())) {
        byLower.set(pascal.toLowerCase(), aliasDef.parent);
      }
    }
  }

  catalog.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  cachedCatalog = catalog;
  kebabByLowerName = byLower;
}

/** Triggers lazy loading of the bundled Lucide JSON chunk (idempotent). */
export function ensureLucideLoaded(): Promise<IconifyJson> {
  if (loadedDataset) return Promise.resolve(loadedDataset);
  if (!loadPromise) {
    loadPromise = import('@iconify-json/lucide/icons.json').then((mod) => {
      const data = (mod.default ?? mod) as IconifyJson;
      loadedDataset = data;
      buildLookups(data);
      for (const listener of loadListeners) listener();
      return data;
    });
  }
  return loadPromise;
}

export function isLucideLoaded(): boolean {
  return loadedDataset !== null;
}

export function subscribeLucideLoaded(listener: () => void): () => void {
  loadListeners.add(listener);
  return () => {
    loadListeners.delete(listener);
  };
}

/**
 * Resolves a Lucide icon identifier (`LiArchive`, `LiFolderOpen`, or bare kebab
 * `archive`) into a `data:image/svg+xml;base64,...` URL synchronously once the
 * Lucide chunk has loaded. Returns `undefined` while still loading, or `null`
 * if loaded and the icon name does not exist.
 */
export function getLucideIconDataUrl(iconId: string): string | null | undefined {
  if (!loadedDataset || !kebabByLowerName) {
    void ensureLucideLoaded();
    return undefined;
  }

  const cached = dataUrlCache.get(iconId);
  if (cached !== undefined) return cached;

  let stem = iconId.trim();
  const split = splitIconizeName(stem);
  if (split && split.prefix.toLowerCase() === 'li') {
    stem = split.name;
  }
  const kebabGuess = lucidePascalToKebab(stem);
  const resolvedKebab =
    kebabByLowerName.get(stem.toLowerCase()) ??
    kebabByLowerName.get(kebabGuess.toLowerCase()) ??
    null;

  if (!resolvedKebab) {
    dataUrlCache.set(iconId, null);
    return null;
  }
  const def = loadedDataset.icons[resolvedKebab];
  if (!def) {
    dataUrlCache.set(iconId, null);
    return null;
  }

  const w = def.width ?? loadedDataset.width ?? 24;
  const h = def.height ?? loadedDataset.height ?? 24;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${def.body}</svg>`;
  const url = svgToDataUrl(svg);
  dataUrlCache.set(iconId, url);
  return url;
}

/** Searches bundled Lucide icons by query string (returns popular defaults when query is empty). */
const POPULAR_LUCIDE_KEBABS = [
  'folder',
  'folder-open',
  'folder-git-2',
  'folder-kanban',
  'archive',
  'inbox',
  'book-open',
  'notebook',
  'file-text',
  'file-code',
  'home',
  'star',
  'heart',
  'bookmark',
  'tag',
  'calendar',
  'clock',
  'check-square',
  'list-todo',
  'lightbulb',
  'sparkles',
  'rocket',
  'flame',
  'zap',
  'code',
  'terminal',
  'database',
  'server',
  'globe',
  'briefcase',
  'users',
  'user',
  'settings',
  'wrench',
  'shield',
  'lock',
  'key',
  'mail',
  'message-square',
  'compass',
  'map',
  'camera',
  'image',
  'music',
  'video',
  'graduation-cap',
  'flask-conical',
  'chart-bar',
  'wallet',
  'shopping-cart',
  'plane',
  'coffee',
  'sun',
  'moon',
  'leaf',
  'target',
  'trophy',
  'pin',
  'paperclip',
  'link',
];

export function searchLucideIcons(query: string, limit = 80): LucideCatalogItem[] {
  if (!cachedCatalog) return [];
  const q = query.trim().toLowerCase();
  if (!q) {
    const byKebab = new Map(cachedCatalog.map((item) => [item.kebab, item]));
    const popular: LucideCatalogItem[] = [];
    const seen = new Set<string>();
    for (const k of POPULAR_LUCIDE_KEBABS) {
      const hit = byKebab.get(k);
      if (hit) {
        popular.push(hit);
        seen.add(hit.kebab);
      }
    }
    for (const item of cachedCatalog) {
      if (popular.length >= limit) break;
      if (!seen.has(item.kebab)) popular.push(item);
    }
    return popular.slice(0, limit);
  }

  const starts: LucideCatalogItem[] = [];
  const contains: LucideCatalogItem[] = [];
  for (const item of cachedCatalog) {
    if (item.name.toLowerCase().startsWith(q) || item.kebab.startsWith(q)) {
      starts.push(item);
    } else if (item.searchKey.includes(q)) {
      contains.push(item);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}
