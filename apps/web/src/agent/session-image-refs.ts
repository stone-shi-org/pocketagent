/**
 * Local filesystem image references in a coding session's reply.
 *
 * Coding agents (notably Antigravity CLI / `agy`, which saves rendered mockups
 * and screenshots into `~/.gemini/antigravity-cli/brain/<conversationId>/`, and
 * agents writing PNG/SVGs inside the repo `cwd`) embed pictures with raw
 * filesystem paths (`![caption](/home/.../shot.png)`, `![caption](./out.png)`)
 * and companion `file://` links (`[shot.png](file:///home/.../shot.png)`).
 *
 * Left untouched:
 *  - `<img src="/home/...">` resolves against the Hub/server HTTP origin and
 *    hits the SPA fallback (`index.html`), rendering a broken image.
 *  - `<a href="file://...">` has its `href` stripped by DOMPurify.
 *
 * When a session/conversation page supplies a `SessionImageResolver`, this
 * module rewrites local image embeds and `file://` / absolute image links to
 * the host-scoped `/api/sessions/:id/file` (or `/api/conversations/:id/file`)
 * route, where the server re-checks `fs.realpath` containment and image type.
 */

import { isInlineImageArtifact } from './artifact-refs.js';

/** Turns a local image path (absolute or cwd-relative) into a host-scoped URL. */
export type SessionImageResolver = (filePath: string) => string | null;

const FILE_SCHEME_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export interface ParsedLocalImageRef {
  path: string;
  fromFileUrl: boolean;
}

/**
 * Extract a local image path from a Markdown href, or `null` if the href is
 * not a local image reference (e.g. `https://...`, `data:...`, `artifact:...`,
 * an already-routed `/api/...` or `/h/...` URL, or a non-image file like
 * `styles.css`). Returns `{ invalid: true }` when an image path is malformed
 * or attempts `..` traversal so the browser renders text instead of requesting
 * a broken URL.
 */
export function parseLocalImageRef(
  href: string,
): ParsedLocalImageRef | { invalid: true } | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null;

  let rawPath: string;
  let fromFileUrl = false;
  const fileMatch = FILE_SCHEME_RE.exec(trimmed);
  if (fileMatch) {
    rawPath = fileMatch[1]!;
    fromFileUrl = true;
  } else if (trimmed.toLowerCase().startsWith('file:')) {
    // Non-local or malformed `file:` URL (e.g. `file://other-host/a.png`).
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? '';
    return isInlineImageArtifact(withoutQuery) ? { invalid: true } : null;
  } else if (ANY_SCHEME_RE.test(trimmed)) {
    return null;
  } else {
    rawPath = trimmed;
  }

  const stripped = rawPath.split(/[?#]/, 1)[0] ?? '';
  if (!stripped) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    return isInlineImageArtifact(stripped) ? { invalid: true } : null;
  }

  if (!isInlineImageArtifact(decoded)) return null;

  // Already a PocketAgent HTTP route (standalone or Hub-prefixed); leave as-is.
  if (!fromFileUrl && (decoded.startsWith('/api/') || decoded.startsWith('/h/'))) {
    return null;
  }

  if (
    decoded.length > 2048 ||
    decoded.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(decoded)
  ) {
    return { invalid: true };
  }

  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { invalid: true };
  }

  return { path: decoded, fromFileUrl };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function basename(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function unresolved(filePath: string, label: string): string {
  const shown = label && label !== filePath && label !== basename(filePath)
    ? `${escapeHtml(label)} `
    : '';
  return `<span class="artifact-ref-missing" title="Image not available here">${shown}<code>${escapeHtml(basename(filePath) || filePath)}</code></span>`;
}

function openLink(url: string, inner: string, className: string): string {
  return `<a class="${className}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
}

/**
 * HTML for `![alt](href)` when `href` points at a local image path, else `null`
 * (render via marked's default image renderer).
 */
export function renderSessionImage(
  href: string,
  alt: string,
  resolve: SessionImageResolver | null,
): string | null {
  const ref = parseLocalImageRef(href);
  if (!ref) return null;
  if ('invalid' in ref) return unresolved(href, alt);
  const url = resolve?.(ref.path) ?? null;
  if (!url) return unresolved(ref.path, alt);
  const name = basename(ref.path) || ref.path;
  const img = `<img class="artifact-image" src="${escapeHtml(url)}" alt="${escapeHtml(alt || name)}" loading="lazy">`;
  return (
    `<span class="artifact-figure">${openLink(url, img, 'artifact-image-link')}` +
    `${openLink(url, escapeHtml(name), 'artifact-link')}</span>`
  );
}

/**
 * HTML for `[label](href)` when `href` is a `file://` URL or absolute local
 * path pointing at an image and a session resolver is active, else `null`.
 */
export function renderSessionImageLink(
  href: string,
  innerHtml: string,
  resolve: SessionImageResolver | null,
): string | null {
  if (!resolve) return null;
  const ref = parseLocalImageRef(href);
  if (!ref || 'invalid' in ref) return null;
  if (!ref.fromFileUrl && !ref.path.startsWith('/')) return null;
  const url = resolve(ref.path);
  if (!url) return null;
  return openLink(url, innerHtml, 'artifact-link');
}
