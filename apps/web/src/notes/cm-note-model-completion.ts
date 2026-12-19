import { completionStatus } from '@codemirror/autocomplete';
import { Prec, type Extension, type Transaction } from '@codemirror/state';
import { ViewPlugin, keymap, type Command, type EditorView, type ViewUpdate } from '@codemirror/view';
import {
  resolveEffectiveNoteAutocompleteMode,
  type AutocompleteDevice,
  type NoteAutocompleteMode,
  type VaultNoteAutocompleteOverride,
} from '@pocketagent/protocol';
import { isNoteDictationActive } from './cm-dictation.js';
import {
  isNoteCursorSuppressed,
  noteInlineCompletionStateField,
  setNoteModelCompletionEffect,
  stripLineMarkerPrefix,
} from './cm-inline-completion.js';
import {
  NOTE_MODEL_COMPLETION_DEBOUNCE_MS,
  extractNoteCompletionContext,
  hasSufficientNoteLinePrefix,
  type CompleteNoteFn,
  type NoteCursorSnapshot,
  type NoteModelCompletionController,
} from './note-model-autocomplete.js';

/**
 * PA-311 (Epic PA-309, Phase 2): CodeMirror 6 extension wiring
 * `NoteModelCompletionController` into `noteInlineCompletionExtension`.
 *
 * Mount inside `CodeMirrorNoteEditor` alongside `noteInlineCompletionExtension`
 * (never imported by phone bundles or Settings views).
 */

export interface NoteModelCompletionConfig {
  vaultId: string;
  relPath: string;
  noteName?: string | null;
  /** Per-browser Phase 1+2 inline autocomplete toggle (`inline-completion-pref.ts`). */
  enabled: boolean;
  /** Host's configured `autocompleteModelId` (null disables all requests). */
  autocompleteModelId: string | null;
  /** Host-level `noteAutocompleteMode` (`'off' | 'manual' | 'auto'`). */
  globalMode: NoteAutocompleteMode;
  /** Per-vault override (`'inherit' | 'off' | 'on'`). */
  vaultOverride: VaultNoteAutocompleteOverride;
  device?: AutocompleteDevice;
}

export interface NoteModelCompletionExtensionOptions {
  controller: NoteModelCompletionController;
  getConfig: () => NoteModelCompletionConfig;
  completeNote: CompleteNoteFn;
  debounceMs?: number;
  isRemoteTransaction?: (tr: Transaction) => boolean;
  /** Require `view.hasFocus` before auto-scheduling on edits (default `true`). */
  requireFocus?: boolean;
}

function cursorSnapshotFromView(
  view: EditorView,
  vaultId: string,
  relPath: string,
): NoteCursorSnapshot | null {
  const sel = view.state.selection;
  if (sel.ranges.length !== 1 || !sel.main.empty) return null;
  const pos = sel.main.head;
  const line = view.state.doc.lineAt(pos);
  return {
    vaultId,
    relPath,
    lineNumber: line.number,
    pos,
    linePrefix: line.text.slice(0, pos - line.from),
  };
}

function effectiveModeFor(cfg: NoteModelCompletionConfig): NoteAutocompleteMode {
  if (!cfg.enabled || !cfg.autocompleteModelId) return 'off';
  return resolveEffectiveNoteAutocompleteMode(cfg.globalMode, cfg.vaultOverride);
}

export interface NoteModelCompletionHandler {
  triggerManual: Command;
  handleUpdate: (view: EditorView, update: {
    state: EditorView['state'];
    docChanged: boolean;
    selectionSet: boolean;
    focusChanged: boolean;
    transactions: readonly Transaction[];
  }) => void;
  destroy: () => void;
}

export function createNoteModelCompletionHandler(
  options: NoteModelCompletionExtensionOptions,
): NoteModelCompletionHandler {
  const { controller, getConfig, completeNote, isRemoteTransaction } = options;
  const debounceMs = options.debounceMs ?? NOTE_MODEL_COMPLETION_DEBOUNCE_MS;
  const requireFocus = options.requireFocus ?? true;
  let destroyed = false;

  const buildContextFor = (view: EditorView, cfg: NoteModelCompletionConfig, pos: number, lineNumber: number) =>
    () =>
      extractNoteCompletionContext({
        noteText: view.state.doc.sliceString(0, view.state.doc.length, '\n'),
        pos,
        notePath: cfg.relPath,
        noteName: cfg.noteName ?? null,
        lineNumber,
      });

  const dispatchResult = (view: EditorView, reqVaultId: string, reqRelPath: string) =>
    (candidate: Parameters<typeof setNoteModelCompletionEffect.of>[0]) => {
      if (destroyed) return;
      const curCfg = getConfig();
      if (
        curCfg.vaultId !== reqVaultId ||
        curCfg.relPath !== reqRelPath ||
        effectiveModeFor(curCfg) === 'off'
      ) {
        return;
      }
      const curField = view.state.field(noteInlineCompletionStateField, false);
      if (!curField || !curField.enabled || curField.dictating || isNoteDictationActive(view.state)) {
        return;
      }
      // Never replace an active Phase 1 local ghost.
      if (curField.active !== null && curField.active.source !== 'model') return;
      view.dispatch({
        effects: setNoteModelCompletionEffect.of(candidate),
      });
    };

  const triggerManual: Command = (view) => {
    if (destroyed) return false;
    const cfg = getConfig();
    if (!cfg.vaultId || !cfg.relPath) return false;
    if (effectiveModeFor(cfg) === 'off') return false;
    if (view.composing || completionStatus(view.state) !== null || isNoteDictationActive(view.state)) {
      return false;
    }
    const cursor = cursorSnapshotFromView(view, cfg.vaultId, cfg.relPath);
    if (!cursor) return false;
    const field = view.state.field(noteInlineCompletionStateField, false);
    if (field && field.active !== null && field.active.source !== 'model') return false;
    if (isNoteCursorSuppressed(view.state.doc, cursor.pos)) return false;
    if (stripLineMarkerPrefix(cursor.linePrefix).trim().length === 0) return false;

    controller.triggerManual({
      cursor,
      ...(cfg.device !== undefined ? { device: cfg.device } : {}),
      buildContext: buildContextFor(view, cfg, cursor.pos, cursor.lineNumber),
      completeNote,
      onResult: dispatchResult(view, cfg.vaultId, cfg.relPath),
    });
    return true;
  };

  const handleUpdate: NoteModelCompletionHandler['handleUpdate'] = (view, update) => {
    if (destroyed) return;
    const cfg = getConfig();
    const mode = effectiveModeFor(cfg);
    const field = update.state.field(noteInlineCompletionStateField, false);

    const dictating = isNoteDictationActive(update.state);
    if (dictating) {
      controller.cancel({ includeWarmup: true });
      return;
    }

    if (update.focusChanged) {
      if (!view.hasFocus) {
        controller.cancel({ includeWarmup: true });
        return;
      }
      if (mode === 'auto' && cfg.vaultId && cfg.relPath) {
        const cursor = cursorSnapshotFromView(view, cfg.vaultId, cfg.relPath);
        if (cursor) {
          controller.triggerWarmup({
            vaultId: cfg.vaultId,
            relPath: cfg.relPath,
            ...(cfg.device !== undefined ? { device: cfg.device } : {}),
            buildContext: buildContextFor(view, cfg, cursor.pos, cursor.lineNumber),
            completeNote,
          });
        }
      }
    }

    // If a Phase 1 local ghost appeared (e.g. after debounced index rebuild)
    // or the editor became dismissed/composing/popup-open/disabled, cancel any
    // queued or in-flight model call immediately.
    if (
      mode === 'off' ||
      !field ||
      !field.enabled ||
      field.dismissed ||
      field.composing ||
      field.completionOpen ||
      (field.active !== null && field.active.source !== 'model')
    ) {
      controller.cancel();
    }

    if (!update.docChanged && !update.selectionSet) return;

    const cursor =
      cfg.vaultId && cfg.relPath
        ? cursorSnapshotFromView(view, cfg.vaultId, cfg.relPath)
        : null;
    controller.setLatestCursor(cursor);

    // Cancel immediately on every keystroke or cursor move.
    controller.cancel();

    if (!update.docChanged || !cursor) return;
    if (isRemoteTransaction && update.transactions.some(isRemoteTransaction)) return;
    if (update.transactions.some((tr) => tr.isUserEvent('input.complete'))) return;
    if (requireFocus && !view.hasFocus) return;
    if (mode !== 'auto') return;
    if (
      !field ||
      !field.enabled ||
      field.suppressed ||
      field.composing ||
      field.dismissed ||
      field.completionOpen
    ) {
      return;
    }
    // Never replace a local ghost or re-request while typing into a valid model ghost.
    if (field.active !== null) return;
    if (!hasSufficientNoteLinePrefix(stripLineMarkerPrefix(cursor.linePrefix))) return;

    controller.scheduleCompletion({
      cursor,
      debounceMs,
      ...(cfg.device !== undefined ? { device: cfg.device } : {}),
      buildContext: buildContextFor(view, cfg, cursor.pos, cursor.lineNumber),
      completeNote,
      onResult: dispatchResult(view, cfg.vaultId, cfg.relPath),
    });
  };

  const destroy = (): void => {
    destroyed = true;
    controller.cancel({ includeWarmup: true });
  };

  return { triggerManual, handleUpdate, destroy };
}

export function noteModelCompletionExtension(
  options: NoteModelCompletionExtensionOptions,
): Extension {
  const handler = createNoteModelCompletionHandler(options);
  const plugin = ViewPlugin.fromClass(
    class {
      constructor(view: EditorView) {
        const cfg = options.getConfig();
        options.controller.setLatestCursor(
          cfg.vaultId && cfg.relPath
            ? cursorSnapshotFromView(view, cfg.vaultId, cfg.relPath)
            : null,
        );
      }

      update(update: ViewUpdate): void {
        handler.handleUpdate(update.view, update);
      }

      destroy(): void {
        handler.destroy();
      }
    },
  );

  return [
    Prec.high(keymap.of([{ key: 'Alt-\\', run: handler.triggerManual }])),
    plugin,
  ];
}
