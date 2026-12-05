/**
 * Per-chat pinned reference notes (stored in `localStorage` so the same
 * pinned note survives reloads and syncs between the `/embed/` side panel
 * and a full browser tab on the same origin).
 */

export interface PinnedChatNote {
  /** Transcript item key that was pinned, or `null` when detached. */
  messageKey: string | null;
  /** Short heading displayed in the pinned pane header. */
  title: string;
  /** Full markdown text displayed in the pinned reference pane. */
  markdown: string;
  /** Whether the body is collapsed to the single-line header bar. */
  collapsed: boolean;
  /** User-resized body height in pixels. */
  heightPx: number;
  updatedAt: number;
}

export const DEFAULT_PINNED_NOTES_HEIGHT = 240;
export const MIN_PINNED_NOTES_HEIGHT = 96;
export const MAX_PINNED_NOTES_HEIGHT = 640;
const MAX_STORED_MARKDOWN_CHARS = 200_000;
const MAX_TITLE_CHARS = 72;

export function pinnedNotesStorageKey(chatId: string): string {
  return `pocketagent:pinned-notes:${chatId}`;
}

export function clampPinnedNotesHeight(heightPx: number, containerHeightPx?: number): number {
  if (!Number.isFinite(heightPx)) return DEFAULT_PINNED_NOTES_HEIGHT;
  const maxForContainer =
    typeof containerHeightPx === 'number' && Number.isFinite(containerHeightPx) && containerHeightPx > 0
      ? Math.max(MIN_PINNED_NOTES_HEIGHT, Math.round(containerHeightPx * 0.7))
      : MAX_PINNED_NOTES_HEIGHT;
  const ceiling = Math.min(MAX_PINNED_NOTES_HEIGHT, maxForContainer);
  return Math.max(MIN_PINNED_NOTES_HEIGHT, Math.min(ceiling, Math.round(heightPx)));
}

/**
 * Extracts a concise title from markdown notes: prefers the first ATX heading
 * (`# ...`), falling back to the first non-empty text line.
 */
export function derivePinnedNoteTitle(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let fallback = '';
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^```/.test(trimmed) || /^---+$/.test(trimmed)) continue;
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch?.[1]) {
      const cleaned = stripInlineMarkdown(headingMatch[1]);
      if (cleaned) return truncateTitle(cleaned);
    }
    if (!fallback) {
      const cleaned = stripInlineMarkdown(trimmed.replace(/^(?:[-*+]|\d+\.|>)\s+/, ''));
      if (cleaned) fallback = cleaned;
    }
  }
  return fallback ? truncateTitle(fallback) : 'Pinned notes';
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateTitle(text: string): string {
  return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : text;
}

export function loadPinnedChatNote(chatId: string): PinnedChatNote | null {
  if (!chatId) return null;
  try {
    const raw = localStorage.getItem(pinnedNotesStorageKey(chatId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PinnedChatNote> | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.markdown !== 'string') {
      return null;
    }
    const markdown = parsed.markdown.trim();
    if (!markdown) return null;
    return {
      messageKey: typeof parsed.messageKey === 'string' ? parsed.messageKey : null,
      title:
        typeof parsed.title === 'string' && parsed.title.trim()
          ? truncateTitle(parsed.title.trim())
          : derivePinnedNoteTitle(markdown),
      markdown,
      collapsed: parsed.collapsed === true,
      heightPx: clampPinnedNotesHeight(
        typeof parsed.heightPx === 'number' ? parsed.heightPx : DEFAULT_PINNED_NOTES_HEIGHT,
      ),
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function savePinnedChatNote(chatId: string, note: PinnedChatNote | null): void {
  if (!chatId) return;
  try {
    const key = pinnedNotesStorageKey(chatId);
    if (!note || !note.markdown.trim()) {
      localStorage.removeItem(key);
      return;
    }
    const sanitized: PinnedChatNote = {
      messageKey: note.messageKey,
      title: truncateTitle(note.title.trim() || derivePinnedNoteTitle(note.markdown)),
      markdown: note.markdown.slice(0, MAX_STORED_MARKDOWN_CHARS),
      collapsed: note.collapsed,
      heightPx: clampPinnedNotesHeight(note.heightPx),
      updatedAt: note.updatedAt,
    };
    localStorage.setItem(key, JSON.stringify(sanitized));
  } catch {
    /* private browsing or storage quota exceeded — best effort only */
  }
}
