import { useEffect, type RefObject } from 'react';
import {
  parseExcalidrawDocument,
  type DocFileEntry,
} from '@pocketagent/protocol';
import { renderExcalidrawRichSvgDataUrl } from './excalidraw-svg.js';
import { isImagePath, resolveWikilinkTarget } from './wikilink-resolver.js';

/**
 * PA-209 (Notes v2 7): Upgrades static `<img class="note-embed-excalidraw-img">`
 * previews inside rendered Markdown Read mode (`articleRef`) with high-fidelity,
 * strictly sanitized `exportToSvg` data URLs (lazily loading `@excalidraw/excalidraw`
 * only when a note actually embeds a drawing).
 */

const richSvgCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 64;

function cacheKey(embedPath: string, rawContent: string): string {
  // Fast fingerprint combining path, length, and head/tail slices.
  return `${embedPath}:${rawContent.length}:${rawContent.slice(0, 64)}:${rawContent.slice(-64)}`;
}

function putCache(key: string, dataUrl: string): void {
  if (richSvgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = richSvgCache.keys().next().value;
    if (oldest !== undefined) richSvgCache.delete(oldest);
  }
  richSvgCache.set(key, dataUrl);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to encode image blob.'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image blob.'));
    reader.readAsDataURL(blob);
  });
}

export interface ExcalidrawEmbedHydrationOptions {
  enabled?: boolean;
  entries: readonly DocFileEntry[];
  embeddedNotes: ReadonlyMap<string, string>;
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
}

export function useExcalidrawEmbedHydration(
  containerRef: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
  opts: ExcalidrawEmbedHydrationOptions,
): void {
  const { enabled = true, entries, embeddedNotes, resolveDownloadUrl } = opts;

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || !container) return;

    const figures = container.querySelectorAll<HTMLElement>(
      'figure.note-embed-excalidraw[data-embed-path]',
    );
    if (figures.length === 0) return;

    let cancelled = false;

    figures.forEach((figure) => {
      const embedPath = figure.getAttribute('data-embed-path');
      if (!embedPath) return;
      const rawContent = embeddedNotes.get(embedPath);
      if (!rawContent) return;
      const img = figure.querySelector<HTMLImageElement>('img.note-embed-excalidraw-img');
      if (!img) return;

      const key = cacheKey(embedPath, rawContent);
      if (img.getAttribute('data-excalidraw-rich-key') === key) return;

      const cached = richSvgCache.get(key);
      if (cached) {
        img.src = cached;
        img.setAttribute('data-excalidraw-rich-key', key);
        return;
      }

      const parsed = parseExcalidrawDocument(rawContent, { filePath: embedPath });
      if (!parsed.ok) return;

      void renderExcalidrawRichSvgDataUrl(parsed, {
        resolveImageDataUrl: async (target) => {
          const targetNoFrag = target.split('#')[0]?.trim() ?? '';
          if (!targetNoFrag) return null;
          const resolved = resolveWikilinkTarget(targetNoFrag, entries, embedPath);
          if (!resolved.resolved || !isImagePath(resolved.path)) return null;
          const resp = await fetch(resolveDownloadUrl(resolved.path, true), {
            credentials: 'same-origin',
          });
          if (!resp.ok) return null;
          const blob = await resp.blob();
          const dataURL = await blobToDataUrl(blob);
          return { dataURL, mimeType: blob.type || 'image/png' };
        },
      }).then((dataUrl) => {
        if (cancelled || !dataUrl || !img.isConnected) return;
        putCache(key, dataUrl);
        img.src = dataUrl;
        img.setAttribute('data-excalidraw-rich-key', key);
      });
    });

    return () => {
      cancelled = true;
    };
  }, [...deps, enabled, embeddedNotes, entries, resolveDownloadUrl]);
}
