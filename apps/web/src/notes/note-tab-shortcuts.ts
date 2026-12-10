/**
 * PA-248: Keyboard shortcut matching for per-vault desktop note tabs.
 *
 * Kept pure so Windows AltGr layouts (where `AltGr` sets `ctrlKey && altKey`
 * for printable characters such as `[` and `]`), macOS Option layouts (where
 * Option transforms `e.key`, e.g. Option+W -> `∑`), and editable targets
 * (`<input>`, `<textarea>`, `contentEditable` / CodeMirror) are all handled
 * consistently and directly unit-tested.
 */

export type NoteTabShortcutAction = 'close' | 'prev' | 'next';

export interface NoteTabKeyEventLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target?: EventTarget | null;
  preventDefault?: () => void;
  getModifierState?: (keyArg: string) => boolean;
}

export interface NoteTabShortcutHandlers {
  onClose?: () => boolean;
  onPrev?: () => boolean;
  onNext?: () => boolean;
}

export function isEditableKeyboardTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

/**
 * True when a keyboard event looks like a Windows/Linux AltGr printable
 * composition. On Windows AltGr layouts (German, French, Nordic, etc.),
 * typing `[` (AltGr+8) or `]` (AltGr+9) arrives with `ctrlKey && altKey`
 * (and `getModifierState('AltGraph') === true`).
 */
export function isAltGrPrintableEvent(e: NoteTabKeyEventLike): boolean {
  if (e.getModifierState?.('AltGraph')) return true;
  if (e.ctrlKey && e.altKey && !e.metaKey && e.key.length === 1) return true;
  return false;
}

function matchCodeOrKey(e: NoteTabKeyEventLike): NoteTabShortcutAction | null {
  if (e.code) {
    if (e.code === 'KeyW') return 'close';
    if (e.code === 'BracketLeft') return 'prev';
    if (e.code === 'BracketRight') return 'next';
    return null;
  }
  const lower = e.key.toLowerCase();
  if (lower === 'w') return 'close';
  if (lower === '[') return 'prev';
  if (lower === ']') return 'next';
  return null;
}

/**
 * Matches desktop note-tab shortcuts from a `keydown` event:
 * - `Alt+PageUp` / `Alt+PageDown` (and `Ctrl/Cmd+Alt+PageUp` / `PageDown`):
 *   non-printable, safe everywhere including inside editors.
 * - `Alt+W` / `Alt+[` / `Alt+]` and macOS `Cmd+Option+W` / `[` / `]`:
 *   matched by physical `e.code` (`KeyW`, `BracketLeft`, `BracketRight`) so
 *   macOS Option characters (`∑`, `“`, `‘`) still match; skipped on editable
 *   targets and skipped whenever AltGr is active (including `Ctrl+Alt` +
 *   printable key on Windows/Linux).
 */
export function matchNoteTabShortcut(
  e: NoteTabKeyEventLike,
  opts: { isEditable: boolean; allowCmdAltInEditable?: boolean },
): NoteTabShortcutAction | null {
  if (e.defaultPrevented || e.isComposing || e.shiftKey) return null;
  if (isAltGrPrintableEvent(e)) return null;

  // Non-printable PageUp/PageDown with Alt (optionally with Ctrl/Cmd) never
  // collides with AltGr or text input.
  if (e.altKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
    return e.key === 'PageUp' ? 'prev' : 'next';
  }

  // Printable-key chords (`W`, `[`, `]`):
  // - Never match `Ctrl+Alt` (ambiguous with AltGr on Windows/Linux).
  // - Only allow plain `Alt` or macOS `Cmd+Option` (`metaKey && altKey && !ctrlKey`).
  if (!e.altKey || e.ctrlKey) return null;

  const isMacCmdAlt = e.metaKey && !e.ctrlKey;
  if (opts.isEditable && !(isMacCmdAlt && opts.allowCmdAltInEditable)) {
    return null;
  }

  return matchCodeOrKey(e);
}

/**
 * Matches and dispatches a note-tab shortcut, calling `e.preventDefault()` and
 * returning `true` ONLY when a handler actually acted (returning `true`).
 */
export function dispatchNoteTabShortcut(
  e: NoteTabKeyEventLike,
  opts: { isEditable?: boolean; allowCmdAltInEditable?: boolean },
  handlers: NoteTabShortcutHandlers,
): boolean {
  const isEditable = opts.isEditable ?? isEditableKeyboardTarget(e.target);
  const action = matchNoteTabShortcut(e, {
    isEditable,
    allowCmdAltInEditable: opts.allowCmdAltInEditable,
  });
  if (!action) return false;
  const handled =
    action === 'close'
      ? handlers.onClose?.() === true
      : action === 'prev'
        ? handlers.onPrev?.() === true
        : handlers.onNext?.() === true;
  if (!handled) return false;
  e.preventDefault?.();
  return true;
}
