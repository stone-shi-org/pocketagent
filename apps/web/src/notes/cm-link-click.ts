import type { DocFileEntry } from '@pocketagent/protocol';
import {
  parseWikilinkInner,
  resolveRelativeVaultHref,
  resolveWikilinkTarget,
} from './wikilink-resolver.js';

/**
 * Pure helper for Cmd/Ctrl+Click (and middle-click) link resolution on raw
 * Markdown text in CodeMirror (Source mode and the active cursor line in Live
 * Preview where rendered widgets are hidden for editing).
 */

export type EditorRawLinkHit =
  | { kind: 'note'; path: string; heading: string | null }
  | { kind: 'create'; target: string }
  | { kind: 'external'; href: string };

export interface ResolveRawLinkContext {
  entries: readonly DocFileEntry[];
  sourcePath: string | null;
  aliasesByPath?: ReadonlyMap<string, readonly string[]>;
}

function isSafeExternalHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:')
  );
}

/** Collects `[from, to)` spans of inline code backtick runs on a single line. */
function findInlineCodeSpans(lineText: string): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = [];
  let i = 0;
  while (i < lineText.length) {
    if (lineText[i] !== '`') {
      i++;
      continue;
    }
    let ticks = 0;
    while (i + ticks < lineText.length && lineText[i + ticks] === '`') ticks++;
    const fence = '`'.repeat(ticks);
    const closeIdx = lineText.indexOf(fence, i + ticks);
    if (closeIdx === -1) {
      i += ticks;
      continue;
    }
    spans.push({ from: i, to: closeIdx + ticks });
    i = closeIdx + ticks;
  }
  return spans;
}

function isInsideSpans(offset: number, spans: readonly { from: number; to: number }[]): boolean {
  for (const s of spans) {
    if (offset >= s.from && offset < s.to) return true;
  }
  return false;
}

function decodeHrefSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Resolves a wikilink (`[[...]]` / `![[...]]`) or Markdown link (`[label](href)`)
 * at `column` (0-based character offset within `lineText`). Returns `null` when
 * `column` does not land inside a link or falls inside an inline code span.
 */
export function resolveRawMarkdownLinkAtColumn(
  lineText: string,
  column: number,
  ctx: ResolveRawLinkContext,
): EditorRawLinkHit | null {
  if (column < 0 || column > lineText.length) return null;
  const codeSpans = findInlineCodeSpans(lineText);
  if (isInsideSpans(column, codeSpans)) return null;

  // 1. Check wikilinks & embeds: `[[...]]` or `![[...]]`
  const wikiRe = /!?\[\[([^\]\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiRe.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (column < start || column > end) continue;
    if (isInsideSpans(start, codeSpans)) continue;

    const rawInner = match[1] ?? '';
    const resolved = resolveWikilinkTarget(rawInner, ctx.entries, ctx.sourcePath, ctx.aliasesByPath);
    if (resolved.resolved) {
      return { kind: 'note', path: resolved.path, heading: resolved.heading };
    }
    const parsed = parseWikilinkInner(rawInner);
    const target = parsed.targetPath || rawInner.trim();
    return target ? { kind: 'create', target } : null;
  }

  // 2. Check standard Markdown links: `[label](href)` or `[label](<href>)`
  //    (skip image syntax `![alt](...)`).
  const mdLinkRe = /(?<!!)\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^\s)\n]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\)/g;
  while ((match = mdLinkRe.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (column < start || column > end) continue;
    if (isInsideSpans(start, codeSpans)) continue;

    const href = (match[2] ?? match[3] ?? '').trim();
    if (!href) return null;

    if (isSafeExternalHref(href)) {
      return { kind: 'external', href };
    }

    const rel = resolveRelativeVaultHref(href, ctx.entries, ctx.sourcePath);
    if (rel) {
      return { kind: 'note', path: rel.path, heading: rel.heading };
    }

    // Unresolved relative `.md` link creates the target note.
    if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//') && !href.startsWith('#')) {
      const clean = href.split('#')[0] ?? href;
      if (/\.md$/i.test(clean)) {
        const decoded = decodeHrefSafe(clean);
        return decoded ? { kind: 'create', target: decoded } : null;
      }
    }

    return null;
  }

  return null;
}
