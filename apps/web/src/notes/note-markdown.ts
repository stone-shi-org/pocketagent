import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from 'marked';
import {
  extractTaskBodyMetaSpans,
  formatTaskMetaPill,
  hasExcalidrawFrontmatter,
  isCanvasPath,
  isExcalidrawPath,
  parseCanvasDocument,
  parseExcalidrawDocument,
  stripCanvasExtension,
  type DocFileEntry,
  type TaskMetaField,
} from '@pocketagent/protocol';
import { renderArtifactImage, renderArtifactLink, type ArtifactResolver } from '../agent/artifact-refs.js';
import { createMathExtensions } from '../agent/math.js';
import { renderCanvasStaticSvgDataUrl } from './canvas-svg.js';
import { highlightCodeToHtml } from './code-highlight.js';
import {
  renderExcalidrawStaticSvgDataUrl,
  stripExcalidrawExtension,
} from './excalidraw-svg.js';
import { parseFrontmatter } from './frontmatter.js';
import {
  baseNameOf,
  headingSlug,
  parseWikilinkInner,
  resolveRelativeVaultHref,
  resolveWikilinkTarget,
  stripMarkdownExtension,
} from './wikilink-resolver.js';

/**
 * PA-188 (Notes 1): Obsidian-compatible Markdown extensions for `renderMarkdown`.
 *
 * Implemented as `marked` inline extensions and renderer hooks so fenced code
 * blocks and inline code spans are never mangled, and every byte of HTML
 * continues to flow through DOMPurify in `agent/markdown.ts`.
 */

export interface NoteRenderContext {
  entries: readonly DocFileEntry[];
  sourcePath: string | null;
  /** Returns an inline-download URL for a vault-relative file path. */
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  /** Pre-fetched markdown content keyed by vault-relative path for `![[note]]` embeds. */
  embeddedNotes?: ReadonlyMap<string, string>;
  /** PA-193: Frontmatter aliases keyed by vault-relative path for alias wikilink resolution. */
  aliasesByPath?: ReadonlyMap<string, readonly string[]>;
  /** Internal cycle guard for nested transclusions. */
  visitedPaths?: ReadonlySet<string>;
  /** Internal nesting depth (capped at MAX_EMBED_DEPTH). */
  depth?: number;
  /**
   * PA-256: 1-based line number in the full source document where the rendered
   * markdown slice begins (e.g. `1` when there is no frontmatter, or the line
   * after closing `---`). When provided at `depth === 0`, block elements emit
   * `data-source-line="<line>"` so Read ↔ Edit mode switches map cleanly.
   */
  sourceLineOffset?: number;
}

interface SourceLineTokenMeta {
  __sourceLine?: number;
}

function countLineFeeds(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function sourceLineAttr(token: unknown): string {
  const ln = (token as SourceLineTokenMeta | null)?.__sourceLine;
  return typeof ln === 'number' && ln >= 1 ? ` data-source-line="${ln}"` : '';
}

/**
 * PA-256: Walks a `marked` block token tree and stamps each block token
 * (headings, paragraphs, list items, blockquotes, fenced code, tables, hr,
 * display math) with its 1-based source line number (`__sourceLine`).
 */
export function annotateMarkedBlockSourceLines(tokens: readonly Token[], startLine: number): void {
  let line = Math.max(1, Math.floor(startLine));
  for (const token of tokens) {
    const raw = typeof token.raw === 'string' ? token.raw : '';
    if (token.type !== 'space' && token.type !== 'def') {
      (token as Token & SourceLineTokenMeta).__sourceLine = line;
    }
    if (token.type === 'list') {
      const listTok = token as Tokens.List;
      let itemLine = line;
      for (const item of listTok.items) {
        (item as Tokens.ListItem & SourceLineTokenMeta).__sourceLine = itemLine;
        if (Array.isArray(item.tokens) && item.tokens.length > 0) {
          annotateMarkedBlockSourceLines(item.tokens, itemLine);
        }
        itemLine += countLineFeeds(typeof item.raw === 'string' ? item.raw : '');
      }
    } else if (token.type === 'blockquote') {
      const quoteTok = token as Tokens.Blockquote;
      if (Array.isArray(quoteTok.tokens) && quoteTok.tokens.length > 0) {
        annotateMarkedBlockSourceLines(quoteTok.tokens, line);
      }
    }
    line += countLineFeeds(raw);
  }
}

const MAX_EMBED_DEPTH = 3;

const EMPTY_TASK_CHECKBOX_RE = /^\[([ xX])\][ \t]*$/;

function renderTaskCheckboxHtml(checked: boolean): string {
  const checkedAttr = checked ? 'true' : 'false';
  const label = checked ? 'Completed task' : 'Incomplete task';
  return `<span class="note-task-checkbox${checked ? ' is-checked' : ''}" role="checkbox" aria-checked="${checkedAttr}" aria-label="${label}"></span>`;
}

function renderTaskMetaPillHtml(field: TaskMetaField, value: string): string {
  const pill = formatTaskMetaPill(field, value);
  return `<span class="note-task-pill note-task-pill--${escapeHtml(pill.classModifier)}" data-task-field="${escapeHtml(field)}" data-task-value="${escapeHtml(value)}" title="${escapeHtml(pill.title)}">${escapeHtml(pill.label)}</span>`;
}

function transformInlineTaskMetaTokens(tokens: readonly Token[]): Token[] {
  const out: Token[] = [];
  for (const tok of tokens) {
    if (
      tok.type === 'paragraph' ||
      tok.type === 'strong' ||
      tok.type === 'em' ||
      tok.type === 'del' ||
      (tok.type === 'text' && Array.isArray((tok as Tokens.Text).tokens))
    ) {
      const container = tok as Tokens.Generic & { tokens?: Token[] };
      if (Array.isArray(container.tokens)) {
        out.push({
          ...tok,
          tokens: transformInlineTaskMetaTokens(container.tokens),
        });
        continue;
      }
    }

    if (tok.type === 'text' && !Array.isArray((tok as Tokens.Text).tokens)) {
      const textTok = tok as Tokens.Text;
      const raw = typeof textTok.raw === 'string' ? textTok.raw : textTok.text;
      const spans = extractTaskBodyMetaSpans(raw);
      if (spans.length === 0) {
        out.push(tok);
        continue;
      }
      let cursor = 0;
      for (const span of spans) {
        if (span.start > cursor) {
          const slice = raw.slice(cursor, span.start);
          out.push({
            type: 'text',
            raw: slice,
            text: slice,
            escaped: textTok.escaped,
          });
        }
        const htmlTok: Tokens.HTML = {
          type: 'html',
          raw: raw.slice(span.start, span.end),
          text: renderTaskMetaPillHtml(span.field, span.value),
          block: false,
          pre: false,
        };
        out.push(htmlTok);
        cursor = span.end;
      }
      if (cursor < raw.length) {
        const tail = raw.slice(cursor);
        out.push({
          type: 'text',
          raw: tail,
          text: tail,
          escaped: textTok.escaped,
        });
      }
      continue;
    }

    // Leave codespan, link, image, html, wikilinks, tags, nested lists, blockquotes untouched.
    out.push(tok);
  }
  return out;
}

function prepareTaskListItem(token: Tokens.ListItem): {
  isTask: boolean;
  checked: boolean;
  tokens: Token[];
} {
  if (token.task) {
    return {
      isTask: true,
      checked: Boolean(token.checked),
      tokens: transformInlineTaskMetaTokens(token.tokens),
    };
  }

  // `marked` parses an empty `- [ ]` or `- [x]` (no trailing text) as a plain list item.
  const first = token.tokens[0];
  if (first && (first.type === 'text' || first.type === 'paragraph')) {
    const firstText = (first as Tokens.Text | Tokens.Paragraph).text ?? '';
    const m = EMPTY_TASK_CHECKBOX_RE.exec(firstText);
    if (m) {
      const checked = m[1] === 'x' || m[1] === 'X';
      const syntheticCheckbox: Tokens.Checkbox = {
        type: 'checkbox',
        raw: first.raw,
        checked,
      };
      const nextTokens: Token[] =
        first.type === 'paragraph'
          ? [{ ...first, tokens: [syntheticCheckbox] } as Tokens.Paragraph, ...token.tokens.slice(1)]
          : [syntheticCheckbox, ...token.tokens.slice(1)];
      return {
        isTask: true,
        checked,
        tokens: nextTokens,
      };
    }
  }

  return { isTask: false, checked: false, tokens: token.tokens };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseEmbedWidth(alias: string | null): number | null {
  if (!alias) return null;
  const m = /^(\d+)(?:x\d+)?$/.exec(alias.trim());
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 16 || n > 4096) return null;
  return n;
}

/**
 * Extracts a heading section from a markdown body (used by `![[note#Heading]]`
 * embeds). Matches ATX headings by exact case-insensitive title or heading slug.
 */
export function extractHeadingSection(body: string, heading: string): string | null {
  const targetLower = heading.trim().toLowerCase();
  const targetSlug = headingSlug(heading);
  const lines = body.split(/\r?\n/);
  let startIdx = -1;
  let startLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]!);
    if (!m) continue;
    const level = m[1]!.length;
    const title = m[2]!.trim();
    if (startIdx === -1) {
      if (title.toLowerCase() === targetLower || headingSlug(title) === targetSlug) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(startIdx, i).join('\n');
    }
  }

  if (startIdx === -1) return null;
  return lines.slice(startIdx).join('\n');
}

/**
 * Renders a clickable, sanitized static SVG preview card for an embedded
 * Excalidraw drawing (`.excalidraw.md` or `.excalidraw`). Always displays via
 * `<img src="data:image/svg+xml;charset=utf-8,..." />` so untrusted SVG markup
 * is never injected directly into the DOM and `APP_CSP` (`img-src 'self' data:`)
 * is respected.
 */
function renderExcalidrawEmbedHtml(
  resolvedPath: string,
  title: string,
  width: number | null,
  embeddedRaw: string | undefined,
): string {
  const escapedPath = escapeHtml(resolvedPath);
  const escapedTitle = escapeHtml(title);
  const widthAttr = width !== null ? ` width="${width}"` : '';

  let bodyHtml: string;
  if (embeddedRaw === undefined) {
    bodyHtml = `<div class="note-embed-muted">Loading drawing preview…</div>`;
  } else {
    const parsed = parseExcalidrawDocument(embeddedRaw, { filePath: resolvedPath });
    if (!parsed.ok) {
      bodyHtml = `<div class="note-embed-muted">Could not preview drawing (${escapeHtml(parsed.error)}). Click to open.</div>`;
    } else {
      const dataUrl = renderExcalidrawStaticSvgDataUrl(parsed.scene);
      bodyHtml = dataUrl
        ? `<a href="#" class="note-embed-excalidraw-link" data-note-path="${escapedPath}" title="Open drawing: ${escapedTitle}"><img class="note-embed-excalidraw-img" src="${escapeHtml(dataUrl)}" alt="${escapedTitle}" loading="lazy"${widthAttr} /></a>`
        : `<div class="note-embed-muted">Empty drawing. Click to open.</div>`;
    }
  }

  return (
    `<figure class="note-embed note-embed-excalidraw" data-embed-path="${escapedPath}">` +
    `<figcaption class="note-embed-head">` +
    `<a href="#" class="note-wikilink" data-note-path="${escapedPath}">${escapedTitle}</a>` +
    `</figcaption>` +
    `<div class="note-embed-excalidraw-body">${bodyHtml}</div>` +
    `</figure>`
  );
}

/**
 * PA-210 (Notes v2 8): Renders a clickable, sanitized static SVG preview card
 * for an embedded JSON Canvas file (`![[x.canvas]]` or `![alt](x.canvas)`).
 */
function renderCanvasEmbedHtml(
  resolvedPath: string,
  title: string,
  width: number | null,
  embeddedRaw: string | undefined,
): string {
  const escapedPath = escapeHtml(resolvedPath);
  const escapedTitle = escapeHtml(title);
  const widthAttr = width !== null ? ` width="${width}"` : '';

  let bodyHtml: string;
  if (embeddedRaw === undefined) {
    bodyHtml = `<div class="note-embed-muted">Loading canvas preview…</div>`;
  } else {
    const parsed = parseCanvasDocument(embeddedRaw);
    if (!parsed.ok) {
      bodyHtml = `<div class="note-embed-muted">Could not preview canvas (${escapeHtml(parsed.error)}). Click to open.</div>`;
    } else {
      const dataUrl = renderCanvasStaticSvgDataUrl(parsed.document);
      bodyHtml = dataUrl
        ? `<a href="#" class="note-embed-canvas-link" data-note-path="${escapedPath}" title="Open canvas: ${escapedTitle}"><img class="note-embed-canvas-img" src="${escapeHtml(dataUrl)}" alt="${escapedTitle}" loading="lazy"${widthAttr} /></a>`
        : `<div class="note-embed-muted">Empty canvas. Click to open.</div>`;
    }
  }

  return (
    `<figure class="note-embed note-embed-canvas" data-embed-path="${escapedPath}">` +
    `<figcaption class="note-embed-head">` +
    `<a href="#" class="note-wikilink" data-note-path="${escapedPath}">${escapedTitle}</a>` +
    `</figcaption>` +
    `<div class="note-embed-canvas-body">${bodyHtml}</div>` +
    `</figure>`
  );
}

/**
 * Finds all vault-relative paths of markdown notes and Excalidraw drawings
 * referenced via `![[...]]` or Markdown `![alt](path)` embeds in `source`
 * (skipping fenced code blocks and inline code spans).
 */
export function extractEmbeddedNotePaths(
  source: string,
  entries: readonly DocFileEntry[],
  sourcePath: string | null,
): string[] {
  const { body } = parseFrontmatter(source);
  // Strip fenced code blocks and inline code spans before scanning for embeds.
  const stripped = body
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]+`/g, '');

  const found = new Set<string>();
  const wikiRe = /!\[\[([^[\]\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiRe.exec(stripped)) !== null) {
    const inner = match[1]!;
    const resolved = resolveWikilinkTarget(inner, entries, sourcePath);
    if (
      resolved.resolved &&
      (resolved.isMarkdown || isExcalidrawPath(resolved.path) || isCanvasPath(resolved.path)) &&
      resolved.path !== sourcePath
    ) {
      found.add(resolved.path);
    }
  }

  // Also detect standard Markdown embeds pointing at Excalidraw or JSON Canvas files.
  const mdImgRe = /!\[[^\]\n]*\]\(([^)\n]+)\)/g;
  while ((match = mdImgRe.exec(stripped)) !== null) {
    const href = match[1]!;
    const rel = resolveRelativeVaultHref(href, entries, sourcePath);
    if (rel && (isExcalidrawPath(rel.path) || isCanvasPath(rel.path)) && rel.path !== sourcePath) {
      found.add(rel.path);
    }
  }
  return Array.from(found);
}

interface ObsidianEmbedToken extends Tokens.Generic {
  type: 'obsidianEmbed';
  raw: string;
  inner: string;
}

interface ObsidianWikilinkToken extends Tokens.Generic {
  type: 'obsidianWikilink';
  raw: string;
  inner: string;
}

interface ObsidianTagToken extends Tokens.Generic {
  type: 'obsidianTag';
  raw: string;
  leading: string;
  tag: string;
}

/**
 * Builds a configured `Marked` instance with Obsidian wikilink, embed, `#tag`,
 * heading-id, and relative-link extensions.
 */
export function createNoteMarked(
  ctx: NoteRenderContext,
  resolveArtifact: ArtifactResolver | null = null,
): Marked {
  const depth = ctx.depth ?? 0;
  const visited = new Set<string>(ctx.visitedPaths ?? []);
  if (ctx.sourcePath) visited.add(ctx.sourcePath);

  const obsidianEmbed: TokenizerAndRendererExtension = {
    name: 'obsidianEmbed',
    level: 'inline',
    start(src) {
      const idx = src.indexOf('![[');
      return idx >= 0 ? idx : undefined;
    },
    tokenizer(src): ObsidianEmbedToken | undefined {
      const m = /^!\[\[([^[\]\n]+)\]\]/.exec(src);
      if (!m?.[1]) return undefined;
      return {
        type: 'obsidianEmbed',
        raw: m[0],
        inner: m[1],
      };
    },
    renderer(token) {
      const { inner } = token as ObsidianEmbedToken;
      const parsed = parseWikilinkInner(inner);
      const resolved = resolveWikilinkTarget(inner, ctx.entries, ctx.sourcePath, ctx.aliasesByPath);

      if (!resolved.resolved) {
        const target = parsed.targetPath || inner;
        return `<a href="#" class="note-wikilink note-wikilink-unresolved note-embed-missing" data-note-create="${escapeHtml(target)}" title="Create note: ${escapeHtml(target)}">${escapeHtml(resolved.displayText)}</a>`;
      }

      if (resolved.isImage) {
        const url = ctx.resolveDownloadUrl(resolved.path, true);
        const width = parseEmbedWidth(parsed.alias);
        const alt = width !== null ? baseNameOf(resolved.path) : (parsed.alias ?? baseNameOf(resolved.path));
        const widthAttr = width !== null ? ` width="${width}"` : '';
        const isInlineSticker =
          resolved.path.startsWith('Assets/clipart/') ||
          (width !== null && width <= 96 && resolved.path.toLowerCase().endsWith('.svg'));
        if (isInlineSticker) {
          return `<span class="note-embed note-embed-inline-sticker"><img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" loading="lazy"${widthAttr} /></span>`;
        }
        return `<figure class="note-embed note-embed-image"><img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" loading="lazy"${widthAttr} /></figure>`;
      }

      const embeddedRawForCheck = ctx.embeddedNotes?.get(resolved.path);
      if (
        isExcalidrawPath(resolved.path) ||
        (embeddedRawForCheck !== undefined && hasExcalidrawFrontmatter(embeddedRawForCheck))
      ) {
        const width = parseEmbedWidth(parsed.alias);
        const title =
          width !== null
            ? stripExcalidrawExtension(baseNameOf(resolved.path))
            : (parsed.alias ?? stripExcalidrawExtension(baseNameOf(resolved.path)));
        return renderExcalidrawEmbedHtml(resolved.path, title, width, embeddedRawForCheck);
      }

      if (isCanvasPath(resolved.path)) {
        const width = parseEmbedWidth(parsed.alias);
        const title =
          width !== null
            ? stripCanvasExtension(baseNameOf(resolved.path))
            : (parsed.alias ?? stripCanvasExtension(baseNameOf(resolved.path)));
        return renderCanvasEmbedHtml(resolved.path, title, width, embeddedRawForCheck);
      }

      if (resolved.isMarkdown) {
        const title = parsed.alias ?? stripMarkdownExtension(baseNameOf(resolved.path));
        const headingAttr = resolved.heading ? ` data-note-heading="${escapeHtml(resolved.heading)}"` : '';
        const headingLabel = resolved.heading ? ` › ${escapeHtml(resolved.heading)}` : '';

        if (depth >= MAX_EMBED_DEPTH || visited.has(resolved.path)) {
          return (
            `<div class="note-embed note-embed-note" data-embed-path="${escapeHtml(resolved.path)}">` +
            `<div class="note-embed-head"><a href="#" class="note-wikilink" data-note-path="${escapeHtml(resolved.path)}"${headingAttr}>${escapeHtml(title)}${headingLabel}</a></div>` +
            `<div class="note-embed-body note-embed-muted">Nested embed skipped (maximum depth or cycle reached).</div>` +
            `</div>`
          );
        }

        const embeddedRaw = ctx.embeddedNotes?.get(resolved.path);
        let bodyHtml: string;
        if (embeddedRaw === undefined) {
          bodyHtml = `<div class="note-embed-muted">Loading embedded note…</div>`;
        } else {
          const { body: embeddedBody } = parseFrontmatter(embeddedRaw);
          const snippet = resolved.heading
            ? (extractHeadingSection(embeddedBody, resolved.heading) ?? embeddedBody)
            : embeddedBody;
          const childVisited = new Set(visited);
          childVisited.add(resolved.path);
          const { sourceLineOffset: _omitSourceLineOffset, ...childBaseCtx } = ctx;
          const childMarked = createNoteMarked(
            {
              ...childBaseCtx,
              sourcePath: resolved.path,
              visitedPaths: childVisited,
              depth: depth + 1,
            },
            resolveArtifact,
          );
          bodyHtml = childMarked.parse(snippet, { async: false });
        }

        return (
          `<div class="note-embed note-embed-note" data-embed-path="${escapeHtml(resolved.path)}">` +
          `<div class="note-embed-head"><a href="#" class="note-wikilink" data-note-path="${escapeHtml(resolved.path)}"${headingAttr}>${escapeHtml(title)}${headingLabel}</a></div>` +
          `<div class="note-embed-body">${bodyHtml}</div>` +
          `</div>`
        );
      }

      // Non-image, non-markdown attachment (e.g. PDF)
      const url = ctx.resolveDownloadUrl(resolved.path, true);
      const label = parsed.alias ?? baseNameOf(resolved.path);
      return `<a class="note-embed-file" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    },
  };

  const obsidianWikilink: TokenizerAndRendererExtension = {
    name: 'obsidianWikilink',
    level: 'inline',
    start(src) {
      let from = 0;
      while (from < src.length) {
        const idx = src.indexOf('[[', from);
        if (idx === -1) return undefined;
        // Skip `![[` embeds (handled by `obsidianEmbed`).
        if (idx > 0 && src[idx - 1] === '!') {
          from = idx + 2;
          continue;
        }
        return idx;
      }
      return undefined;
    },
    tokenizer(src): ObsidianWikilinkToken | undefined {
      const m = /^\[\[([^[\]\n]+)\]\]/.exec(src);
      if (!m?.[1]) return undefined;
      return {
        type: 'obsidianWikilink',
        raw: m[0],
        inner: m[1],
      };
    },
    renderer(token) {
      const { inner } = token as ObsidianWikilinkToken;
      const parsed = parseWikilinkInner(inner);
      const resolved = resolveWikilinkTarget(inner, ctx.entries, ctx.sourcePath, ctx.aliasesByPath);

      if (resolved.resolved) {
        const headingAttr = resolved.heading ? ` data-note-heading="${escapeHtml(resolved.heading)}"` : '';
        return `<a href="#" class="note-wikilink" data-note-path="${escapeHtml(resolved.path)}"${headingAttr}>${escapeHtml(resolved.displayText)}</a>`;
      }

      const target = parsed.targetPath || inner;
      return `<a href="#" class="note-wikilink note-wikilink-unresolved" data-note-create="${escapeHtml(target)}" title="Create note: ${escapeHtml(target)}">${escapeHtml(resolved.displayText)}</a>`;
    },
  };

  // Match `#tag` or `#nested/tag` at start-of-string or preceded by horizontal whitespace.
  // Excludes pure numbers (`#123`) and URL fragments (`https://a.b#c`).
  const TAG_RE = /^([ \t]*)#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/u;
  const HAS_NON_DIGIT = /[^\d]/;

  const obsidianTag: TokenizerAndRendererExtension = {
    name: 'obsidianTag',
    level: 'inline',
    start(src) {
      const re = /(?:^|[ \t]+)#(?=[\p{L}\p{N}_-])/gu;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        const tail = src.slice(m.index);
        const full = TAG_RE.exec(tail);
        if (full?.[2] && HAS_NON_DIGIT.test(full[2])) {
          return m.index;
        }
      }
      return undefined;
    },
    tokenizer(src): ObsidianTagToken | undefined {
      const m = TAG_RE.exec(src);
      if (!m?.[2] || !HAS_NON_DIGIT.test(m[2])) return undefined;
      return {
        type: 'obsidianTag',
        raw: m[0],
        leading: m[1] ?? '',
        tag: m[2],
      };
    },
    renderer(token) {
      const { leading, tag } = token as ObsidianTagToken;
      return `${leading}<span class="note-tag" data-note-tag="${escapeHtml(tag)}">#${escapeHtml(tag)}</span>`;
    },
  };

  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    extensions: [...createMathExtensions(), obsidianEmbed, obsidianWikilink, obsidianTag],
    renderer: {
      code(token: Tokens.Code) {
        const lang = (token.lang ?? '').trim().split(/\s+/)[0] ?? '';
        const lineAttr = sourceLineAttr(token);
        // Preserve raw `<pre><code class="language-mermaid">` for `useMermaidHydration`.
        if (lang.toLowerCase() === 'mermaid') {
          if (!lineAttr) return false;
          const normalized = token.text.replace(/\n$/, '') + '\n';
          return `<pre${lineAttr}><code class="language-mermaid">${escapeHtml(normalized)}</code></pre>\n`;
        }
        const classAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
        const highlighted = highlightCodeToHtml(token.text, lang);
        return `<pre${lineAttr}><code${classAttr}>${highlighted}</code></pre>\n`;
      },
      heading(token: Tokens.Heading) {
        const inner = this.parser.parseInline(token.tokens);
        const slug = headingSlug(token.text);
        return `<h${token.depth} id="${escapeHtml(slug)}"${sourceLineAttr(token)}>${inner}</h${token.depth}>\n`;
      },
      paragraph(token: Tokens.Paragraph) {
        const lineAttr = sourceLineAttr(token);
        if (!lineAttr) return false;
        return `<p${lineAttr}>${this.parser.parseInline(token.tokens)}</p>\n`;
      },
      checkbox(token: Tokens.Checkbox) {
        return renderTaskCheckboxHtml(Boolean(token.checked));
      },
      listitem(token: Tokens.ListItem) {
        const lineAttr = sourceLineAttr(token);
        const prepared = prepareTaskListItem(token);
        if (prepared.isTask) {
          const checkedClass = prepared.checked ? ' is-checked' : '';
          const checkedAttr = prepared.checked ? 'true' : 'false';
          return `<li class="note-task-list-item${checkedClass}" data-task-checked="${checkedAttr}"${lineAttr}>${this.parser.parse(prepared.tokens)}</li>\n`;
        }
        if (!lineAttr) return false;
        return `<li${lineAttr}>${this.parser.parse(token.tokens)}</li>\n`;
      },
      blockquote(token: Tokens.Blockquote) {
        const lineAttr = sourceLineAttr(token);
        if (!lineAttr) return false;
        return `<blockquote${lineAttr}>\n${this.parser.parse(token.tokens)}</blockquote>\n`;
      },
      hr(token: Tokens.Hr) {
        const lineAttr = sourceLineAttr(token);
        if (!lineAttr) return false;
        return `<hr${lineAttr}>\n`;
      },
      table(token: Tokens.Table) {
        const lineAttr = sourceLineAttr(token);
        if (!lineAttr) return false;
        const baseLine = (token as Tokens.Table & SourceLineTokenMeta).__sourceLine;
        let headerCells = '';
        for (const cell of token.header) {
          headerCells += this.tablecell(cell);
        }
        const header = this.tablerow({ text: headerCells });
        let body = '';
        for (let r = 0; r < token.rows.length; r++) {
          const row = token.rows[r]!;
          let rowCells = '';
          for (const cell of row) {
            rowCells += this.tablecell(cell);
          }
          const rowLineAttr = typeof baseLine === 'number' ? ` data-source-line="${baseLine + 2 + r}"` : '';
          body += `<tr${rowLineAttr}>\n${rowCells}</tr>\n`;
        }
        const bodyHtml = body ? `<tbody>${body}</tbody>` : '';
        return `<table${lineAttr}>\n<thead>\n${header}</thead>\n${bodyHtml}</table>\n`;
      },
      image(token: Tokens.Image) {
        const artifact = renderArtifactImage(token.href, token.text, resolveArtifact);
        if (artifact) return artifact;
        const rel = resolveRelativeVaultHref(token.href, ctx.entries, ctx.sourcePath);
        if (rel) {
          if (isExcalidrawPath(rel.path)) {
            const title = token.text.trim() || stripExcalidrawExtension(baseNameOf(rel.path));
            return renderExcalidrawEmbedHtml(rel.path, title, null, ctx.embeddedNotes?.get(rel.path));
          }
          if (isCanvasPath(rel.path)) {
            const title = token.text.trim() || stripCanvasExtension(baseNameOf(rel.path));
            return renderCanvasEmbedHtml(rel.path, title, null, ctx.embeddedNotes?.get(rel.path));
          }
          const url = ctx.resolveDownloadUrl(rel.path, true);
          return `<img src="${escapeHtml(url)}" alt="${escapeHtml(token.text)}" loading="lazy" />`;
        }
        return false;
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens);
        const artifact = renderArtifactLink(token.href, inner, resolveArtifact);
        if (artifact) return artifact;
        const rel = resolveRelativeVaultHref(token.href, ctx.entries, ctx.sourcePath);
        if (rel) {
          const headingAttr = rel.heading ? ` data-note-heading="${escapeHtml(rel.heading)}"` : '';
          return `<a href="#" class="note-wikilink" data-note-path="${escapeHtml(rel.path)}"${headingAttr}>${inner}</a>`;
        }
        // Unresolved relative `.md` link renders as a create-note link too
        const href = token.href.trim();
        if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//') && !href.startsWith('#')) {
          const clean = href.split('#')[0] ?? href;
          if (/\.md$/i.test(clean)) {
            let decoded = clean;
            try {
              decoded = decodeURIComponent(clean);
            } catch {
              // keep raw
            }
            return `<a href="#" class="note-wikilink note-wikilink-unresolved" data-note-create="${escapeHtml(decoded)}" title="Create note: ${escapeHtml(decoded)}">${inner}</a>`;
          }
        }
        return false;
      },
    },
  });

  return instance;
}

/**
 * Renders a note's markdown to HTML using `createNoteMarked`, annotating block
 * tokens with 1-based `data-source-line` attributes when `ctx.sourceLineOffset`
 * is specified at top-level (`depth === 0`).
 */
export function renderNoteMarkdownToHtml(
  source: string,
  ctx: NoteRenderContext,
  resolveArtifact: ArtifactResolver | null = null,
): string {
  const instance = createNoteMarked(ctx, resolveArtifact);
  if (typeof ctx.sourceLineOffset === 'number' && (ctx.depth ?? 0) === 0) {
    const tokens = instance.lexer(source);
    annotateMarkedBlockSourceLines(tokens, ctx.sourceLineOffset);
    return instance.parser(tokens);
  }
  return instance.parse(source, { async: false });
}
