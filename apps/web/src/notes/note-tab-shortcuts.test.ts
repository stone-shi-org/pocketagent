import { EditorState } from '@codemirror/state';
import { runScopeHandlers, type EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { handleCodeMirrorNoteTabKeydown, obsidianShortcutsExtension } from './cm-shortcuts.js';
import {
  dispatchNoteTabShortcut,
  isAltGrPrintableEvent,
  isEditableKeyboardTarget,
  matchNoteTabShortcut,
  type NoteTabKeyEventLike,
} from './note-tab-shortcuts.js';

function makeKeyEvent(
  overrides: Partial<NoteTabKeyEventLike> & { key: string; altGraph?: boolean },
): NoteTabKeyEventLike & { defaultPrevented: boolean; preventDefault: () => void } {
  const { altGraph = false, ...rest } = overrides;
  const ev = {
    key: rest.key,
    code: rest.code ?? '',
    ctrlKey: rest.ctrlKey ?? false,
    altKey: rest.altKey ?? false,
    metaKey: rest.metaKey ?? false,
    shiftKey: rest.shiftKey ?? false,
    defaultPrevented: rest.defaultPrevented ?? false,
    isComposing: rest.isComposing ?? false,
    target: rest.target ?? null,
    getModifierState:
      rest.getModifierState ?? ((mod: string) => (mod === 'AltGraph' ? altGraph : false)),
    preventDefault() {
      ev.defaultPrevented = true;
    },
  };
  return ev;
}

describe('note-tab keyboard shortcuts (PA-248)', () => {
  it('does NOT block Windows AltGr Ctrl+Alt+[ or Ctrl+Alt+] in an <input> element', () => {
    const inputTarget = { tagName: 'INPUT', isContentEditable: false } as unknown as EventTarget;
    expect(isEditableKeyboardTarget(inputTarget)).toBe(true);

    const onPrev = vi.fn(() => true);
    const onNext = vi.fn(() => true);
    const onClose = vi.fn(() => true);

    // German Windows AltGr+8 -> '[' (ctrlKey + altKey + AltGraph)
    const altGrOpenBracket = makeKeyEvent({
      key: '[',
      code: 'Digit8',
      ctrlKey: true,
      altKey: true,
      altGraph: true,
      target: inputTarget,
    });
    expect(isAltGrPrintableEvent(altGrOpenBracket)).toBe(true);
    expect(dispatchNoteTabShortcut(altGrOpenBracket, {}, { onPrev, onNext, onClose })).toBe(false);
    expect(altGrOpenBracket.defaultPrevented).toBe(false);

    // Synthetic Ctrl+Alt+[ with code BracketLeft and without getModifierState('AltGraph')
    const ctrlAltOpenBracket = makeKeyEvent({
      key: '[',
      code: 'BracketLeft',
      ctrlKey: true,
      altKey: true,
      target: inputTarget,
    });
    expect(isAltGrPrintableEvent(ctrlAltOpenBracket)).toBe(true);
    expect(dispatchNoteTabShortcut(ctrlAltOpenBracket, {}, { onPrev, onNext, onClose })).toBe(false);
    expect(ctrlAltOpenBracket.defaultPrevented).toBe(false);

    // German Windows AltGr+9 -> ']'
    const altGrCloseBracket = makeKeyEvent({
      key: ']',
      code: 'Digit9',
      ctrlKey: true,
      altKey: true,
      altGraph: true,
      target: inputTarget,
    });
    expect(dispatchNoteTabShortcut(altGrCloseBracket, {}, { onPrev, onNext, onClose })).toBe(false);
    expect(altGrCloseBracket.defaultPrevented).toBe(false);

    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does NOT block Ctrl+Alt+[ or Ctrl+Alt+] inside CodeMirror (keymap + domEventHandlers)', () => {
    const onPrevNoteTab = vi.fn(() => true);
    const onNextNoteTab = vi.fn(() => true);
    const onCloseNoteTab = vi.fn(() => true);
    const handlers = { onPrevNoteTab, onNextNoteTab, onCloseNoteTab };

    const state = EditorState.create({
      doc: 'Hello ',
      selection: { anchor: 6 },
      extensions: [obsidianShortcutsExtension(handlers)],
    });
    const mockView = {
      state,
      dispatch: () => undefined,
    } as unknown as EditorView;

    for (const ev of [
      makeKeyEvent({
        key: '[',
        code: 'BracketLeft',
        ctrlKey: true,
        altKey: true,
        altGraph: true,
      }),
      makeKeyEvent({
        key: '[',
        code: 'BracketLeft',
        ctrlKey: true,
        altKey: true,
      }),
      makeKeyEvent({
        key: ']',
        code: 'BracketRight',
        ctrlKey: true,
        altKey: true,
        altGraph: true,
      }),
      makeKeyEvent({
        key: ']',
        code: 'Digit9',
        ctrlKey: true,
        altKey: true,
        altGraph: true,
      }),
    ]) {
      // 1. CodeMirror domEventHandlers path must not handle or preventDefault
      const domHandled = handleCodeMirrorNoteTabKeydown(ev, handlers);
      expect(domHandled).toBe(false);
      expect(ev.defaultPrevented).toBe(false);

      // 2. CodeMirror keymap path (`runScopeHandlers`) must not swallow the key either
      const keymapHandled = runScopeHandlers(mockView, ev as unknown as KeyboardEvent, 'editor');
      expect(keymapHandled).toBe(false);
      expect(ev.defaultPrevented).toBe(false);
    }

    expect(onPrevNoteTab).not.toHaveBeenCalled();
    expect(onNextNoteTab).not.toHaveBeenCalled();
    expect(onCloseNoteTab).not.toHaveBeenCalled();
  });

  it('returns false and does not preventDefault when a handler did nothing (e.g. < 2 tabs)', () => {
    const onPrevNoteTab = vi.fn(() => false);
    const onNextNoteTab = vi.fn(() => false);
    const onCloseNoteTab = vi.fn(() => false);
    const handlers = { onPrevNoteTab, onNextNoteTab, onCloseNoteTab };

    const altPageUp = makeKeyEvent({ key: 'PageUp', code: 'PageUp', altKey: true });
    expect(handleCodeMirrorNoteTabKeydown(altPageUp, handlers)).toBe(false);
    expect(altPageUp.defaultPrevented).toBe(false);
    expect(onPrevNoteTab).toHaveBeenCalledTimes(1);

    const macCmdOptNext = makeKeyEvent({
      key: '‘',
      code: 'BracketRight',
      metaKey: true,
      altKey: true,
    });
    expect(handleCodeMirrorNoteTabKeydown(macCmdOptNext, handlers)).toBe(false);
    expect(macCmdOptNext.defaultPrevented).toBe(false);
    expect(onNextNoteTab).toHaveBeenCalledTimes(1);
  });

  it('matches macOS Option chords by e.code (even when e.key is transformed) and skips editable inputs', () => {
    // macOS Option+W produces e.key === '∑' with e.code === 'KeyW'
    const optW = makeKeyEvent({ key: '∑', code: 'KeyW', altKey: true });
    expect(matchNoteTabShortcut(optW, { isEditable: false })).toBe('close');
    expect(matchNoteTabShortcut(optW, { isEditable: true })).toBeNull();

    // macOS Option+[ produces e.key === '“' with e.code === 'BracketLeft'
    const optLeft = makeKeyEvent({ key: '“', code: 'BracketLeft', altKey: true });
    expect(matchNoteTabShortcut(optLeft, { isEditable: false })).toBe('prev');
    expect(matchNoteTabShortcut(optLeft, { isEditable: true })).toBeNull();

    // macOS Cmd+Option+] works inside CodeMirror (allowCmdAltInEditable: true) when handler acts
    const onNextNoteTab = vi.fn(() => true);
    const cmdOptRight = makeKeyEvent({
      key: '‘',
      code: 'BracketRight',
      metaKey: true,
      altKey: true,
    });
    expect(handleCodeMirrorNoteTabKeydown(cmdOptRight, { onNextNoteTab })).toBe(true);
    expect(cmdOptRight.defaultPrevented).toBe(true);
    expect(onNextNoteTab).toHaveBeenCalledTimes(1);

    // Once handled and defaultPrevented inside CodeMirror, bubbling to window must not double-fire
    const windowNext = vi.fn(() => true);
    expect(dispatchNoteTabShortcut(cmdOptRight, { isEditable: true }, { onNext: windowNext })).toBe(
      false,
    );
    expect(windowNext).not.toHaveBeenCalled();
  });

  it('supports Alt+PageUp and Alt+PageDown everywhere (including inside CodeMirror)', () => {
    const onPrevNoteTab = vi.fn(() => true);
    const onNextNoteTab = vi.fn(() => true);

    const prevEv = makeKeyEvent({ key: 'PageUp', code: 'PageUp', altKey: true });
    expect(handleCodeMirrorNoteTabKeydown(prevEv, { onPrevNoteTab, onNextNoteTab })).toBe(true);
    expect(prevEv.defaultPrevented).toBe(true);
    expect(onPrevNoteTab).toHaveBeenCalledTimes(1);

    const nextEv = makeKeyEvent({ key: 'PageDown', code: 'PageDown', altKey: true });
    expect(handleCodeMirrorNoteTabKeydown(nextEv, { onPrevNoteTab, onNextNoteTab })).toBe(true);
    expect(nextEv.defaultPrevented).toBe(true);
    expect(onNextNoteTab).toHaveBeenCalledTimes(1);
  });
});
