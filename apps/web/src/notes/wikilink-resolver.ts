import type { DocFileEntry, ObsidianVaultConfig } from '@pocketagent/protocol';

/**
 * PA-188 (Notes 1): Obsidian shortest-unique-path resolver for `[[wikilinks]]`,
 * `![[embeds]]`, and relative Markdown links inside a vault.
 */

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.avif',
]);

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

export function fileExtension(filePath: string): string {
  const slash = filePath.lastIndexOf('/');
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function isImagePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(filePath));
}

export function isMarkdownPath(filePath: string): boolean {
  return MARKDOWN_EXTENSIONS.has(fileExtension(filePath));
}

export function stripMarkdownExtension(filePath: string): string {
  return filePath.replace(/\.(md|markdown)$/i, '');
}

export function parentDirOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(0, idx) : '';
}

export function baseNameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

/**
 * Converts a heading string into a deterministic anchor slug usable as an HTML
 * `id` and for matching `[[note#Heading]]` references.
 */
export function headingSlug(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'section'
  );
}

export interface ParsedWikilink {
  rawTarget: string;
  /** Target path before `#` (empty string for same-note `[[#Heading]]`). */
  targetPath: string;
  /** Heading anchor after `#` (null when absent or when it is a block ref). */
  heading: string | null;
  /** Block id after `#^` (null when absent). */
  blockRef: string | null;
  /** Display alias after `|` (or width string on image embeds). */
  alias: string | null;
}

export function parseWikilinkInner(inner: string): ParsedWikilink {
  const pipeIdx = inner.indexOf('|');
  // Obsidian escapes `|` as `\|` inside Markdown table cells (e.g. `[[Note#Heading\|Alias]]`).
  const rawBeforePipe = (
    pipeIdx >= 0 ? inner.slice(0, pipeIdx).replace(/\\$/, '') : inner
  ).trim();
  const alias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() || null : null;

  const hashIdx = rawBeforePipe.indexOf('#');
  const targetPath = (hashIdx >= 0 ? rawBeforePipe.slice(0, hashIdx) : rawBeforePipe).trim();
  const fragment = hashIdx >= 0 ? rawBeforePipe.slice(hashIdx + 1).trim() : '';

  let heading: string | null = null;
  let blockRef: string | null = null;
  if (fragment) {
    if (fragment.startsWith('^')) {
      blockRef = fragment.slice(1).trim() || null;
    } else {
      heading = fragment;
    }
  }

  return {
    rawTarget: rawBeforePipe,
    targetPath,
    heading,
    blockRef,
    alias,
  };
}

export type ResolvedWikilink =
  | {
      resolved: true;
      path: string;
      isImage: boolean;
      isMarkdown: boolean;
      heading: string | null;
      blockRef: string | null;
      displayText: string;
    }
  | {
      resolved: false;
      target: string;
      heading: string | null;
      blockRef: string | null;
      displayText: string;
    };

function normalizeCandidateTarget(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function commonPrefixDepth(dirA: string, dirB: string): number {
  if (!dirA || !dirB) return 0;
  const a = dirA.split('/');
  const b = dirB.split('/');
  let n = 0;
  while (n < a.length && n < b.length && a[n]!.toLowerCase() === b[n]!.toLowerCase()) {
    n++;
  }
  return n;
}

/**
 * Resolves an Obsidian wikilink or embed target against the vault's file list
 * using Obsidian's shortest-unique-path rules:
 * 1. `[[#Heading]]` resolves to `sourcePath` itself.
 * 2. Exact full path match (with or without `.md`), preferring exact case.
 * 3. Path-suffix match (`sub/note` matches `a/sub/note.md`).
 * 4. Basename match (with or without `.md`), breaking ties by same folder,
 *    nearest shared ancestor to `sourcePath`, fewest directory segments, and
 *    then lexicographical order.
 */
export function resolveWikilinkTarget(
  inner: string,
  entries: readonly DocFileEntry[],
  sourcePath: string | null = null,
  aliasesByPath?: ReadonlyMap<string, readonly string[]>,
): ResolvedWikilink {
  const parsed = parseWikilinkInner(inner);
  const defaultDisplay =
    parsed.alias ??
    (parsed.targetPath
      ? parsed.heading
        ? `${parsed.targetPath} > ${parsed.heading}`
        : parsed.targetPath
      : parsed.heading
        ? `#${parsed.heading}`
        : parsed.rawTarget);

  // Same-note heading/block link: `[[#Heading]]`
  if (!parsed.targetPath && (parsed.heading || parsed.blockRef) && sourcePath) {
    return {
      resolved: true,
      path: sourcePath,
      isImage: isImagePath(sourcePath),
      isMarkdown: isMarkdownPath(sourcePath),
      heading: parsed.heading,
      blockRef: parsed.blockRef,
      displayText: defaultDisplay,
    };
  }

  const target = normalizeCandidateTarget(parsed.targetPath);
  if (!target) {
    return {
      resolved: false,
      target: '',
      heading: parsed.heading,
      blockRef: parsed.blockRef,
      displayText: defaultDisplay,
    };
  }

  const targetLower = target.toLowerCase();
  const targetNoExt = stripMarkdownExtension(target);
  const targetNoExtLower = targetNoExt.toLowerCase();
  const targetHasSlash = target.includes('/');
  // Obsidian Excalidraw files are commonly stored as `Name.excalidraw.md` and
  // embedded/linked as `![[Name.excalidraw]]`, so `.excalidraw` targets must
  // match both `.excalidraw` and `.excalidraw.md` files.
  const targetHasExplicitNonMdExt =
    Boolean(fileExtension(target)) &&
    !isMarkdownPath(target) &&
    !targetLower.endsWith('.excalidraw');
  const sourceDir = sourcePath ? parentDirOf(sourcePath) : '';

  const files = entries.filter((e) => !e.isDir);

  interface Candidate {
    entry: DocFileEntry;
    /** Lower rank wins: 0 = exact path, 1 = suffix path, 2 = basename. */
    rank: number;
    exactCase: boolean;
    sameFolder: boolean;
    sharedAncestor: number;
    depth: number;
  }

  const candidates: Candidate[] = [];

  for (const entry of files) {
    const entryPath = entry.path;
    const entryLower = entryPath.toLowerCase();
    const entryMd = isMarkdownPath(entryPath);
    const entryNoExt = entryMd ? stripMarkdownExtension(entryPath) : entryPath;
    const entryNoExtLower = entryNoExt.toLowerCase();

    // If the target explicitly specifies a non-markdown extension (e.g. `.png`),
    // only match files with matching full name/path.
    if (targetHasExplicitNonMdExt) {
      if (entryLower === targetLower) {
        candidates.push({
          entry,
          rank: 0,
          exactCase: entryPath === target,
          sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
          sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
          depth: entryPath.split('/').length,
        });
      } else if (targetHasSlash && entryLower.endsWith(`/${targetLower}`)) {
        candidates.push({
          entry,
          rank: 1,
          exactCase: entryPath.endsWith(`/${target}`),
          sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
          sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
          depth: entryPath.split('/').length,
        });
      } else if (!targetHasSlash && baseNameOf(entryLower) === targetLower) {
        candidates.push({
          entry,
          rank: 2,
          exactCase: baseNameOf(entryPath) === target,
          sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
          sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
          depth: entryPath.split('/').length,
        });
      }
      continue;
    }

    // Markdown or extensionless target
    if (entryLower === targetLower || (entryMd && entryNoExtLower === targetNoExtLower)) {
      candidates.push({
        entry,
        rank: 0,
        exactCase: entryPath === target || (entryMd && entryNoExt === targetNoExt),
        sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
        sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
        depth: entryPath.split('/').length,
      });
    } else if (
      targetHasSlash &&
      (entryLower.endsWith(`/${targetLower}`) || (entryMd && entryNoExtLower.endsWith(`/${targetNoExtLower}`)))
    ) {
      candidates.push({
        entry,
        rank: 1,
        exactCase: entryPath.endsWith(`/${target}`) || (entryMd && entryNoExt.endsWith(`/${targetNoExt}`)),
        sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
        sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
        depth: entryPath.split('/').length,
      });
    } else if (!targetHasSlash) {
      const baseLower = baseNameOf(entryLower);
      const baseNoExt = entryMd ? stripMarkdownExtension(baseNameOf(entryPath)) : baseNameOf(entryPath);
      if (baseLower === targetLower || (entryMd && baseNoExt.toLowerCase() === targetNoExtLower)) {
        candidates.push({
          entry,
          rank: 2,
          exactCase: baseNameOf(entryPath) === target || (entryMd && baseNoExt === targetNoExt),
          sameFolder: parentDirOf(entryPath).toLowerCase() === sourceDir.toLowerCase(),
          sharedAncestor: commonPrefixDepth(parentDirOf(entryPath), sourceDir),
          depth: entryPath.split('/').length,
        });
      }
    }
  }

  // PA-193: Frontmatter alias fallback (Obsidian rules) when no file path/basename matches.
  if (candidates.length === 0 && !targetHasSlash && !targetHasExplicitNonMdExt && aliasesByPath) {
    for (const entry of files) {
      const noteAliases = aliasesByPath.get(entry.path);
      if (!noteAliases || noteAliases.length === 0) continue;
      for (const alias of noteAliases) {
        if (alias.toLowerCase() === targetLower || alias.toLowerCase() === targetNoExtLower) {
          candidates.push({
            entry,
            rank: 3,
            exactCase: alias === target || alias === targetNoExt,
            sameFolder: parentDirOf(entry.path).toLowerCase() === sourceDir.toLowerCase(),
            sharedAncestor: commonPrefixDepth(parentDirOf(entry.path), sourceDir),
            depth: entry.path.split('/').length,
          });
          break;
        }
      }
    }
  }

  if (candidates.length === 0) {
    return {
      resolved: false,
      target,
      heading: parsed.heading,
      blockRef: parsed.blockRef,
      displayText: defaultDisplay,
    };
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    // Prefer markdown files over non-markdown when target has no extension
    const aMd = isMarkdownPath(a.entry.path) ? 0 : 1;
    const bMd = isMarkdownPath(b.entry.path) ? 0 : 1;
    if (aMd !== bMd) return aMd - bMd;
    if (a.sameFolder !== b.sameFolder) return a.sameFolder ? -1 : 1;
    if (a.sharedAncestor !== b.sharedAncestor) return b.sharedAncestor - a.sharedAncestor;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.exactCase !== b.exactCase) return a.exactCase ? -1 : 1;
    return a.entry.path.localeCompare(b.entry.path);
  });

  const winner = candidates[0]!.entry;
  return {
    resolved: true,
    path: winner.path,
    isImage: isImagePath(winner.path),
    isMarkdown: isMarkdownPath(winner.path),
    heading: parsed.heading,
    blockRef: parsed.blockRef,
    displayText: defaultDisplay,
  };
}

/**
 * Resolves a relative Markdown link/image href (e.g. `./sub/note.md`, `../pic.png`)
 * against `sourcePath` inside the vault. Returns `null` for external URLs.
 */
export function resolveRelativeVaultHref(
  href: string,
  entries: readonly DocFileEntry[],
  sourcePath: string | null,
): { path: string; heading: string | null; isImage: boolean; isMarkdown: boolean } | null {
  const trimmed = href.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
    return null;
  }
  const hashIdx = trimmed.indexOf('#');
  const rawPath = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const heading = hashIdx >= 0 ? decodeURIComponentSafe(trimmed.slice(hashIdx + 1)) || null : null;

  if (!rawPath && heading && sourcePath) {
    return {
      path: sourcePath,
      heading,
      isImage: isImagePath(sourcePath),
      isMarkdown: isMarkdownPath(sourcePath),
    };
  }

  const decodedPath = decodeURIComponentSafe(rawPath);
  const baseParts = sourcePath && !decodedPath.startsWith('/') ? parentDirOf(sourcePath).split('/').filter(Boolean) : [];
  const segs = decodedPath.replace(/\\/g, '/').split('/');
  const resolved: string[] = [...baseParts];
  for (const seg of segs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  const candidate = resolved.join('/');
  if (!candidate) return null;

  const hit = resolveWikilinkTarget(candidate, entries, sourcePath);
  if (!hit.resolved) return null;
  return {
    path: hit.path,
    heading,
    isImage: hit.isImage,
    isMarkdown: hit.isMarkdown,
  };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Computes the vault-relative path for a brand-new note, honoring Obsidian's
 * `.obsidian/app.json` `newFileLocation` and `newFileFolderPath`.
 */
export function resolveNewNotePath(
  rawTitleOrPath: string,
  config: ObsidianVaultConfig,
  currentNotePath: string | null = null,
): string {
  const cleaned = normalizeCandidateTarget(rawTitleOrPath);
  if (!cleaned) return 'Untitled.md';
  const withExt = /\.(md|markdown)$/i.test(cleaned) ? cleaned : `${cleaned}.md`;

  // If the caller already specified a folder (e.g. `Projects/Plan`), respect it directly.
  if (withExt.includes('/')) return withExt;

  if (config.newFileLocation === 'current' && currentNotePath) {
    const dir = parentDirOf(currentNotePath);
    return dir ? `${dir}/${withExt}` : withExt;
  }
  if (config.newFileLocation === 'folder' && config.newFileFolderPath) {
    return `${config.newFileFolderPath}/${withExt}`;
  }
  return withExt;
}

/**
 * Computes the vault-relative target directory for uploading an attachment,
 * honoring Obsidian's `.obsidian/app.json` `attachmentFolderPath`.
 */
export function resolveAttachmentDir(
  config: ObsidianVaultConfig,
  currentNotePath: string | null = null,
): string {
  const setting = config.attachmentFolderPath;
  if (!setting || setting === '/') return '';
  const currentDir = currentNotePath ? parentDirOf(currentNotePath) : '';
  if (setting === '.') return currentDir;
  if (setting.startsWith('./')) {
    const sub = setting.slice(2);
    return currentDir ? `${currentDir}/${sub}` : sub;
  }
  return setting;
}
