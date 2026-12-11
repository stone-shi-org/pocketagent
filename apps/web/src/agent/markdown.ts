import { Marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import { renderArtifactImage, renderArtifactLink, type ArtifactResolver } from './artifact-refs.js';
import {
  renderSessionImage,
  renderSessionImageLink,
  type SessionImageResolver,
} from './session-image-refs.js';
import {
  createMathExtensions,
  createMathSlotCollector,
  hydrateMathSlots,
  withMathSlotCollector,
} from './math.js';
import { renderNoteMarkdownToHtml, type NoteRenderContext } from '../notes/note-markdown.js';

export type { NoteRenderContext } from '../notes/note-markdown.js';

/**
 * One configured `marked` per `(resolveArtifact, resolveSessionImage)` pair,
 * because artifact and local-image references need the page's host-scoped
 * resolver at render time and `marked`'s global options are shared by every
 * caller. The `(null, null)` instance still recognises references — so a
 * transcript with no file route (an approval sheet, etc.) shows the file name
 * as text rather than a broken `<img>` or a dead link.
 */
const artifactOnlyInstances = new WeakMap<ArtifactResolver, Marked>();
const sessionImageOnlyInstances = new WeakMap<SessionImageResolver, Marked>();
const combinedInstances = new WeakMap<ArtifactResolver, WeakMap<SessionImageResolver, Marked>>();
let plainInstance: Marked | null = null;

function buildMarked(
  resolveArtifact: ArtifactResolver | null,
  resolveSessionImage: SessionImageResolver | null,
): Marked {
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    extensions: createMathExtensions(),
    renderer: {
      image(token: Tokens.Image) {
        // Explicit `artifact:` refs always belong to the artifact renderer;
        // relative `artifacts/...` paths belong to it when an artifact resolver
        // is active (Pocket Agent chats) or no session image resolver exists.
        const preferArtifact =
          resolveArtifact !== null ||
          resolveSessionImage === null ||
          token.href.trim().toLowerCase().startsWith('artifact:');
        if (preferArtifact) {
          const artifactHtml = renderArtifactImage(token.href, token.text, resolveArtifact);
          if (artifactHtml !== null) return artifactHtml;
        }
        return renderSessionImage(token.href, token.text, resolveSessionImage) ?? false;
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens);
        const artifactHtml = renderArtifactLink(token.href, inner, resolveArtifact);
        if (artifactHtml !== null) return artifactHtml;
        return renderSessionImageLink(token.href, inner, resolveSessionImage) ?? false;
      },
    },
  });
  return instance;
}

function markedFor(
  resolveArtifact: ArtifactResolver | null,
  resolveSessionImage: SessionImageResolver | null,
): Marked {
  if (resolveArtifact && resolveSessionImage) {
    let inner = combinedInstances.get(resolveArtifact);
    let cached = inner?.get(resolveSessionImage);
    if (cached) return cached;
    cached = buildMarked(resolveArtifact, resolveSessionImage);
    if (!inner) {
      inner = new WeakMap();
      combinedInstances.set(resolveArtifact, inner);
    }
    inner.set(resolveSessionImage, cached);
    return cached;
  }
  if (resolveArtifact) {
    const cached = artifactOnlyInstances.get(resolveArtifact);
    if (cached) return cached;
    const created = buildMarked(resolveArtifact, null);
    artifactOnlyInstances.set(resolveArtifact, created);
    return created;
  }
  if (resolveSessionImage) {
    const cached = sessionImageOnlyInstances.get(resolveSessionImage);
    if (cached) return cached;
    const created = buildMarked(null, resolveSessionImage);
    sessionImageOnlyInstances.set(resolveSessionImage, created);
    return created;
  }
  if (!plainInstance) {
    plainInstance = buildMarked(null, null);
  }
  return plainInstance;
}

/** Markdown to HTML, unsanitized. Exported for tests; render with `renderMarkdown`. */
export function markdownToHtml(
  source: string,
  resolveArtifact: ArtifactResolver | null = null,
  noteContext: NoteRenderContext | null = null,
  resolveSessionImage: SessionImageResolver | null = null,
): string {
  if (noteContext) {
    return renderNoteMarkdownToHtml(source, noteContext, resolveArtifact);
  }
  return markedFor(resolveArtifact, resolveSessionImage).parse(source, { async: false });
}

/**
 * Render agent prose or vault notes to HTML.
 *
 * The output is untrusted content (model-generated or cloned from a git
 * repository), so it is always sanitized with DOMPurify before it reaches the
 * DOM. `ADD_ATTR: target` lets links open in a new tab; `data-note-*` and
 * `data-embed-path` carry wikilink/embed/tag targets for delegated click
 * handlers in Notes read mode.
 */
export function renderMarkdown(
  source: string,
  resolveArtifact: ArtifactResolver | null = null,
  noteContext: NoteRenderContext | null = null,
  resolveSessionImage: SessionImageResolver | null = null,
): string {
  const mathCollector = createMathSlotCollector();
  const html = withMathSlotCollector(mathCollector, () =>
    markdownToHtml(source, resolveArtifact, noteContext, resolveSessionImage),
  );
  const sanitized = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_ATTR: [
      'target',
      'rel',
      'loading',
      'id',
      'width',
      'data-note-path',
      'data-note-heading',
      'data-note-create',
      'data-note-tag',
      'data-embed-path',
      'data-math-slot',
      'data-source-line',
      'data-task-checked',
      'data-task-field',
      'data-task-value',
    ],
    FORBID_TAGS: ['style', 'form', 'input', 'button'],
    FORBID_ATTR: ['style', 'onerror', 'onload'],
  });
  return hydrateMathSlots(sanitized, mathCollector);
}

/** Plain-text preview for notifications and list rows. */
export function toPlainText(source: string, max = 140): string {
  const text = source
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/[*_`#>]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
