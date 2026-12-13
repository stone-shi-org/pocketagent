import { useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { MAX_INK_NOTEBOOK_PDF_BYTES, type DocFileEntry } from '@pocketagent/protocol';
import { Icon } from './Icon.js';

/**
 * PA-296 (Epic PA-295, Ink Notebooks 1): Modal dialog to create a new
 * PDF-backed ink notebook (`<name>.ink.md` + `<name>.ink/`) by either importing
 * a local PDF file (copied once beside the notebook) or linking an existing PDF
 * already stored in the vault.
 */

export type CreateNotebookRequestPayload =
  | { kind: 'upload'; name: string; dir: string; file: File }
  | { kind: 'existing'; name: string; dir: string; existingPdfPath: string };

export interface NewNotebookDialogProps {
  initialFolder: string;
  entries: readonly DocFileEntry[];
  onClose: () => void;
  onSubmit: (payload: CreateNotebookRequestPayload) => Promise<void>;
}

function stripPdfExt(name: string): string {
  return name.replace(/\.pdf$/i, '').trim();
}

export function NewNotebookDialog({
  initialFolder,
  entries,
  onClose,
  onSubmit,
}: NewNotebookDialogProps): JSX.Element {
  const allFolders = useMemo(
    () =>
      entries
        .filter((e) => e.isDir && !e.path.toLowerCase().endsWith('.ink'))
        .map((e) => e.path)
        .sort((a, b) => a.localeCompare(b)),
    [entries],
  );
  const existingPdfs = useMemo(
    () =>
      entries
        .filter((e) => !e.isDir && e.path.toLowerCase().endsWith('.pdf'))
        .map((e) => e.path)
        .sort((a, b) => a.localeCompare(b)),
    [entries],
  );

  const [mode, setMode] = useState<'upload' | 'existing'>('upload');
  const [name, setName] = useState('');
  const [dir, setDir] = useState(initialFolder);
  const [file, setFile] = useState<File | null>(null);
  const [existingPdfPath, setExistingPdfPath] = useState(existingPdfs[0] ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFilePicked = (picked: File | null): void => {
    setError(null);
    if (!picked) {
      setFile(null);
      return;
    }
    if (picked.size > MAX_INK_NOTEBOOK_PDF_BYTES) {
      setError(
        `PDF is too large (${(picked.size / (1024 * 1024)).toFixed(1)} MB; limit ${Math.round(MAX_INK_NOTEBOOK_PDF_BYTES / (1024 * 1024))} MB).`,
      );
      return;
    }
    setFile(picked);
    if (!name.trim()) {
      setName(stripPdfExt(picked.name));
    }
  };

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Notebook name is required.');
      return;
    }
    if (mode === 'upload') {
      if (!file) {
        setError('Choose a PDF file to import.');
        return;
      }
      setBusy(true);
      try {
        await onSubmit({ kind: 'upload', name: trimmedName, dir, file });
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to import PDF notebook.');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!existingPdfPath) {
      setError('Select an existing PDF in this vault.');
      return;
    }
    setBusy(true);
    try {
      await onSubmit({ kind: 'existing', name: trimmedName, dir, existingPdfPath });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create ink notebook.');
    } finally {
      setBusy(false);
    }
  };

  const dialog = (
    <div className="dialog-backdrop" role="presentation" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !busy) onClose();
    }}>
      <div
        className="dialog notes-small-dialog ink-nb-create-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="New notebook"
      >
        <h2>New ink notebook</h2>
        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}
        <form onSubmit={(e) => void handleSubmit(e)} className="notes-create-form">
          {existingPdfs.length > 0 && (
            <div className="ink-nb-create-tabs" role="tablist" aria-label="Background PDF source">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'upload'}
                className={`notes-btn small${mode === 'upload' ? ' active' : ''}`}
                disabled={busy}
                onClick={() => {
                  setMode('upload');
                  setError(null);
                }}
              >
                Import PDF
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'existing'}
                className={`notes-btn small${mode === 'existing' ? ' active' : ''}`}
                disabled={busy}
                onClick={() => {
                  setMode('existing');
                  setError(null);
                  if (!name.trim() && existingPdfPath) {
                    const base = existingPdfPath.split('/').pop() ?? '';
                    setName(stripPdfExt(base));
                  }
                }}
              >
                Use vault PDF ({existingPdfs.length})
              </button>
            </div>
          )}

          {mode === 'upload' ? (
            <label className="notes-field">
              <span>Background PDF (copied once, never modified)</span>
              <div
                className="ink-nb-pdf-dropzone"
                onDragOver={(e) => {
                  e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const dropped = e.dataTransfer?.files?.[0] ?? null;
                  if (dropped) handleFilePicked(dropped);
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,application/pdf"
                  disabled={busy}
                  data-testid="ink-nb-pdf-file-input"
                  onChange={(e) => handleFilePicked(e.target.files?.[0] ?? null)}
                />
                {file ? (
                  <span className="ink-nb-pdf-picked">
                    <Icon name="notebook" size={14} /> {file.name} ({(file.size / (1024 * 1024)).toFixed(2)} MB)
                  </span>
                ) : (
                  <span className="ink-nb-pdf-hint">Choose or drop a PDF planner or document (up to 50 MB)</span>
                )}
              </div>
            </label>
          ) : (
            <label className="notes-field">
              <span>Existing PDF in vault</span>
              <select
                value={existingPdfPath}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value;
                  setExistingPdfPath(next);
                  if (!name.trim()) {
                    const base = next.split('/').pop() ?? '';
                    setName(stripPdfExt(base));
                  }
                }}
              >
                {existingPdfs.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="notes-field">
            <span>Notebook name</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="2026 Planner"
              disabled={busy}
              autoFocus={mode === 'existing'}
              data-testid="ink-nb-name-input"
            />
          </label>

          <label className="notes-field">
            <span>Folder</span>
            <select
              value={dir}
              onChange={(e) => setDir(e.target.value)}
              disabled={busy}
              data-testid="ink-nb-dir-select"
            >
              <option value="">/ (Vault root)</option>
              {allFolders.map((folder) => (
                <option key={folder} value={folder}>
                  {folder}
                </option>
              ))}
            </select>
          </label>

          <div className="dialog-actions">
            <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={busy || !name.trim() || (mode === 'upload' ? !file : !existingPdfPath)}
              data-testid="ink-nb-create-submit"
            >
              {busy ? 'Importing…' : 'Create notebook'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
