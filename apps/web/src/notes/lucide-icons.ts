import {
  ensureBundledPackLoaded,
  getBundledIconDataUrl,
  isBundledPackLoaded,
  searchBundledIcons,
  subscribeBundledPackLoaded,
  type BundledIconCatalogItem,
  type IconifyJson,
} from './bundled-icons.js';

/**
 * PA-205 (Notes v2 3): Lazy-loaded bundled Lucide icon set (`@iconify-json/lucide`)
 * matching Obsidian's built-in Lucide icon pack (`Li` prefix in Iconize v2.14.7).
 *
 * Delegates to the shared `bundled-icons.ts` loader so Lucide, Phosphor, Remix,
 * and Simple Icons share one lazy chunk + SVG data-URL pipeline.
 */

export type LucideCatalogItem = BundledIconCatalogItem;

export function ensureLucideLoaded(): Promise<IconifyJson> {
  return ensureBundledPackLoaded('lucide');
}

export function isLucideLoaded(): boolean {
  return isBundledPackLoaded('lucide');
}

export function subscribeLucideLoaded(listener: () => void): () => void {
  return subscribeBundledPackLoaded('lucide', listener);
}

export function getLucideIconDataUrl(iconId: string): string | null | undefined {
  return getBundledIconDataUrl('lucide', iconId);
}

export function searchLucideIcons(query: string, limit = 80): LucideCatalogItem[] {
  return searchBundledIcons('lucide', query, limit);
}
