import { Marked, type Tokens } from 'marked';
import DOMPurify from 'dompurify';
import { renderArtifactImage, renderArtifactLink, type ArtifactResolver } from './artifact-refs.js';
import {
  createMathExtensions,
  createMathSlotCollector,
  hydrateMathSlots,
  withMathSlotCollector,
} from './math.js';
import { createNoteMarked, type NoteRenderContext } from '../notes/note-markdown.js';

export type { NoteRenderContext } from '../notes/note-markdown.js';

/**
 * One configured `marked` per resolver, because `artifact:` references need
 * the page's resolver at render time and `marked`'s global options are shared
 * by every caller. The `null` instance still recognises a reference — so a
 * transcript with no artifact route (a coding session, an approval sheet)
 * shows the file name as text rather than a link that goes nowhere.
 */
const instances = new WeakMap<ArtifactResolver, Marked>();
let plainInstance: Marked | null = null;

function markedFor(resolve: ArtifactResolver | null): Marked {
  if (resolve) {
    const cached = instances.get(resolve);
    if (cached) return cached;
  } else if (plainInstance) {
    return plainInstance;
  }
  const instance = new Marked({ gfm: true, breaks: true });
  instance.use({
    extensions: createMathExtensions(),
    renderer: {
      image(token: Tokens.Image) {
        return renderArtifactImage(token.href, token.text, resolve) ?? false;
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens);
        return renderArtifactLink(token.href, inner, resolve) ?? false;
      },
    },
  });
  if (resolve) instances.set(resolve, instance);
  else plainInstance = instance;
  return instance;
}

/** Markdown to HTML, unsanitized. Exported for tests; render with `renderMarkdown`. */
export function markdownToHtml(
  source: string,
  resolveArtifact: ArtifactResolver | null = null,
  noteContext: NoteRenderContext | null = null,
): string {
  if (noteContext) {
    return createNoteMarked(noteContext, resolveArtifact).parse(source, { async: false });
  }
  return markedFor(resolveArtifact).parse(source, { async: false });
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
): string {
  const mathCollector = createMathSlotCollector();
  const html = withMathSlotCollector(mathCollector, () =>
    markdownToHtml(source, resolveArtifact, noteContext),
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
