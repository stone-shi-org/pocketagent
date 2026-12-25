import { createContext, useContext, useState } from 'react';
import type { CoderPadStatusSummary, NotePromptContext } from '@pocketagent/protocol';
import type { PromptFileChip } from '../agent/transcript.js';
import { formatFileSize, type PendingFile } from '../agent/file-attachment.js';
import { formatSelectionChipLabel, type ActiveNoteContext } from '../notes/note-context.js';
import {
  inferQuickLookMimeType,
  quickLookResultToFile,
  supportsQuickLookMarkup,
} from '../agent/quick-look.js';
import { nativeBridge } from '../native-bridge.js';
import { CopyButton } from './CopyButton.js';
import { Icon } from './Icon.js';

/**
 * PA-136: turns a landed file's path into a link, or `null` for "no link".
 * Provided by the page, because only the page knows what can serve the file:
 * a Pocket Agent's uploads sit in its `artifacts/` and have a download route,
 * a coding agent's sit in the user's own repository and have none (the chip
 * offers to copy the path instead). A context, so the transcript's three
 * layers of components need not each thread a prop they never read.
 */
export const AttachmentHrefContext = createContext<((path: string) => string | null) | null>(null);

/**
 * Turns an `artifact:<name>` reference in a reply into the artifact route's URL
 * (`agent/artifact-refs.ts`). Only a Pocket Agent chat provides one; elsewhere
 * a reference renders as the file name. Must be a stable function: the
 * markdown renderer caches one `marked` instance per resolver.
 */
export const ArtifactHrefContext = createContext<((name: string) => string | null) | null>(null);

/**
 * Turns a local image path in a coding session or saved conversation reply into
 * the host-scoped `/api/sessions/:id/file` or `/api/conversations/:id/file` URL
 * (`agent/session-image-refs.ts`). Must be a stable function: the markdown
 * renderer caches one `marked` instance per resolver.
 */
export const SessionImageHrefContext = createContext<((filePath: string) => string | null) | null>(null);

/**
 * PA-351: Optional callback receiving an annotated `File` returned from native iOS/iPadOS
 * Quick Look Apple Pencil Markup so chat views can drop it straight back into `PromptBox`.
 * Strict no-op in regular browsers (`nativeBridge.capabilities.quickLook === false`).
 */
export const QuickLookMarkupContext = createContext<((file: File) => void) | null>(null);

/** The files a sent user turn attached, under its header. */
export function SentFileChips({ files }: { files: readonly PromptFileChip[] }): JSX.Element {
  const hrefFor = useContext(AttachmentHrefContext);
  const onAnnotatedFile = useContext(QuickLookMarkupContext);
  const canQuickLook = nativeBridge.capabilities.quickLook;
  return (
    <div className="file-chip-row" aria-label="Attached files">
      {files.map((file) => {
        const href = hrefFor?.(file.path) ?? null;
        const qlMime = canQuickLook && href ? inferQuickLookMimeType(file.name, file.mediaType) : null;
        const size = file.size !== undefined ? formatFileSize(file.size) : null;
        // PA-137: whether the agent could read a document's text, so a reply
        // that ignores a scan is explained by the chip rather than a mystery.
        const read =
          file.extractError !== undefined
            ? 'text not readable'
            : file.extractedChars !== undefined
              ? `text read${file.truncated ? ' (partly)' : ''}`
              : null;
        const detail = [size, read].filter(Boolean).join(' · ') || null;
        const title = file.extractError ? `${file.path}\n${file.extractError}` : file.path;
        const body = (
          <>
            <Icon name="file" size={15} />
            <span className="file-chip-name">{file.name}</span>
            {detail && <span className="file-chip-detail">{detail}</span>}
          </>
        );
        return (
          <span key={file.path} className="file-chip" title={title}>
            {href ? (
              <a className="file-chip-link" href={href} target="_blank" rel="noreferrer" download={file.name}>
                {body}
              </a>
            ) : (
              <span className="file-chip-link">{body}</span>
            )}
            {qlMime && href && (
              <button
                type="button"
                className="file-chip-quicklook"
                aria-label={`Open ${file.name} in Quick Look`}
                title={
                  onAnnotatedFile && supportsQuickLookMarkup(qlMime)
                    ? 'Open in Quick Look & Markup'
                    : 'Open in Quick Look'
                }
                onClick={() => {
                  void nativeBridge
                    .openQuickLook({
                      url: href,
                      filename: file.name,
                      mimeType: qlMime,
                      allowMarkup: Boolean(onAnnotatedFile) && supportsQuickLookMarkup(qlMime),
                    })
                    .then((result) => {
                      if (!onAnnotatedFile) return;
                      const annotated = quickLookResultToFile(result);
                      if (annotated) onAnnotatedFile(annotated);
                    });
                }}
              >
                <Icon name="eye" size={13} />
              </button>
            )}
            {!href && <CopyButton text={file.path} label="Copy path" />}
          </span>
        );
      })}
    </div>
  );
}

/** The files waiting in the composer, with their upload state. */
export function PendingFileChips({
  files,
  onRemove,
}: {
  files: readonly PendingFile[];
  onRemove: (localId: string) => void;
}): JSX.Element {
  return (
    <div className="file-chip-row pending" aria-label="Files to send">
      {files.map((file) => (
        <span
          key={file.localId}
          className={`file-chip ${file.state}`}
          title={file.error ?? `${file.name} — ${formatFileSize(file.size)}`}
        >
          <span className="file-chip-link">
            <Icon name="file" size={15} />
            <span className="file-chip-name">{file.name}</span>
            <span className="file-chip-detail">
              {file.state === 'uploading' ? 'Uploading…' : file.state === 'error' ? 'Failed' : formatFileSize(file.size)}
            </span>
          </span>
          <button
            type="button"
            className="file-chip-remove"
            onClick={() => onRemove(file.localId)}
            aria-label={`Remove ${file.name}`}
          >
            <Icon name="close" size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

function noteBasename(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx >= 0 ? relPath.slice(idx + 1) : relPath;
}

function noteDirname(relPath: string): string | null {
  const idx = relPath.lastIndexOf('/');
  return idx > 0 ? relPath.slice(0, idx) : null;
}

/**
 * PA-191 (Notes 4): Visible, removable IDE-style context chips shown above the
 * vault chat composer for the currently open note and any active text selection.
 */
export function PendingNoteContextChips({
  context,
  onDismissNote,
  onDismissSelection,
  onRestoreNote,
}: {
  context: ActiveNoteContext;
  onDismissNote?: () => void;
  onDismissSelection?: () => void;
  onRestoreNote?: () => void;
}): JSX.Element | null {
  const [previewOpen, setPreviewOpen] = useState(false);

  const showNoteChip = Boolean(context.notePath && context.includeNotePath);
  const showRestore = Boolean(context.notePath && !context.includeNotePath && onRestoreNote);
  const showSelectionChip = Boolean(context.includeSelection && context.selection && context.selection.text.length > 0);
  const nbPage = context.includeNotePath ? context.notebookPage ?? null : null;

  if (!showNoteChip && !showRestore && !showSelectionChip && !nbPage) return null;

  const sel = showSelectionChip ? context.selection! : null;
  const selLabel = sel ? formatSelectionChipLabel(sel) : '';
  const noteDir = showNoteChip && context.notePath ? noteDirname(context.notePath) : null;

  return (
    <div className="note-context-chips-wrap">
      <div className="file-chip-row pending note-context-chip-row" aria-label="Current note context">
        {showNoteChip && context.notePath && (
          <span
            className="file-chip ready note-context-chip"
            title={`Current note attached to prompt: ${context.notePath}`}
          >
            <span className="file-chip-link">
              <Icon name="book" size={14} />
              <span className="file-chip-name">{noteBasename(context.notePath)}</span>
              {noteDir && <span className="file-chip-detail">{noteDir}</span>}
            </span>
            {onDismissNote && (
              <button
                type="button"
                className="file-chip-remove"
                onClick={onDismissNote}
                aria-label={`Remove current note context (${context.notePath})`}
                title="Remove current note from prompt"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </span>
        )}
        {showSelectionChip && sel && (
          <span
            className="file-chip ready note-context-chip note-selection-chip"
            title={`Selected text attached to prompt (${selLabel}). Click to preview.`}
          >
            <button
              type="button"
              className="file-chip-link note-selection-preview-btn"
              onClick={() => setPreviewOpen((v) => !v)}
              aria-expanded={previewOpen}
            >
              <Icon name="code" size={14} />
              <span className="file-chip-name">Selection</span>
              <span className="file-chip-detail">
                {selLabel}
                {sel.truncatedChars ? ' · truncated' : ''}
              </span>
            </button>
            {onDismissSelection && (
              <button
                type="button"
                className="file-chip-remove"
                onClick={() => {
                  setPreviewOpen(false);
                  onDismissSelection();
                }}
                aria-label="Remove selection context"
                title="Remove selected text from prompt"
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </span>
        )}
        {nbPage && (
          <span
            className="file-chip ready note-context-chip note-page-chip"
            data-testid="pending-notebook-page-chip"
            title={`Current planner page attached: page ${nbPage.page}${nbPage.date ? ` (${nbPage.date})` : ''}`}
          >
            <span className="file-chip-link">
              <Icon name="calendar" size={14} />
              <span className="file-chip-name">Page {nbPage.page}</span>
              {(nbPage.date || nbPage.view) && (
                <span className="file-chip-detail">
                  {[nbPage.date, nbPage.view].filter(Boolean).join(' · ')}
                </span>
              )}
            </span>
          </span>
        )}
        {showRestore && context.notePath && onRestoreNote && (
          <button
            type="button"
            className="note-context-restore-btn"
            onClick={onRestoreNote}
            title={`Re-attach ${context.notePath} to this prompt`}
          >
            <Icon name="plus" size={12} />
            <span>Current note</span>
          </button>
        )}
      </div>
      {previewOpen && sel && (
        <div className="note-selection-preview" role="region" aria-label="Selected text preview">
          <div className="note-selection-preview-head">
            <span>
              {sel.notePath ?? context.notePath ?? 'Selection'} · {selLabel}
              {sel.truncatedChars ? ` (${sel.truncatedChars.toLocaleString()} chars omitted)` : ''}
            </span>
            <button
              type="button"
              className="note-selection-preview-close"
              onClick={() => setPreviewOpen(false)}
              aria-label="Close selection preview"
            >
              Hide
            </button>
          </div>
          <pre className="note-selection-preview-body">{sel.text}</pre>
        </div>
      )}
    </div>
  );
}

/**
 * PA-191 (Notes 4): Visible context chips rendered under a sent user turn in
 * `Transcript`, parsed back out of the prompt text so live turns and replayed
 * history stay identical and never hide what the agent received.
 */
export function SentNoteContextChips({
  context,
  onOpenNote,
}: {
  context: NotePromptContext;
  onOpenNote?: (relPath: string) => void;
}): JSX.Element | null {
  const [selectionOpen, setSelectionOpen] = useState(false);

  if (!context.notePath && !context.selection && !context.notebookPage) return null;
  const sel = context.selection;
  const selLabel = sel ? formatSelectionChipLabel(sel) : '';
  const noteDir = context.notePath ? noteDirname(context.notePath) : null;
  const nbPage = context.notebookPage ?? null;

  return (
    <div className="note-context-sent-wrap">
      <div className="file-chip-row note-context-chip-row" aria-label="Note context sent">
        {context.notePath && (
          <span className="file-chip note-context-chip" title={context.notePath}>
            {onOpenNote ? (
              <button
                type="button"
                className="file-chip-link note-context-open-btn"
                onClick={() => onOpenNote(context.notePath!)}
                title={`Open ${context.notePath}`}
              >
                <Icon name="book" size={14} />
                <span className="file-chip-name">{noteBasename(context.notePath)}</span>
                {noteDir && <span className="file-chip-detail">{noteDir}</span>}
              </button>
            ) : (
              <span className="file-chip-link">
                <Icon name="book" size={14} />
                <span className="file-chip-name">{noteBasename(context.notePath)}</span>
                {noteDir && <span className="file-chip-detail">{noteDir}</span>}
              </span>
            )}
          </span>
        )}
        {nbPage && (
          <span className="file-chip note-context-chip note-page-chip" title={`Planner page ${nbPage.page}`}>
            <span className="file-chip-link">
              <Icon name="calendar" size={14} />
              <span className="file-chip-name">Page {nbPage.page}</span>
              {(nbPage.date || nbPage.view) && (
                <span className="file-chip-detail">
                  {[nbPage.date, nbPage.view].filter(Boolean).join(' · ')}
                </span>
              )}
            </span>
          </span>
        )}
        {sel && (
          <span className="file-chip note-context-chip note-selection-chip">
            <button
              type="button"
              className="file-chip-link note-selection-preview-btn"
              onClick={() => setSelectionOpen((v) => !v)}
              aria-expanded={selectionOpen}
              title="Toggle selected text that was included in the prompt"
            >
              <Icon name="code" size={14} />
              <span className="file-chip-name">Selection</span>
              <span className="file-chip-detail">
                {selLabel}
                {sel.truncatedChars ? ' · truncated' : ''}
              </span>
            </button>
          </span>
        )}
      </div>
      {selectionOpen && sel && (
        <pre className="note-selection-preview-body sent">{sel.text}</pre>
      )}
    </div>
  );
}

/**
 * Live CoderPad.io browser-context status chip rendered in the composer's
 * context strip so the user knows the AI can inspect their active CoderPad
 * workspace via `get_coderpad_snapshot`.
 */
export function CoderPadContextChip({
  coderpad,
}: {
  coderpad: CoderPadStatusSummary;
}): JSX.Element | null {
  if (!coderpad.connected) return null;

  const activeName = coderpad.activeFile ? noteBasename(coderpad.activeFile) : null;
  const detailParts: string[] = [];
  if (coderpad.filesCount > 0) {
    detailParts.push(`${coderpad.filesCount} ${coderpad.filesCount === 1 ? 'file' : 'files'}`);
  }
  if (coderpad.hasProgramOutput) {
    detailParts.push('output');
  }

  const titleLines: string[] = ['Live CoderPad.io context synced — ask AI about your code anytime.'];
  if (coderpad.activeFile) titleLines.push(`Active file: ${coderpad.activeFile}`);
  if (coderpad.filesCount > 0) {
    titleLines.push(
      `Synced files: ${coderpad.filesCount}${
        coderpad.projectFilesCount > coderpad.filesCount
          ? ` / ${coderpad.projectFilesCount} in project`
          : ''
      }`,
    );
  }
  if (coderpad.hasProgramOutput) titleLines.push('Program Output captured');
  if (coderpad.hasTerminalOutput) titleLines.push('Terminal Output captured');
  if (coderpad.padUrl) titleLines.push(coderpad.padUrl);

  return (
    <span
      className="file-chip ready coderpad-context-chip"
      data-testid="coderpad-context-chip"
      title={titleLines.join('\n')}
    >
      <span className="file-chip-link">
        <span className="coderpad-context-dot" aria-hidden="true" />
        <Icon name="code" size={14} />
        <span className="file-chip-name">{activeName ? `CoderPad: ${activeName}` : 'CoderPad'}</span>
        {detailParts.length > 0 && (
          <span className="file-chip-detail">{detailParts.join(' · ')}</span>
        )}
      </span>
    </span>
  );
}
