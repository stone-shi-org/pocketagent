import {
  getNormalizedIconName,
  lucidePascalToKebab,
  splitIconizeName,
  svgToDataUrl,
  type BundledIconKind,
} from '@pocketagent/protocol';

/**
 * Lazy-loaded bundled Iconify icon collections (`@iconify-json/*`) rendered
 * safely via CSS `mask-image: url("data:image/svg+xml;base64,...")`.
 *
 * In the browser, each collection is fetched on demand as a static JSON file
 * from `/icon-packs/<kind>.json` (copied by `iconPacksPlugin()` in
 * `vite.config.ts`) so ~11 MB of icon data never enters Rollup's JS bundle
 * graph. In Node/Vitest (no DOM), it falls back to reading the installed
 * package directly via `node:module`.
 */

async function loadIconPackJson(kind: BundledIconKind, pkg: string): Promise<IconifyJson> {
  if (typeof window !== 'undefined' && typeof fetch === 'function') {
    const res = await fetch(`/icon-packs/${kind}.json`);
    if (!res.ok) {
      throw new Error(`Failed to load icon pack "${kind}" (${res.status})`);
    }
    return (await res.json()) as IconifyJson;
  }
  // Node / Vitest fallback: dynamic specifier keeps Rollup from bundling
  // `node:module` or `@iconify-json/*` into browser JS chunks.
  const nodeModuleId = 'node:module';
  const mod = (await import(/* @vite-ignore */ nodeModuleId)) as {
    createRequire: (url: string) => (id: string) => unknown;
  };
  const req = mod.createRequire(import.meta.url);
  return req(`${pkg}/icons.json`) as IconifyJson;
}

export interface IconifyJson {
  width?: number;
  height?: number;
  icons: Record<string, { body: string; width?: number; height?: number }>;
  aliases?: Record<string, { parent: string }>;
}

export interface BundledIconCatalogItem {
  /** Iconize identifier with collection prefix (e.g. `LiArchive`, `PhSparkleDuotone`, `RiHome4Line`, `SiGithub`). */
  iconId: string;
  /** PascalCase stem (e.g. `Archive`, `SparkleDuotone`). */
  name: string;
  /** Original kebab-case Iconify key (e.g. `archive`, `sparkle-duotone`). */
  kebab: string;
  /** Lowercased search terms (name + kebab + iconId). */
  searchKey: string;
}

export interface BundledCollectionMeta {
  kind: BundledIconKind;
  label: string;
  /** Iconize identifier prefix (e.g. `Li`, `Ph`, `Ri`, `Si`). */
  prefix: string;
  /** Human-readable license tag shown in section headers. */
  license: string;
  popularKebabs: readonly string[];
  loadJson: () => Promise<IconifyJson>;
}

export const BUNDLED_COLLECTIONS: readonly BundledCollectionMeta[] = [
  {
    kind: 'lucide',
    label: 'Lucide',
    prefix: 'Li',
    license: 'ISC',
    popularKebabs: [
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
    ],
    loadJson: () => loadIconPackJson('lucide', '@iconify-json/lucide'),
  },
  {
    kind: 'phosphor',
    label: 'Phosphor',
    prefix: 'Ph',
    license: 'MIT',
    popularKebabs: [
      'folder-duotone',
      'folder-open-duotone',
      'rocket-launch-duotone',
      'sparkle-duotone',
      'book-open-duotone',
      'notebook-duotone',
      'file-text-duotone',
      'code-duotone',
      'terminal-window-duotone',
      'brain-duotone',
      'compass-duotone',
      'calendar-duotone',
      'check-circle-duotone',
      'star-duotone',
      'heart-duotone',
      'lightbulb-duotone',
      'flask-duotone',
      'briefcase-duotone',
      'globe-duotone',
      'gear-duotone',
      'lock-duotone',
      'key-duotone',
      'kanban-duotone',
      'chart-line-up-duotone',
      'database-duotone',
      'lightning-duotone',
      'fire-duotone',
      'trophy-duotone',
      'graduation-cap-duotone',
      'coffee-duotone',
      'music-notes-duotone',
      'camera-duotone',
      'palette-duotone',
      'house-duotone',
      'bookmark-duotone',
      'tag-duotone',
      'users-duotone',
      'shield-check-duotone',
      'map-trifold-duotone',
      'sun-duotone',
      'moon-duotone',
      'leaf-duotone',
      'target-duotone',
      'bug-duotone',
      'git-branch-duotone',
      'cpu-duotone',
      'cloud-duotone',
      'archive-duotone',
    ],
    loadJson: () => loadIconPackJson('phosphor', '@iconify-json/ph'),
  },
  {
    kind: 'remix',
    label: 'Remix',
    prefix: 'Ri',
    license: 'Apache-2.0',
    popularKebabs: [
      'folder-3-line',
      'folder-open-line',
      'book-open-line',
      'file-text-line',
      'code-s-slash-line',
      'terminal-box-line',
      'rocket-2-line',
      'sparkling-2-line',
      'lightbulb-line',
      'compass-3-line',
      'calendar-line',
      'checkbox-circle-line',
      'star-line',
      'heart-line',
      'bookmark-line',
      'price-tag-3-line',
      'database-2-line',
      'server-line',
      'global-line',
      'briefcase-4-line',
      'settings-3-line',
      'shield-keyhole-line',
      'bug-line',
      'git-branch-line',
      'flask-line',
      'bar-chart-2-line',
      'palette-line',
      'cup-line',
      'home-4-line',
      'layout-grid-line',
      'cpu-line',
      'cloud-line',
      'archive-line',
      'inbox-line',
      'lock-line',
      'key-2-line',
      'team-line',
      'map-pin-line',
      'camera-line',
      'music-2-line',
      'graduation-cap-line',
      'trophy-line',
      'fire-line',
      'flashlight-line',
      'sun-line',
      'moon-line',
      'leaf-line',
      'focus-3-line',
    ],
    loadJson: () => loadIconPackJson('remix', '@iconify-json/ri'),
  },
  {
    kind: 'simple',
    label: 'Simple Icons',
    prefix: 'Si',
    license: 'CC0-1.0 Public Domain',
    popularKebabs: [
      'github',
      'gitlab',
      'git',
      'typescript',
      'javascript',
      'python',
      'rust',
      'go',
      'react',
      'nodedotjs',
      'docker',
      'kubernetes',
      'linux',
      'apple',
      'anthropic',
      'openai',
      'googlegemini',
      'obsidian',
      'notion',
      'markdown',
      'figma',
      'vercel',
      'cloudflare',
      'postgresql',
      'sqlite',
      'redis',
      'vite',
      'tailwindcss',
      'gnubash',
      'neovim',
      'claude',
      'nextdotjs',
      'vuedotjs',
      'svelte',
      'graphql',
      'terraform',
      'ansible',
      'prometheus',
      'grafana',
      'sentry',
      'jira',
      'confluence',
      'slack',
      'discord',
      'youtube',
      'wikipedia',
      'arxiv',
      'huggingface',
    ],
    loadJson: () => loadIconPackJson('simple', '@iconify-json/simple-icons'),
  },
];

const COLLECTION_BY_KIND = new Map<BundledIconKind, BundledCollectionMeta>(
  BUNDLED_COLLECTIONS.map((c) => [c.kind, c]),
);

interface PackState {
  meta: BundledCollectionMeta;
  dataset: IconifyJson | null;
  loadPromise: Promise<IconifyJson> | null;
  catalog: BundledIconCatalogItem[] | null;
  kebabByLowerName: Map<string, string> | null;
  dataUrlCache: Map<string, string | null>;
  listeners: Set<() => void>;
}

const packStates = new Map<BundledIconKind, PackState>();

function getPackState(kind: BundledIconKind): PackState {
  let state = packStates.get(kind);
  if (!state) {
    const meta = COLLECTION_BY_KIND.get(kind);
    if (!meta) throw new Error(`Unknown bundled icon collection: ${kind}`);
    state = {
      meta,
      dataset: null,
      loadPromise: null,
      catalog: null,
      kebabByLowerName: null,
      dataUrlCache: new Map(),
      listeners: new Set(),
    };
    packStates.set(kind, state);
  }
  return state;
}

function buildLookups(state: PackState, data: IconifyJson): void {
  const catalog: BundledIconCatalogItem[] = [];
  const byLower = new Map<string, string>();
  const prefix = state.meta.prefix;

  for (const kebab of Object.keys(data.icons)) {
    const pascal = getNormalizedIconName(kebab);
    const iconId = `${prefix}${pascal}`;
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
  state.catalog = catalog;
  state.kebabByLowerName = byLower;
}

/** Triggers lazy loading of a bundled icon collection chunk (idempotent). */
export function ensureBundledPackLoaded(kind: BundledIconKind): Promise<IconifyJson> {
  const state = getPackState(kind);
  if (state.dataset) return Promise.resolve(state.dataset);
  if (!state.loadPromise) {
    state.loadPromise = state.meta
      .loadJson()
      .then((data) => {
        state.dataset = data;
        buildLookups(state, data);
        for (const listener of state.listeners) listener();
        return data;
      })
      .catch((err) => {
        state.loadPromise = null;
        throw err;
      });
  }
  return state.loadPromise;
}

export function isBundledPackLoaded(kind: BundledIconKind): boolean {
  return getPackState(kind).dataset !== null;
}

export function subscribeBundledPackLoaded(kind: BundledIconKind, listener: () => void): () => void {
  const state = getPackState(kind);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Resolves a bundled icon identifier (e.g. `LiArchive`, `PhSparkleDuotone`,
 * `RiHome4Line`, `SiGithub`) into a `data:image/svg+xml;base64,...` URL
 * synchronously once that pack's chunk has loaded. Returns `undefined` while
 * loading, or `null` if loaded and the icon name does not exist.
 */
export function getBundledIconDataUrl(kind: BundledIconKind, iconId: string): string | null | undefined {
  const state = getPackState(kind);
  if (!state.dataset || !state.kebabByLowerName) {
    void ensureBundledPackLoaded(kind);
    return undefined;
  }

  const cached = state.dataUrlCache.get(iconId);
  if (cached !== undefined) return cached;

  let stem = iconId.trim();
  const split = splitIconizeName(stem);
  if (split && split.prefix.toLowerCase() === state.meta.prefix.toLowerCase()) {
    stem = split.name;
  }
  const kebabGuess = lucidePascalToKebab(stem);
  const resolvedKebab =
    state.kebabByLowerName.get(stem.toLowerCase()) ??
    state.kebabByLowerName.get(kebabGuess.toLowerCase()) ??
    null;

  if (!resolvedKebab) {
    state.dataUrlCache.set(iconId, null);
    return null;
  }
  const def = state.dataset.icons[resolvedKebab];
  if (!def) {
    state.dataUrlCache.set(iconId, null);
    return null;
  }

  const w = def.width ?? state.dataset.width ?? 24;
  const h = def.height ?? state.dataset.height ?? 24;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${def.body}</svg>`;
  const url = svgToDataUrl(svg);
  state.dataUrlCache.set(iconId, url);
  return url;
}

/** Searches a bundled icon collection by query string (returns curated defaults when query is empty). */
export function searchBundledIcons(
  kind: BundledIconKind,
  query: string,
  limit = 80,
): BundledIconCatalogItem[] {
  const state = getPackState(kind);
  if (!state.catalog) return [];
  const q = query.trim().toLowerCase();
  if (!q) {
    const byKebab = new Map(state.catalog.map((item) => [item.kebab, item]));
    const popular: BundledIconCatalogItem[] = [];
    const seen = new Set<string>();
    for (const k of state.meta.popularKebabs) {
      const hit = byKebab.get(k);
      if (hit) {
        popular.push(hit);
        seen.add(hit.kebab);
      }
    }
    for (const item of state.catalog) {
      if (popular.length >= limit) break;
      if (!seen.has(item.kebab)) popular.push(item);
    }
    return popular.slice(0, limit);
  }

  const starts: BundledIconCatalogItem[] = [];
  const contains: BundledIconCatalogItem[] = [];
  for (const item of state.catalog) {
    if (item.name.toLowerCase().startsWith(q) || item.kebab.startsWith(q)) {
      starts.push(item);
    } else if (item.searchKey.includes(q)) {
      contains.push(item);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}
