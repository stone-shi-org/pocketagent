import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Annotation, Compartment, EditorState, Text } from '@codemirror/state';
import { drawSelection, EditorView, keymap } from '@codemirror/view';
import { tags as lezerTags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';
import type {
  DocFileEntry,
  NoteAttachmentUploadResponse,
  NoteSelectionContext,
  VaultIndexNoteItem,
  VaultTagItem,
} from '@pocketagent/protocol';
import {
  noteAutocompleteExtension,
  setAutocompleteDataEffect,
} from '../notes/cm-autocomplete.js';
import {
  buildExternalContentSpecs,
  detectLineSeparator,
  extractDocHeadings,
  findFrontmatterSpan,
  serializeEditorDoc,
} from '../notes/cm-helpers.js';
import { noteLineNumbersExtension } from '../notes/cm-line-numbers.js';
import {
  livePreviewContextField,
  livePreviewDecorationsExtension,
  setLivePreviewContextEffect,
  type LivePreviewContext,
} from '../notes/cm-live-preview.js';
import { obsidianShortcutsExtension } from '../notes/cm-shortcuts.js';
import { extractTextareaSelection } from '../notes/note-context.js';
import { headingSlug, isImagePath } from '../notes/wikilink-resolver.js';

/**
 * PA-194 (Notes 7): Desktop-only CodeMirror 6 editor supporting both Obsidian
 * Live Preview (`mode === 'live'`) and raw Markdown Source mode (`mode === 'source'`).
 *
 * Lazily loaded by `NotesVaultPage` only when `useIsDesktop()` is true so phone
 * clients keep the Notes 1 plain `<textarea>` and never download CodeMirror.
 */

export interface CodeMirrorNoteEditorHandle {
  getSelection: () => { start: number; end: number };
  getScrollTop: () => number;
  getTopVisibleLine: () => number;
  hasFocus: () => boolean;
  applyExternalContent: (
    nextContent: string,
    cursor: { start: number; end: number },
    scrollTop: number,
    restoreFocus: boolean,
  ) => void;
  scrollToHeading: (heading: string) => void;
  scrollToLine: (lineNumber: number) => void;
  focus: () => void;
}

export interface CodeMirrorNoteEditorProps {
  vaultId: string;
  notePath: string;
  noteName: string;
  content: string;
  mode: 'live' | 'source';
  entries: readonly DocFileEntry[];
  indexNotes: readonly VaultIndexNoteItem[];
  vaultTags: readonly VaultTagItem[];
  aliasesByPath: ReadonlyMap<string, readonly string[]>;
  embeddedNotes: ReadonlyMap<string, string>;
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  onChange: (nextContent: string) => void;
  onSelectionChange: (selection: NoteSelectionContext | null) => void;
  onNavigateNote: (path: string, heading?: string | null, opts?: { newTab?: boolean }) => void;
  onCreateNote: (rawTarget: string) => void;
  onSelectTag: (tag: string) => void;
  onUploadImage: (file: File) => Promise<NoteAttachmentUploadResponse>;
  onUploadError?: (message: string) => void;
  onQuickSwitcher?: () => void;
  onToggleReadMode?: () => void;
  onSaveNow?: () => void;
  onToggleChatPanel?: () => void;
  onToggleOutline?: () => void;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onCloseNoteTab?: () => boolean;
  onPrevNoteTab?: () => boolean;
  onNextNoteTab?: () => boolean;
  onScrollTopLineChange?: (lineNumber: number) => void;
}

const remoteUpdateAnnotation = Annotation.define<boolean>();

const notesHighlightStyle = HighlightStyle.define([
  { tag: lezerTags.heading, fontWeight: '700', color: 'var(--text)' },
  { tag: lezerTags.strong, fontWeight: '700' },
  { tag: lezerTags.emphasis, fontStyle: 'italic' },
  { tag: lezerTags.strikethrough, textDecoration: 'line-through', color: 'var(--text-dim)' },
  { tag: lezerTags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: lezerTags.url, color: 'var(--accent)' },
  { tag: lezerTags.monospace, fontFamily: "'JetBrainsMono Nerd Font Mono', ui-monospace, SFMono-Regular, Menlo, monospace" },
  { tag: lezerTags.quote, color: 'var(--text-dim)', fontStyle: 'italic' },
  { tag: lezerTags.processingInstruction, color: 'var(--text-dim)' },
  { tag: lezerTags.meta, color: 'var(--text-dim)' },
  { tag: lezerTags.punctuation, color: 'var(--text-dim)' },
  { tag: lezerTags.comment, color: 'var(--text-dim)' },
]);

function extractImageFilesFromDataTransfer(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files: File[] = [];
  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i]!;
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && (file.type.startsWith('image/') || isImagePath(file.name))) {
        files.push(file);
      }
    }
  }
  if (files.length === 0 && dt.files && dt.files.length > 0) {
    for (let i = 0; i < dt.files.length; i++) {
      const file = dt.files[i]!;
      if (file.type.startsWith('image/') || isImagePath(file.name)) {
        files.push(file);
      }
    }
  }
  return files;
}

function initialCursorAfterFrontmatter(doc: EditorState['doc']): number {
  const fm = findFrontmatterSpan(doc);
  if (!fm) return 0;
  if (fm.endLine < doc.lines) {
    // Skip any immediate blank line right after `---` so cursor starts on the body.
    for (let ln = fm.endLine + 1; ln <= doc.lines; ln++) {
      const line = doc.line(ln);
      if (line.text.trim().length > 0) return line.from;
    }
    return doc.line(fm.endLine + 1).from;
  }
  return doc.length;
}

export const CodeMirrorNoteEditor = forwardRef<CodeMirrorNoteEditorHandle, CodeMirrorNoteEditorProps>(
  function CodeMirrorNoteEditor(props, ref): JSX.Element {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const modeCompartmentRef = useRef(new Compartment());
    const lineSepCompartmentRef = useRef(new Compartment());
    const lastContentRef = useRef<string>(props.content);
    const mountedNotePathRef = useRef<string | null>(null);
    const lastTopLineRef = useRef<number>(1);
    const scrollRafRef = useRef<number | null>(null);
    const [uploadingCount, setUploadingCount] = useState(0);
    const [dragOver, setDragOver] = useState(false);

    // Keep latest callbacks in a ref so CM6 listeners never hold stale closures.
    const propsRef = useRef(props);
    propsRef.current = props;

    const readTopVisibleLine = (view: EditorView): number => {
      try {
        const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 24);
        return view.state.doc.lineAt(block.from).number;
      } catch {
        return 1;
      }
    };

    const scheduleReportTopLine = (view: EditorView): void => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (viewRef.current !== view) return;
        const topLine = readTopVisibleLine(view);
        if (topLine !== lastTopLineRef.current) {
          lastTopLineRef.current = topLine;
          propsRef.current.onScrollTopLineChange?.(topLine);
        }
      });
    };

    const buildLiveContext = (p: CodeMirrorNoteEditorProps): LivePreviewContext => ({
      vaultId: p.vaultId,
      sourcePath: p.notePath,
      entries: p.entries,
      aliasesByPath: p.aliasesByPath,
      embeddedNotes: p.embeddedNotes,
      resolveDownloadUrl: p.resolveDownloadUrl,
      onNavigateNote: (targetPath, heading, opts) => propsRef.current.onNavigateNote(targetPath, heading, opts),
      onCreateNote: (rawTarget) => propsRef.current.onCreateNote(rawTarget),
      onSelectTag: (tag) => propsRef.current.onSelectTag(tag),
    });

    const uploadAndInsertImages = async (
      view: EditorView,
      files: File[],
      insertFrom: number,
      insertTo: number,
    ): Promise<void> => {
      if (files.length === 0) return;
      setUploadingCount((c) => c + files.length);
      const uploadedEmbeds: string[] = [];
      try {
        for (const file of files) {
          try {
            const res = await propsRef.current.onUploadImage(file);
            uploadedEmbeds.push(res.embedText);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Could not upload pasted image.';
            propsRef.current.onUploadError?.(msg);
          }
        }
        if (uploadedEmbeds.length === 0) return;
        const activeView = viewRef.current;
        if (!activeView || activeView !== view) return;
        const docLen = activeView.state.doc.length;
        const from = Math.max(0, Math.min(insertFrom, docLen));
        const to = Math.max(from, Math.min(insertTo, docLen));
        const inserted = Text.of(uploadedEmbeds);
        activeView.dispatch({
          changes: { from, to, insert: inserted },
          selection: { anchor: from + inserted.length },
          userEvent: 'input.paste',
        });
        activeView.focus();
      } finally {
        setUploadingCount((c) => Math.max(0, c - files.length));
      }
    };

    const createEditorState = (p: CodeMirrorNoteEditorProps): EditorState => {
      const lineSep = detectLineSeparator(p.content);
      const modeExt = p.mode === 'live' ? livePreviewDecorationsExtension() : [];

      const baseState = EditorState.create({
        doc: p.content,
        extensions: [
          lineSepCompartmentRef.current.of(EditorState.lineSeparator.of(lineSep)),
          noteLineNumbersExtension(),
          history(),
          drawSelection(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            'aria-label': `Edit ${p.noteName}`,
            spellcheck: 'true',
          }),
          markdown({ base: markdownLanguage, extensions: GFM }),
          syntaxHighlighting(notesHighlightStyle),
          livePreviewContextField.init(() => buildLiveContext(p)),
          modeCompartmentRef.current.of(modeExt),
          noteAutocompleteExtension({
            notes: p.indexNotes,
            tags: p.vaultTags,
            entries: p.entries,
            sourcePath: p.notePath,
          }),
          obsidianShortcutsExtension({
            onQuickSwitcher: () => propsRef.current.onQuickSwitcher?.(),
            onToggleReadMode: () => propsRef.current.onToggleReadMode?.(),
            onSaveNow: () => propsRef.current.onSaveNow?.(),
            onToggleChatPanel: () => propsRef.current.onToggleChatPanel?.(),
            onToggleOutline: () => propsRef.current.onToggleOutline?.(),
            onNavigateBack: () => propsRef.current.onNavigateBack?.(),
            onNavigateForward: () => propsRef.current.onNavigateForward?.(),
            onCloseNoteTab: () => propsRef.current.onCloseNoteTab?.() === true,
            onPrevNoteTab: () => propsRef.current.onPrevNoteTab?.() === true,
            onNextNoteTab: () => propsRef.current.onNextNoteTab?.() === true,
          }),
          keymap.of([indentWithTab, ...markdownKeymap, ...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const isRemote = update.transactions.some((tr) =>
                tr.annotation(remoteUpdateAnnotation),
              );
              const nextDoc = serializeEditorDoc(update.state);
              lastContentRef.current = nextDoc;
              if (!isRemote) {
                propsRef.current.onChange(nextDoc);
              }
            }
            if (update.selectionSet || update.docChanged) {
              const main = update.state.selection.main;
              if (main.empty) {
                if (update.view.hasFocus) {
                  propsRef.current.onSelectionChange(null);
                }
              } else {
                const extracted = extractTextareaSelection(
                  update.state.doc.sliceString(0, update.state.doc.length, '\n'),
                  main.from,
                  main.to,
                  propsRef.current.notePath,
                );
                propsRef.current.onSelectionChange(extracted);
              }
            }
            if (update.viewportChanged || update.geometryChanged || update.docChanged) {
              scheduleReportTopLine(update.view);
            }
          }),
          EditorView.domEventHandlers({
            scroll(_event, view) {
              scheduleReportTopLine(view);
              return false;
            },
            paste(event, view) {
              const images = extractImageFilesFromDataTransfer(event.clipboardData);
              if (images.length === 0) return false;
              event.preventDefault();
              const sel = view.state.selection.main;
              void uploadAndInsertImages(view, images, sel.from, sel.to);
              return true;
            },
            dragover(event) {
              const dt = event.dataTransfer;
              if (!dt || !Array.from(dt.types).includes('Files')) return false;
              event.preventDefault();
              dt.dropEffect = 'copy';
              setDragOver(true);
              return true;
            },
            dragleave(event, view) {
              const related = event.relatedTarget as Node | null;
              if (!related || !view.dom.contains(related)) {
                setDragOver(false);
              }
              return false;
            },
            drop(event, view) {
              setDragOver(false);
              const images = extractImageFilesFromDataTransfer(event.dataTransfer);
              if (images.length === 0) return false;
              event.preventDefault();
              const pos =
                view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
                view.state.selection.main.head;
              void uploadAndInsertImages(view, images, pos, pos);
              return true;
            },
          }),
        ],
      });

      const initialPos = initialCursorAfterFrontmatter(baseState.doc);
      if (initialPos === 0) return baseState;
      return baseState.update({ selection: { anchor: initialPos } }).state;
    };

    // Mount once and reset state whenever the active `notePath` changes.
    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      if (!viewRef.current) {
        const state = createEditorState(propsRef.current);
        lastContentRef.current = propsRef.current.content;
        mountedNotePathRef.current = propsRef.current.notePath;
        lastTopLineRef.current = 1;
        viewRef.current = new EditorView({ state, parent: host });
        scheduleReportTopLine(viewRef.current);
      } else if (mountedNotePathRef.current !== props.notePath) {
        const state = createEditorState(propsRef.current);
        lastContentRef.current = propsRef.current.content;
        mountedNotePathRef.current = props.notePath;
        lastTopLineRef.current = 1;
        viewRef.current.setState(state);
        scheduleReportTopLine(viewRef.current);
      }
    }, [props.notePath]);

    // Attach a direct scroll listener on CM6's scrollDOM because `scroll` does not bubble.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const scroller = view.scrollDOM;
      const onScroll = (): void => {
        scheduleReportTopLine(view);
      };
      scroller.addEventListener('scroll', onScroll, { passive: true });
      return () => scroller.removeEventListener('scroll', onScroll);
    }, [props.notePath]);

    // Cleanup on unmount
    useEffect(
      () => () => {
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        if (viewRef.current) {
          viewRef.current.destroy();
          viewRef.current = null;
        }
      },
      [],
    );

    // Toggle Live vs Source decorations smoothly via Compartment (preserves undo & cursor).
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: modeCompartmentRef.current.reconfigure(
          props.mode === 'live' ? livePreviewDecorationsExtension() : [],
        ),
      });
      // Re-measure document top padding and line heights when switching Live <-> Source typography.
      view.requestMeasure();
    }, [props.mode]);

    // Propagate updated vault entries, embedded notes, aliases, index notes, and tags.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: [
          setLivePreviewContextEffect.of(buildLiveContext(propsRef.current)),
          setAutocompleteDataEffect.of({
            notes: props.indexNotes,
            tags: props.vaultTags,
            entries: props.entries,
            sourcePath: props.notePath,
          }),
        ],
      });
    }, [
      props.vaultId,
      props.notePath,
      props.entries,
      props.indexNotes,
      props.vaultTags,
      props.aliasesByPath,
      props.embeddedNotes,
      props.resolveDownloadUrl,
    ]);

    // Sync external content changes (e.g. conflict Reload) without firing `onChange`.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (props.content === lastContentRef.current) return;
      if (serializeEditorDoc(view.state) === props.content) {
        lastContentRef.current = props.content;
        return;
      }
      lastContentRef.current = props.content;
      const specs = buildExternalContentSpecs(
        view.state,
        lineSepCompartmentRef.current,
        props.content,
        { anchor: view.state.selection.main.anchor },
        remoteUpdateAnnotation.of(true),
      );
      for (const spec of specs) {
        view.dispatch(spec);
      }
    }, [props.content]);

    useImperativeHandle(
      ref,
      () => ({
        getSelection: () => {
          const view = viewRef.current;
          if (!view) return { start: 0, end: 0 };
          const main = view.state.selection.main;
          return { start: main.from, end: main.to };
        },
        getScrollTop: () => viewRef.current?.scrollDOM.scrollTop ?? 0,
        getTopVisibleLine: () => (viewRef.current ? readTopVisibleLine(viewRef.current) : 1),
        hasFocus: () => viewRef.current?.hasFocus ?? false,
        applyExternalContent: (nextContent, cursor, scrollTop, restoreFocus) => {
          const view = viewRef.current;
          if (!view) return;
          lastContentRef.current = nextContent;
          const specs = buildExternalContentSpecs(
            view.state,
            lineSepCompartmentRef.current,
            nextContent,
            { anchor: cursor.start, head: cursor.end },
            remoteUpdateAnnotation.of(true),
          );
          for (const spec of specs) {
            view.dispatch(spec);
          }
          requestAnimationFrame(() => {
            if (viewRef.current !== view) return;
            view.scrollDOM.scrollTop = scrollTop;
            if (restoreFocus && !view.hasFocus) {
              view.focus();
            }
          });
        },
        scrollToHeading: (heading) => {
          const view = viewRef.current;
          if (!view) return;
          const targetSlug = headingSlug(heading);
          const targetLower = heading.trim().toLowerCase();
          const headings = extractDocHeadings(view.state.doc);
          const hit = headings.find(
            (h) => h.slug === targetSlug || h.text.toLowerCase() === targetLower,
          );
          if (!hit) return;
          view.dispatch({
            selection: { anchor: hit.from },
            effects: EditorView.scrollIntoView(hit.from, { y: 'start', yMargin: 16 }),
          });
        },
        scrollToLine: (lineNumber) => {
          const view = viewRef.current;
          if (!view) return;
          const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
          const line = view.state.doc.line(clamped);
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 16 }),
          });
          // Live Preview can re-measure offscreen widgets/wrapping after jumping far
          // in a long document; refine scrollTop on the next frame so the target
          // heading sits cleanly at the top edge.
          requestAnimationFrame(() => {
            if (viewRef.current !== view) return;
            try {
              const targetPos = Math.min(line.from, view.state.doc.length);
              const block = view.lineBlockAt(targetPos);
              const desired = Math.max(0, block.top - 16);
              const maxScroll = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight);
              const clampedScroll = Math.min(desired, maxScroll);
              if (Math.abs(view.scrollDOM.scrollTop - clampedScroll) > 8) {
                view.scrollDOM.scrollTop = clampedScroll;
              }
            } catch {
              /* ignore if view state changed mid-frame */
            }
          });
        },
        focus: () => {
          viewRef.current?.focus();
        },
      }),
      [],
    );

    return (
      <div
        className={`cm-notes-editor cm-notes-mode-${props.mode}${dragOver ? ' drag-over' : ''}`}
        data-editor-mode={props.mode}
      >
        {uploadingCount > 0 && (
          <div className="cm-notes-upload-toast" role="status" aria-live="polite">
            Uploading {uploadingCount === 1 ? 'image' : `${uploadingCount} images`}…
          </div>
        )}
        <div ref={hostRef} className="cm-notes-host" />
      </div>
    );
  },
);

export default CodeMirrorNoteEditor;
