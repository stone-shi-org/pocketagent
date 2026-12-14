import { useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  INK_PLANNER_DEFAULT_SIZE_PT,
  MAX_INK_NOTEBOOK_PDF_BYTES,
  type DocFileEntry,
  type InkNotebookCreateResponse,
  type InkPaperOrientation,
  type InkPaperSizePreset,
  type InkPaperTemplate,
  type InkPlannerTemplateStyle,
  type InkPlannerWeekStart,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import { Icon } from './Icon.js';

/**
 * PA-296 / PA-300 (Epic PA-295): Modal dialog to create a new ink notebook:
 * - Import PDF (upload local PDF copied once, never modified)
 * - Use vault PDF (reference an existing PDF already stored in the vault)
 * - Planner (generated): open-ended year/month/week/day vector template with
 *   native layout regions and date-keyed sparse page storage
 * - Blank / Paper: blank, lined, grid, or dotted pages in A4, Letter, iPad, or custom size
 */

export type CreateNotebookRequestPayload =
  | { kind: 'upload'; name: string; dir: string; file: File }
  | { kind: 'existing'; name: string; dir: string; existingPdfPath: string }
  | {
      kind: 'planner';
      name: string;
      dir: string;
      template: InkPlannerTemplateStyle;
      startYear: number;
      weekStart: InkPlannerWeekStart;
      defaultSize: [number, number];
    }
  | {
      kind: 'paper';
      name: string;
      dir: string;
      template: InkPaperTemplate;
      sizePreset: InkPaperSizePreset;
      orientation: InkPaperOrientation;
      customSize?: [number, number];
      initialPages: number;
    };

export async function submitCreateNotebookPayload(
  client: ApiClient,
  vaultId: string,
  payload: CreateNotebookRequestPayload,
): Promise<InkNotebookCreateResponse> {
  if (payload.kind === 'upload') {
    return client.importInkNotebookPdf(vaultId, payload.file, {
      ...(payload.dir ? { dir: payload.dir } : {}),
      name: payload.name,
    });
  }
  if (payload.kind === 'existing') {
    return client.createInkNotebookFromPdf(vaultId, {
      existingPdfPath: payload.existingPdfPath,
      ...(payload.dir ? { dir: payload.dir } : {}),
      name: payload.name,
    });
  }
  if (payload.kind === 'planner') {
    return client.createInkNotebook(vaultId, {
      kind: 'planner',
      name: payload.name,
      ...(payload.dir ? { dir: payload.dir } : {}),
      template: payload.template,
      startYear: payload.startYear,
      weekStart: payload.weekStart,
      defaultSize: payload.defaultSize,
    });
  }
  return client.createInkNotebook(vaultId, {
    kind: 'paper',
    name: payload.name,
    ...(payload.dir ? { dir: payload.dir } : {}),
    template: payload.template,
    sizePreset: payload.sizePreset,
    orientation: payload.orientation,
    ...(payload.sizePreset === 'custom' && payload.customSize ? { customSize: payload.customSize } : {}),
    initialPages: payload.initialPages,
  });
}

export type NewNotebookDialogMode = 'upload' | 'planner' | 'paper' | 'existing';

export interface NewNotebookDialogProps {
  initialFolder: string;
  entries: readonly DocFileEntry[];
  /** Optional initial creation tab (defaults to `'upload'` to preserve existing PDF import workflows). */
  initialMode?: NewNotebookDialogMode;
  onClose: () => void;
  onSubmit: (payload: CreateNotebookRequestPayload) => Promise<void>;
}

type DialogMode = NewNotebookDialogMode;

const PLANNER_SIZE_OPTIONS: ReadonlyArray<{ id: string; label: string; size: [number, number] }> = [
  { id: 'ipad-landscape', label: 'iPad Landscape (2048×1536 pt)', size: [INK_PLANNER_DEFAULT_SIZE_PT[0], INK_PLANNER_DEFAULT_SIZE_PT[1]] },
  { id: 'a4-landscape', label: 'A4 Landscape (842×595 pt)', size: [841.89, 595.28] },
  { id: 'letter-landscape', label: 'Letter Landscape (792×612 pt)', size: [792, 612] },
];

function stripPdfExt(name: string): string {
  return name.replace(/\.pdf$/i, '').trim();
}

export function NewNotebookDialog({
  initialFolder,
  entries,
  initialMode = 'upload',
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

  // Keep 'upload' as default tab so existing PDF import workflows/demos remain unchanged.
  const [mode, setMode] = useState<DialogMode>(initialMode);
  const [name, setName] = useState('');
  const [dir, setDir] = useState(initialFolder);
  const [file, setFile] = useState<File | null>(null);
  const [existingPdfPath, setExistingPdfPath] = useState(existingPdfs[0] ?? '');

  // Generated planner options
  const defaultYear = Math.max(2026, new Date().getFullYear());
  const [plannerYear, setPlannerYear] = useState(String(defaultYear));
  const [plannerWeekStart, setPlannerWeekStart] = useState<InkPlannerWeekStart>('sunday');
  const [plannerTemplate, setPlannerTemplate] = useState<InkPlannerTemplateStyle>('pro-daily');
  const [plannerSizeId, setPlannerSizeId] = useState<string>('ipad-landscape');

  // Blank / paper notebook options
  const [paperTemplate, setPaperTemplate] = useState<InkPaperTemplate>('lined');
  const [paperSizePreset, setPaperSizePreset] = useState<InkPaperSizePreset>('a4');
  const [paperOrientation, setPaperOrientation] = useState<InkPaperOrientation>('portrait');
  const [customWidthPt, setCustomWidthPt] = useState('612');
  const [customHeightPt, setCustomHeightPt] = useState('792');
  const [initialPages, setInitialPages] = useState('1');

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

    if (mode === 'existing') {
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
      return;
    }

    if (mode === 'planner') {
      const yearNum = Number(plannerYear);
      if (!Number.isInteger(yearNum) || yearNum < 1970 || yearNum > 2100) {
        setError('Enter a valid starting year between 1970 and 2100.');
        return;
      }
      const sizeOpt = PLANNER_SIZE_OPTIONS.find((s) => s.id === plannerSizeId) ?? PLANNER_SIZE_OPTIONS[0]!;
      setBusy(true);
      try {
        await onSubmit({
          kind: 'planner',
          name: trimmedName,
          dir,
          template: plannerTemplate,
          startYear: yearNum,
          weekStart: plannerWeekStart,
          defaultSize: sizeOpt.size,
        });
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to create planner notebook.');
      } finally {
        setBusy(false);
      }
      return;
    }

    // mode === 'paper'
    const pagesCount = Math.max(1, Math.min(50, Math.trunc(Number(initialPages) || 1)));
    let customSize: [number, number] | undefined;
    if (paperSizePreset === 'custom') {
      const w = Number(customWidthPt);
      const h = Number(customHeightPt);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 100 || h < 100 || w > 20_000 || h > 20_000) {
        setError('Custom paper dimensions must be between 100 and 20,000 pt.');
        return;
      }
      customSize = [w, h];
    }

    setBusy(true);
    try {
      await onSubmit({
        kind: 'paper',
        name: trimmedName,
        dir,
        template: paperTemplate,
        sizePreset: paperSizePreset,
        orientation: paperOrientation,
        ...(customSize ? { customSize } : {}),
        initialPages: pagesCount,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create paper notebook.');
    } finally {
      setBusy(false);
    }
  };

  const canSubmit =
    !busy &&
    Boolean(name.trim()) &&
    (mode === 'upload' ? Boolean(file) : mode === 'existing' ? Boolean(existingPdfPath) : true);

  const dialog = (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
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
          <div className="ink-nb-create-tabs" role="tablist" aria-label="Notebook type">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'upload'}
              className={`notes-btn small${mode === 'upload' ? ' active' : ''}`}
              disabled={busy}
              data-testid="ink-nb-tab-upload"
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
              aria-selected={mode === 'planner'}
              className={`notes-btn small${mode === 'planner' ? ' active' : ''}`}
              disabled={busy}
              data-testid="ink-nb-tab-planner"
              onClick={() => {
                setMode('planner');
                setError(null);
                if (!name.trim()) {
                  setName(`${plannerYear || defaultYear} Planner`);
                }
              }}
            >
              Planner (generated)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'paper'}
              className={`notes-btn small${mode === 'paper' ? ' active' : ''}`}
              disabled={busy}
              data-testid="ink-nb-tab-paper"
              onClick={() => {
                setMode('paper');
                setError(null);
                if (!name.trim()) {
                  setName('Notebook');
                }
              }}
            >
              Blank / Paper
            </button>
            {existingPdfs.length > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'existing'}
                className={`notes-btn small${mode === 'existing' ? ' active' : ''}`}
                disabled={busy}
                data-testid="ink-nb-tab-existing"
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
            )}
          </div>

          {mode === 'upload' && (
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
          )}

          {mode === 'existing' && (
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

          {mode === 'planner' && (
            <div className="ink-nb-template-options" data-testid="ink-nb-planner-options">
              <div className="ink-nb-form-row">
                <label className="notes-field">
                  <span>Starting year</span>
                  <input
                    type="number"
                    min={1970}
                    max={2100}
                    value={plannerYear}
                    disabled={busy}
                    data-testid="ink-nb-planner-year"
                    onChange={(e) => setPlannerYear(e.target.value)}
                  />
                </label>
                <label className="notes-field">
                  <span>Week starts on</span>
                  <select
                    value={plannerWeekStart}
                    disabled={busy}
                    data-testid="ink-nb-planner-week-start"
                    onChange={(e) => setPlannerWeekStart(e.target.value as InkPlannerWeekStart)}
                  >
                    <option value="sunday">Sunday</option>
                    <option value="monday">Monday</option>
                  </select>
                </label>
              </div>
              <div className="ink-nb-form-row">
                <label className="notes-field">
                  <span>Day layout</span>
                  <select
                    value={plannerTemplate}
                    disabled={busy}
                    data-testid="ink-nb-planner-template"
                    onChange={(e) => setPlannerTemplate(e.target.value as InkPlannerTemplateStyle)}
                  >
                    <option value="pro-daily">Pro Daily (Schedule · Top Priorities · To Do · Notes)</option>
                    <option value="classic">Classic (Schedule · Notes)</option>
                  </select>
                </label>
                <label className="notes-field">
                  <span>Paper size</span>
                  <select
                    value={plannerSizeId}
                    disabled={busy}
                    data-testid="ink-nb-planner-size"
                    onChange={(e) => setPlannerSizeId(e.target.value)}
                  >
                    {PLANNER_SIZE_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="ink-nb-form-hint">
                Vector year, month, week &amp; day views with native links and layout regions. Rolls into future years automatically; files are created only for pages you write on.
              </p>
            </div>
          )}

          {mode === 'paper' && (
            <div className="ink-nb-template-options" data-testid="ink-nb-paper-options">
              <div className="ink-nb-form-row">
                <label className="notes-field">
                  <span>Page template</span>
                  <select
                    value={paperTemplate}
                    disabled={busy}
                    data-testid="ink-nb-paper-template"
                    onChange={(e) => setPaperTemplate(e.target.value as InkPaperTemplate)}
                  >
                    <option value="blank">Blank</option>
                    <option value="lined">Lined</option>
                    <option value="grid">Grid</option>
                    <option value="dotted">Dotted</option>
                  </select>
                </label>
                <label className="notes-field">
                  <span>Initial pages</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={initialPages}
                    disabled={busy}
                    data-testid="ink-nb-paper-pages"
                    onChange={(e) => setInitialPages(e.target.value)}
                  />
                </label>
              </div>
              <div className="ink-nb-form-row">
                <label className="notes-field">
                  <span>Paper size</span>
                  <select
                    value={paperSizePreset}
                    disabled={busy}
                    data-testid="ink-nb-paper-size"
                    onChange={(e) => setPaperSizePreset(e.target.value as InkPaperSizePreset)}
                  >
                    <option value="a4">A4 (595×842 pt)</option>
                    <option value="letter">Letter (612×792 pt)</option>
                    <option value="ipad">iPad (1536×2048 pt)</option>
                    <option value="custom">Custom…</option>
                  </select>
                </label>
                {paperSizePreset !== 'custom' && (
                  <label className="notes-field">
                    <span>Orientation</span>
                    <select
                      value={paperOrientation}
                      disabled={busy}
                      data-testid="ink-nb-paper-orientation"
                      onChange={(e) => setPaperOrientation(e.target.value as InkPaperOrientation)}
                    >
                      <option value="portrait">Portrait</option>
                      <option value="landscape">Landscape</option>
                    </select>
                  </label>
                )}
              </div>
              {paperSizePreset === 'custom' && (
                <div className="ink-nb-form-row">
                  <label className="notes-field">
                    <span>Width (pt)</span>
                    <input
                      type="number"
                      min={100}
                      max={20000}
                      value={customWidthPt}
                      disabled={busy}
                      data-testid="ink-nb-paper-custom-width"
                      onChange={(e) => setCustomWidthPt(e.target.value)}
                    />
                  </label>
                  <label className="notes-field">
                    <span>Height (pt)</span>
                    <input
                      type="number"
                      min={100}
                      max={20000}
                      value={customHeightPt}
                      disabled={busy}
                      data-testid="ink-nb-paper-custom-height"
                      onChange={(e) => setCustomHeightPt(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          <label className="notes-field">
            <span>Notebook name</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={mode === 'planner' ? '2027 Planner' : mode === 'paper' ? 'Sketchbook' : '2026 Planner'}
              disabled={busy}
              autoFocus={mode !== 'upload'}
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
              disabled={!canSubmit}
              data-testid="ink-nb-create-submit"
            >
              {busy ? (mode === 'upload' ? 'Importing…' : 'Creating…') : 'Create notebook'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}
