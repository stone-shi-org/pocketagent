import { Prec, EditorSelection, type ChangeSpec, type Extension, type StateCommand } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { dispatchNoteTabShortcut, type NoteTabKeyEventLike } from './note-tab-shortcuts.js';

/**
 * PA-194 (Notes 7): Common Obsidian keyboard shortcuts for CodeMirror 6.
 *
 * Implemented as pure `StateCommand`s so they are directly testable on
 * `EditorState` without a browser DOM and perform minimal byte-preserving
 * transactions.
 */

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_-]/u.test(ch);
}

function isUrlLike(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

/**
 * Wraps or unwraps every selection range with `delimiter` (`**`, `*`, `~~`, `` ` ``).
 * Distinguishes single `*` (italic) from `**` (bold) so toggling italic never
 * mangles bold delimiters.
 */
export function createToggleWrapCommand(delimiter: string): StateCommand {
  const dLen = delimiter.length;

  return ({ state, dispatch }) => {
    const doc = state.doc;
    const isSingleStar = delimiter === '*';

    const changes: ChangeSpec[] = [];
    let delta = 0;
    const nextRanges: ReturnType<typeof EditorSelection.range>[] = [];

    for (const range of state.selection.ranges) {
      let from = range.from;
      let to = range.to;

      // For an empty cursor inside a word, expand to word boundaries like Obsidian.
      if (from === to) {
        const line = doc.lineAt(from);
        const offset = from - line.from;
        let wStart = offset;
        let wEnd = offset;
        while (wStart > 0 && isWordChar(line.text[wStart - 1]!)) wStart--;
        while (wEnd < line.text.length && isWordChar(line.text[wEnd]!)) wEnd++;
        if (wEnd > wStart) {
          from = line.from + wStart;
          to = line.from + wEnd;
        }
      }

      const selected = doc.sliceString(from, to);

      // Case 1: Delimiters are immediately outside the selection (`**`[word]`**`).
      const beforeText = from >= dLen ? doc.sliceString(from - dLen, from) : '';
      const afterText = to + dLen <= doc.length ? doc.sliceString(to, to + dLen) : '';
      let wrappedOutside = beforeText === delimiter && afterText === delimiter;
      if (wrappedOutside && isSingleStar) {
        const prevPrev = from >= 2 ? doc.sliceString(from - 2, from - 1) : '';
        const nextNext = to + 2 <= doc.length ? doc.sliceString(to + 1, to + 2) : '';
        const prevPrevPrev = from >= 3 ? doc.sliceString(from - 3, from - 2) : '';
        const nextNextNext = to + 3 <= doc.length ? doc.sliceString(to + 2, to + 3) : '';
        // `**word**` is bold (2 stars), not italic; `***word***` is bold+italic (3 stars).
        if (prevPrev === '*' && nextNext === '*' && !(prevPrevPrev === '*' && nextNextNext === '*')) {
          wrappedOutside = false;
        }
      }

      if (wrappedOutside) {
        changes.push({ from: from - dLen, to: from, insert: '' });
        changes.push({ from: to, to: to + dLen, insert: '' });
        const newFrom = range.from + delta - dLen;
        const newTo = range.to + delta - dLen;
        delta -= dLen * 2;
        nextRanges.push(EditorSelection.range(newFrom, newTo));
        continue;
      }

      // Case 2: Selection itself starts and ends with the delimiter (`**word**`).
      let wrappedInside =
        selected.length >= dLen * 2 &&
        selected.startsWith(delimiter) &&
        selected.endsWith(delimiter);
      if (wrappedInside && isSingleStar) {
        if (
          selected.startsWith('**') &&
          selected.endsWith('**') &&
          !(selected.startsWith('***') && selected.endsWith('***'))
        ) {
          wrappedInside = false;
        }
      }

      if (wrappedInside) {
        const inner = selected.slice(dLen, selected.length - dLen);
        changes.push({ from, to, insert: inner });
        const newFrom = from + delta;
        const newTo = newFrom + inner.length;
        delta -= dLen * 2;
        nextRanges.push(EditorSelection.range(newFrom, newTo));
        continue;
      }

      // Case 3: Wrap with delimiter.
      const insert = `${delimiter}${selected}${delimiter}`;
      changes.push({ from, to, insert });
      if (range.empty && selected.length === 0) {
        // Place cursor inside `****` / `**`.
        const cursor = from + delta + dLen;
        delta += dLen * 2;
        nextRanges.push(EditorSelection.cursor(cursor));
      } else {
        const newFrom = from + delta + dLen;
        const newTo = newFrom + selected.length;
        delta += dLen * 2;
        nextRanges.push(EditorSelection.range(newFrom, newTo));
      }
    }

    dispatch(
      state.update({
        changes,
        selection: EditorSelection.create(nextRanges, state.selection.mainIndex),
        userEvent: 'input',
      }),
    );
    return true;
  };
}

export const toggleBoldCommand: StateCommand = createToggleWrapCommand('**');
export const toggleItalicCommand: StateCommand = createToggleWrapCommand('*');
export const toggleStrikethroughCommand: StateCommand = createToggleWrapCommand('~~');
export const toggleInlineCodeCommand: StateCommand = createToggleWrapCommand('`');

/**
 * Obsidian `Ctrl/Cmd+K`: wraps selection in `[label](url)` (selecting `url`),
 * wraps a URL selection in `[](url)` (placing cursor in `[]`), or inserts
 * `[](url)` when collapsed.
 */
export const insertLinkCommand: StateCommand = ({ state, dispatch }) => {
  const range = state.selection.main;
  const selected = state.doc.sliceString(range.from, range.to);

  if (selected && isUrlLike(selected)) {
    const insert = `[](${selected.trim()})`;
    dispatch(
      state.update({
        changes: { from: range.from, to: range.to, insert },
        selection: EditorSelection.cursor(range.from + 1),
        userEvent: 'input',
      }),
    );
    return true;
  }

  if (selected) {
    const insert = `[${selected}](url)`;
    const urlStart = range.from + selected.length + 3;
    dispatch(
      state.update({
        changes: { from: range.from, to: range.to, insert },
        selection: EditorSelection.range(urlStart, urlStart + 3),
        userEvent: 'input',
      }),
    );
    return true;
  }

  const insert = '[](url)';
  dispatch(
    state.update({
      changes: { from: range.from, to: range.to, insert },
      selection: EditorSelection.cursor(range.from + 1),
      userEvent: 'input',
    }),
  );
  return true;
};

const TASK_LINE_RE = /^([ \t]*)([-*+]|\d+\.)([ \t]+)\[([ xX])\]([ \t]|$)/;
const PLAIN_LIST_LINE_RE = /^([ \t]*)([-*+]|\d+\.)([ \t]+)/;

/**
 * Obsidian `Ctrl/Cmd+L` (Toggle checkbox status):
 * - `- [ ] item` → `- [x] item` (toggles only the single character inside `[ ]`)
 * - `- [x] item` / `- [X] item` → `- [ ] item`
 * - `- item` → `- [ ] item`
 * - `plain line` → `- [ ] plain line` (preserving leading indentation)
 */
export const toggleCheckboxCommand: StateCommand = ({ state, dispatch }) => {
  return applyToggleCheckbox(state, dispatch, false);
};

/**
 * `Ctrl/Cmd+Enter` variant: toggles `[ ]` ↔ `[x]` only when already on a task
 * line so non-task lines keep standard editing behavior.
 */
export const toggleExistingCheckboxCommand: StateCommand = ({ state, dispatch }) => {
  return applyToggleCheckbox(state, dispatch, true);
};

function applyToggleCheckbox(
  state: Parameters<StateCommand>[0]['state'],
  dispatch: Parameters<StateCommand>[0]['dispatch'],
  taskLinesOnly: boolean,
): boolean {
  const seenLines = new Set<number>();
  const lineNumbers: number[] = [];

  for (const range of state.selection.ranges) {
    const startLn = state.doc.lineAt(range.from).number;
    const endLn = state.doc.lineAt(range.to).number;
    for (let ln = startLn; ln <= endLn; ln++) {
      if (!seenLines.has(ln)) {
        seenLines.add(ln);
        lineNumbers.push(ln);
      }
    }
  }
  lineNumbers.sort((a, b) => a - b);

  const changes: ChangeSpec[] = [];
  for (const ln of lineNumbers) {
    const line = state.doc.line(ln);
    const taskMatch = TASK_LINE_RE.exec(line.text);
    if (taskMatch) {
      const prefixLen = taskMatch[1]!.length + taskMatch[2]!.length + taskMatch[3]!.length + 1;
      const charPos = line.from + prefixLen;
      const curChar = taskMatch[4]!;
      changes.push({
        from: charPos,
        to: charPos + 1,
        insert: curChar === ' ' ? 'x' : ' ',
      });
      continue;
    }

    if (taskLinesOnly) continue;

    const listMatch = PLAIN_LIST_LINE_RE.exec(line.text);
    if (listMatch) {
      const insertAt = line.from + listMatch[0].length;
      changes.push({ from: insertAt, to: insertAt, insert: '[ ] ' });
      continue;
    }

    const indentMatch = /^([ \t]*)/.exec(line.text);
    const indentLen = indentMatch ? indentMatch[1]!.length : 0;
    const insertAt = line.from + indentLen;
    changes.push({ from: insertAt, to: insertAt, insert: '- [ ] ' });
  }

  if (changes.length === 0) return false;
  dispatch(state.update({ changes, userEvent: 'input' }));
  return true;
}

export interface ObsidianShortcutHandlers {
  onQuickSwitcher?: () => void;
  onToggleReadMode?: () => void;
  onSaveNow?: () => void;
  onToggleChatPanel?: () => void;
  onToggleOutline?: () => void;
  /** Focus the in-note find input (`Cmd/Ctrl+F`). */
  onFindInNote?: () => void;
  /** Open and focus the in-note find-and-replace bar (`Cmd/Ctrl+R`). */
  onReplaceInNote?: () => void;
  /** PA-255: Toggle breakout file tree (`Cmd/Ctrl+\`). */
  onToggleTree?: () => void;
  /** PA-255: Toggle breakout Zen mode (`Cmd/Ctrl+Shift+\`). */
  onToggleZen?: () => void;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  /** Return `true` when the shortcut acted; returning `false` lets the key pass through. */
  onCloseNoteTab?: () => boolean;
  /** Return `true` when the shortcut acted; returning `false` lets the key pass through. */
  onPrevNoteTab?: () => boolean;
  /** Return `true` when the shortcut acted; returning `false` lets the key pass through. */
  onNextNoteTab?: () => boolean;
}

export function handleCodeMirrorNoteTabKeydown(
  event: NoteTabKeyEventLike,
  handlers: Pick<ObsidianShortcutHandlers, 'onCloseNoteTab' | 'onPrevNoteTab' | 'onNextNoteTab'>,
): boolean {
  return dispatchNoteTabShortcut(
    event,
    { isEditable: true, allowCmdAltInEditable: true },
    {
      onClose: handlers.onCloseNoteTab,
      onPrev: handlers.onPrevNoteTab,
      onNext: handlers.onNextNoteTab,
    },
  );
}

/**
 * Builds the high-priority CodeMirror keymap for Obsidian editing shortcuts
 * plus deterministic forwarding of vault-level shortcuts (`Ctrl/Cmd+O`, `E`,
 * `S`, `Shift+L`) so CodeMirror never swallows them.
 *
 * Note-tab shortcuts are intentionally handled via `domEventHandlers` with
 * `dispatchNoteTabShortcut` rather than `keymap.of(['Mod-Alt-['])`: CodeMirror's
 * keymap matches exact key names before its AltGr exemption, which would
 * swallow `[` (AltGr+8) and `]` (AltGr+9) on Windows European keyboards where
 * AltGr sets `ctrlKey && altKey`.
 */
export function obsidianShortcutsExtension(handlers: ObsidianShortcutHandlers): Extension {
  return [
    Prec.high(
      keymap.of([
        { key: 'Mod-b', run: toggleBoldCommand },
        { key: 'Mod-i', run: toggleItalicCommand },
        { key: 'Mod-k', run: insertLinkCommand },
        { key: 'Mod-l', run: toggleCheckboxCommand },
        { key: 'Mod-Enter', run: toggleExistingCheckboxCommand },
        { key: 'Mod-Shift-x', run: toggleStrikethroughCommand },
        {
          key: 'Mod-o',
          run: () => {
            handlers.onQuickSwitcher?.();
            return Boolean(handlers.onQuickSwitcher);
          },
        },
        {
          key: 'Mod-e',
          run: () => {
            handlers.onToggleReadMode?.();
            return Boolean(handlers.onToggleReadMode);
          },
        },
        {
          key: 'Mod-s',
          run: () => {
            handlers.onSaveNow?.();
            return Boolean(handlers.onSaveNow);
          },
        },
        {
          key: 'Mod-Shift-l',
          run: () => {
            handlers.onToggleChatPanel?.();
            return Boolean(handlers.onToggleChatPanel);
          },
        },
        {
          key: 'Mod-Shift-o',
          run: () => {
            handlers.onToggleOutline?.();
            return Boolean(handlers.onToggleOutline);
          },
        },
        {
          key: 'Mod-f',
          run: () => {
            handlers.onFindInNote?.();
            return Boolean(handlers.onFindInNote);
          },
        },
        {
          key: 'Mod-r',
          run: () => {
            handlers.onReplaceInNote?.();
            return Boolean(handlers.onReplaceInNote);
          },
        },
        {
          key: 'Mod-Alt-ArrowLeft',
          run: () => {
            handlers.onNavigateBack?.();
            return Boolean(handlers.onNavigateBack);
          },
        },
        {
          key: 'Mod-Alt-ArrowRight',
          run: () => {
            handlers.onNavigateForward?.();
            return Boolean(handlers.onNavigateForward);
          },
        },
      ]),
    ),
    EditorView.domEventHandlers({
      keydown(event) {
        if (
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          (event.code === 'Backslash' || event.key === '\\' || event.key === '|')
        ) {
          if (event.shiftKey && handlers.onToggleZen) {
            event.preventDefault();
            handlers.onToggleZen();
            return true;
          }
          if (!event.shiftKey && handlers.onToggleTree) {
            event.preventDefault();
            handlers.onToggleTree();
            return true;
          }
        }
        return handleCodeMirrorNoteTabKeydown(event, handlers);
      },
    }),
  ];
}
