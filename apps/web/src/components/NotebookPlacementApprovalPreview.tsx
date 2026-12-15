import type { InkNotebookRectPt } from '@pocketagent/protocol';

export interface NotebookPlacementPreviewItem {
  index: number;
  page: number;
  date: string | null;
  view: string | null;
  stickerId: string;
  stickerName: string;
  stickerFormat: string;
  thumbnailDataUrl: string | null;
  rect: InkNotebookRectPt;
  labelRect: InkNotebookRectPt | null;
  regionKind: string | null;
}

export interface NotebookTextBoxPreviewItem {
  page: number;
  date: string | null;
  text: string;
  rect: InkNotebookRectPt;
  regionLabel?: string | null;
}

export interface NotebookPreviewPageInfo {
  page: number;
  widthPt: number;
  heightPt: number;
  date: string | null;
  view: string | null;
  regions: Array<{
    id: string;
    kind: string;
    date?: string;
    time?: string;
    label?: string;
    rect: InkNotebookRectPt;
    labelRect?: InkNotebookRectPt;
  }>;
  existingStickers: Array<{
    xPt: number;
    yPt: number;
    widthPt: number;
    heightPt: number;
    name?: string;
  }>;
  existingTextBoxes: Array<{
    xPt: number;
    yPt: number;
    widthPt: number;
    heightPt: number;
    text: string;
  }>;
  strokeBounds: InkNotebookRectPt[];
}

export interface NotebookPlacementPreviewData {
  kind: 'place_stickers' | 'add_text_box';
  vaultName: string;
  notebookPath: string;
  pages: NotebookPreviewPageInfo[];
  placements: NotebookPlacementPreviewItem[];
  textBox: NotebookTextBoxPreviewItem | null;
}

function asRect(v: unknown): InkNotebookRectPt | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (
    typeof o.xPt === 'number' &&
    typeof o.yPt === 'number' &&
    typeof o.widthPt === 'number' &&
    typeof o.heightPt === 'number'
  ) {
    return { xPt: o.xPt, yPt: o.yPt, widthPt: o.widthPt, heightPt: o.heightPt };
  }
  return null;
}

/**
 * PA-297: Extracts structured page/sticker/text-box preview fields from
 * `place_stickers` or `add_notebook_text_box` tool input (preferring server-computed
 * `_notebookPlacementPreview`).
 */
export function notebookPlacementPreviewFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): NotebookPlacementPreviewData | null {
  if (toolName !== 'place_stickers' && toolName !== 'add_notebook_text_box') {
    return null;
  }
  const raw =
    input._notebookPlacementPreview &&
    typeof input._notebookPlacementPreview === 'object' &&
    !Array.isArray(input._notebookPlacementPreview)
      ? (input._notebookPlacementPreview as Record<string, unknown>)
      : null;

  if (!raw) {
    // Graceful fallback before server enrichment
    const notebookPath = typeof input.notebookPath === 'string' ? input.notebookPath : 'Notebook';
    return {
      kind: toolName === 'place_stickers' ? 'place_stickers' : 'add_text_box',
      vaultName: '',
      notebookPath,
      pages: [],
      placements: [],
      textBox:
        toolName === 'add_notebook_text_box' && typeof input.text === 'string'
          ? {
              page: typeof input.page === 'number' ? input.page : 1,
              date: typeof input.date === 'string' ? input.date : null,
              text: input.text,
              rect: { xPt: 48, yPt: 96, widthPt: 220, heightPt: 72 },
            }
          : null,
    };
  }

  const kind = raw.kind === 'add_text_box' ? 'add_text_box' : 'place_stickers';
  const vaultName = typeof raw.vaultName === 'string' ? raw.vaultName : '';
  const notebookPath = typeof raw.notebookPath === 'string' ? raw.notebookPath : 'Notebook';
  const pages = Array.isArray(raw.pages) ? (raw.pages as NotebookPreviewPageInfo[]) : [];
  const placements = Array.isArray(raw.placements)
    ? (raw.placements as NotebookPlacementPreviewItem[])
    : [];
  const rawTb =
    raw.textBox && typeof raw.textBox === 'object' && !Array.isArray(raw.textBox)
      ? (raw.textBox as Record<string, unknown>)
      : null;
  const tbRect = rawTb ? asRect(rawTb.rect) : null;
  const textBox: NotebookTextBoxPreviewItem | null =
    rawTb && tbRect
      ? {
          page: typeof rawTb.page === 'number' ? rawTb.page : 1,
          date: typeof rawTb.date === 'string' ? rawTb.date : null,
          text: typeof rawTb.text === 'string' ? rawTb.text : '',
          rect: tbRect,
          regionLabel: typeof rawTb.regionLabel === 'string' ? rawTb.regionLabel : null,
        }
      : null;

  return { kind, vaultName, notebookPath, pages, placements, textBox };
}

export function NotebookPlacementApprovalPreview({
  preview,
  selectedIndices,
  onToggleIndex,
}: {
  preview: NotebookPlacementPreviewData;
  /** Controlled selected placement indices for `place_stickers` deselection before approval. */
  selectedIndices?: ReadonlySet<number>;
  onToggleIndex?: (index: number) => void;
}): JSX.Element {
  const activeSet =
    selectedIndices ?? new Set<number>(preview.placements.map((p) => p.index));

  const title = preview.notebookPath.split('/').pop() ?? preview.notebookPath;

  return (
    <div
      className="pa-nb-approval-preview"
      data-testid="notebook-placement-approval-preview"
    >
      <div className="pa-nb-approval-head">
        <span className="pa-nb-approval-badge">
          {preview.kind === 'place_stickers'
            ? `${activeSet.size} of ${preview.placements.length} sticker${preview.placements.length === 1 ? '' : 's'}`
            : 'Notebook text box'}
        </span>
        <span className="pa-nb-approval-path" title={preview.notebookPath}>
          {preview.vaultName ? `${preview.vaultName} · ` : ''}
          {title}
        </span>
      </div>

      {/* Mini page layout + placement preview cards (grouped per page) */}
      {preview.pages.length > 0 && (
        <div className="pa-nb-approval-pages">
          {preview.pages.map((pageInfo) => {
            const maxDim = 210;
            const aspect = pageInfo.widthPt / Math.max(1, pageInfo.heightPt);
            const canvasW = aspect >= 1 ? maxDim : Math.round(maxDim * aspect);
            const canvasH = aspect >= 1 ? Math.round(maxDim / aspect) : maxDim;
            const scale = canvasW / Math.max(1, pageInfo.widthPt);
            const pagePlacements = preview.placements.filter((p) => p.page === pageInfo.page);
            const pageTextBox =
              preview.textBox && preview.textBox.page === pageInfo.page ? preview.textBox : null;

            return (
              <div
                key={pageInfo.page}
                className="pa-nb-approval-page-card"
                data-preview-page={pageInfo.page}
              >
                <div className="pa-nb-approval-page-label">
                  Page {pageInfo.page}
                  {pageInfo.date ? ` · ${pageInfo.date}` : ''}
                  {pageInfo.view ? ` (${pageInfo.view})` : ''}
                </div>
                <div
                  className="pa-nb-approval-mini-page"
                  style={{ width: `${canvasW}px`, height: `${canvasH}px` }}
                >
                  {/* Region outlines (day cells / time slots / sections) */}
                  {pageInfo.regions.slice(0, 60).map((r) => (
                    <div
                      key={r.id}
                      className="pa-nb-preview-region"
                      style={{
                        left: `${r.rect.xPt * scale}px`,
                        top: `${r.rect.yPt * scale}px`,
                        width: `${Math.max(2, r.rect.widthPt * scale)}px`,
                        height: `${Math.max(2, r.rect.heightPt * scale)}px`,
                      }}
                    />
                  ))}
                  {/* Existing ink/element obstacles */}
                  {pageInfo.strokeBounds.slice(0, 80).map((b, idx) => (
                    <div
                      key={`obs-${idx}`}
                      className="pa-nb-preview-obstacle"
                      style={{
                        left: `${b.xPt * scale}px`,
                        top: `${b.yPt * scale}px`,
                        width: `${Math.max(2, b.widthPt * scale)}px`,
                        height: `${Math.max(2, b.heightPt * scale)}px`,
                      }}
                    />
                  ))}
                  {/* Proposed stickers */}
                  {pagePlacements.map((p) => {
                    const included = activeSet.has(p.index);
                    return (
                      <div
                        key={`place-${p.index}`}
                        className={`pa-nb-preview-sticker${included ? ' included' : ' excluded'}`}
                        title={`${p.stickerName}${p.date ? ` (${p.date})` : ''}`}
                        style={{
                          left: `${p.rect.xPt * scale}px`,
                          top: `${p.rect.yPt * scale}px`,
                          width: `${Math.max(12, p.rect.widthPt * scale)}px`,
                          height: `${Math.max(12, p.rect.heightPt * scale)}px`,
                        }}
                      >
                        {p.thumbnailDataUrl ? (
                          <img src={p.thumbnailDataUrl} alt={p.stickerName} />
                        ) : (
                          <span>{p.stickerName.slice(0, 2)}</span>
                        )}
                      </div>
                    );
                  })}
                  {/* Proposed text box */}
                  {pageTextBox && (
                    <div
                      className="pa-nb-preview-textbox"
                      style={{
                        left: `${pageTextBox.rect.xPt * scale}px`,
                        top: `${pageTextBox.rect.yPt * scale}px`,
                        width: `${Math.max(24, pageTextBox.rect.widthPt * scale)}px`,
                        height: `${Math.max(14, pageTextBox.rect.heightPt * scale)}px`,
                      }}
                    >
                      {pageTextBox.text}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Checklist to inspect or deselect individual stickers before approving batch */}
      {preview.kind === 'place_stickers' && preview.placements.length > 0 && (
        <ul className="pa-nb-approval-list" aria-label="Proposed sticker placements">
          {preview.placements.map((p) => {
            const checked = activeSet.has(p.index);
            return (
              <li
                key={p.index}
                className={`pa-nb-approval-item${checked ? '' : ' unchecked'}`}
                data-placement-index={p.index}
              >
                <label className="pa-nb-approval-item-label">
                  {onToggleIndex && (
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => onToggleIndex(p.index)}
                      aria-label={`Include ${p.stickerName} on ${p.date ?? `page ${p.page}`}`}
                    />
                  )}
                  {p.thumbnailDataUrl && (
                    <img
                      className="pa-nb-approval-item-thumb"
                      src={p.thumbnailDataUrl}
                      alt=""
                      width={22}
                      height={22}
                    />
                  )}
                  <span className="pa-nb-approval-item-text">
                    <strong>{p.stickerName}</strong>
                    {' · '}
                    <span>{p.date ? `${p.date} (p.${p.page})` : `Page ${p.page}`}</span>
                    {p.regionKind ? <span className="pa-nb-approval-tag">{p.regionKind}</span> : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}

      {/* Proposed text box details */}
      {preview.kind === 'add_text_box' && preview.textBox && (
        <div className="pa-nb-approval-tb-detail">
          <div className="pa-nb-approval-tb-meta">
            Page {preview.textBox.page}
            {preview.textBox.date ? ` · ${preview.textBox.date}` : ''}
            {preview.textBox.regionLabel ? ` · ${preview.textBox.regionLabel}` : ''}
          </div>
          <blockquote className="pa-nb-approval-tb-quote">{preview.textBox.text}</blockquote>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// PA-299: Approval preview for `generate_sticker`

export interface StickerGenerateApprovalPreviewData {
  prompt: string;
  style: string;
  occasions: string[];
  removeBackground: boolean;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export function stickerGeneratePreviewFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): StickerGenerateApprovalPreviewData | null {
  if (toolName !== 'generate_sticker') return null;
  const raw =
    input._stickerGeneratePreview &&
    typeof input._stickerGeneratePreview === 'object' &&
    !Array.isArray(input._stickerGeneratePreview)
      ? (input._stickerGeneratePreview as Record<string, unknown>)
      : null;

  const prompt =
    (typeof raw?.prompt === 'string' && raw.prompt) ||
    (typeof input.prompt === 'string' && input.prompt) ||
    '';
  const style =
    (typeof raw?.style === 'string' && raw.style) ||
    (typeof input.style === 'string' && input.style) ||
    'flat-sticker';
  const occasions = Array.isArray(raw?.occasions)
    ? raw.occasions.filter((x): x is string => typeof x === 'string')
    : Array.isArray(input.occasions)
      ? input.occasions.filter((x): x is string => typeof x === 'string')
      : [];
  const removeBackground =
    typeof raw?.removeBackground === 'boolean'
      ? raw.removeBackground
      : typeof input.removeBackground === 'boolean'
        ? input.removeBackground
        : true;
  const modelLabel = typeof raw?.modelLabel === 'string' ? raw.modelLabel : 'Configured image model';
  const providerLabel = typeof raw?.providerLabel === 'string' ? raw.providerLabel : 'Configured provider';
  const providerBaseUrl = typeof raw?.providerBaseUrl === 'string' ? raw.providerBaseUrl : null;
  const costDisclosure =
    typeof raw?.costDisclosure === 'string' && raw.costDisclosure
      ? raw.costDisclosure
      : `Calls ${modelLabel} (${providerLabel}), incurs image generation cost, and adds the result to the shared sticker library.`;

  return {
    prompt,
    style,
    occasions,
    removeBackground,
    modelLabel,
    providerLabel,
    providerBaseUrl,
    costDisclosure,
  };
}

export function StickerGenerateApprovalPreview({
  preview,
}: {
  preview: StickerGenerateApprovalPreviewData;
}): JSX.Element {
  return (
    <div
      className="pa-nb-approval-preview pa-sticker-gen-approval"
      data-testid="sticker-generate-approval-preview"
    >
      <div className="pa-nb-approval-head">
        <span className="pa-nb-approval-badge">AI Sticker ({preview.style})</span>
        <span className="pa-nb-approval-path">
          {preview.modelLabel} · {preview.providerLabel}
        </span>
      </div>
      <blockquote className="pa-nb-approval-tb-quote">{preview.prompt}</blockquote>
      {preview.occasions.length > 0 && (
        <div className="pa-sticker-gen-approval-meta">
          Occasions: {preview.occasions.join(', ')}
        </div>
      )}
      <div className="pa-sticker-gen-approval-cost" role="note">
        {preview.costDisclosure}
        {preview.removeBackground ? ' Background removal enabled.' : ''}
      </div>
    </div>
  );
}

export interface ImageGenerateApprovalPreviewData {
  prompt: string;
  aspectRatio: string;
  filename: string | null;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export function imageGeneratePreviewFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): ImageGenerateApprovalPreviewData | null {
  if (toolName !== 'generate_image') return null;
  const raw =
    input._imageGeneratePreview &&
    typeof input._imageGeneratePreview === 'object' &&
    !Array.isArray(input._imageGeneratePreview)
      ? (input._imageGeneratePreview as Record<string, unknown>)
      : null;

  const prompt =
    (typeof raw?.prompt === 'string' && raw.prompt) ||
    (typeof input.prompt === 'string' && input.prompt) ||
    '';
  const aspectRatio =
    (typeof raw?.aspectRatio === 'string' && raw.aspectRatio) ||
    (typeof input.aspectRatio === 'string' && input.aspectRatio) ||
    '1:1';
  const filename =
    typeof raw?.filename === 'string' && raw.filename
      ? raw.filename
      : typeof input.filename === 'string' && input.filename
        ? input.filename
        : null;
  const modelLabel = typeof raw?.modelLabel === 'string' ? raw.modelLabel : 'Configured image model';
  const providerLabel = typeof raw?.providerLabel === 'string' ? raw.providerLabel : 'Configured provider';
  const providerBaseUrl = typeof raw?.providerBaseUrl === 'string' ? raw.providerBaseUrl : null;
  const costDisclosure =
    typeof raw?.costDisclosure === 'string' && raw.costDisclosure
      ? raw.costDisclosure
      : `Calls ${modelLabel} (${providerLabel}), incurs image generation cost, and saves the image into workspace artifacts/.`;

  return {
    prompt,
    aspectRatio,
    filename,
    modelLabel,
    providerLabel,
    providerBaseUrl,
    costDisclosure,
  };
}

export function ImageGenerateApprovalPreview({
  preview,
}: {
  preview: ImageGenerateApprovalPreviewData;
}): JSX.Element {
  return (
    <div
      className="pa-nb-approval-preview pa-sticker-gen-approval"
      data-testid="image-generate-approval-preview"
    >
      <div className="pa-nb-approval-head">
        <span className="pa-nb-approval-badge">AI Image ({preview.aspectRatio})</span>
        <span className="pa-nb-approval-path">
          {preview.modelLabel} · {preview.providerLabel}
        </span>
      </div>
      <blockquote className="pa-nb-approval-tb-quote">{preview.prompt}</blockquote>
      {preview.filename && (
        <div className="pa-sticker-gen-approval-meta">
          Artifact: <code>artifacts/{preview.filename}</code>
        </div>
      )}
      <div className="pa-sticker-gen-approval-cost" role="note">
        {preview.costDisclosure}
      </div>
    </div>
  );
}

export interface ImageEditApprovalPreviewData {
  imagePath: string;
  maskPath: string | null;
  referenceImageCount: number;
  prompt: string;
  filename: string | null;
  modelLabel: string;
  providerLabel: string;
  providerBaseUrl: string | null;
  costDisclosure: string;
}

export function imageEditPreviewFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): ImageEditApprovalPreviewData | null {
  if (toolName !== 'edit_image') return null;
  const raw =
    input._imageEditPreview &&
    typeof input._imageEditPreview === 'object' &&
    !Array.isArray(input._imageEditPreview)
      ? (input._imageEditPreview as Record<string, unknown>)
      : null;

  const imagePath =
    (typeof raw?.imagePath === 'string' && raw.imagePath) ||
    (typeof input.imagePath === 'string' && input.imagePath) ||
    '';
  const maskPath =
    typeof raw?.maskPath === 'string' && raw.maskPath
      ? raw.maskPath
      : typeof input.maskPath === 'string' && input.maskPath
        ? input.maskPath
        : null;
  const referenceImageCount =
    typeof raw?.referenceImageCount === 'number'
      ? raw.referenceImageCount
      : Array.isArray(input.referenceImagePaths)
        ? input.referenceImagePaths.length
        : 0;
  const prompt =
    (typeof raw?.prompt === 'string' && raw.prompt) ||
    (typeof input.prompt === 'string' && input.prompt) ||
    '';
  const filename =
    typeof raw?.filename === 'string' && raw.filename
      ? raw.filename
      : typeof input.filename === 'string' && input.filename
        ? input.filename
        : null;
  const modelLabel = typeof raw?.modelLabel === 'string' ? raw.modelLabel : 'Configured image model';
  const providerLabel = typeof raw?.providerLabel === 'string' ? raw.providerLabel : 'Configured provider';
  const providerBaseUrl = typeof raw?.providerBaseUrl === 'string' ? raw.providerBaseUrl : null;
  const costDisclosure =
    typeof raw?.costDisclosure === 'string' && raw.costDisclosure
      ? raw.costDisclosure
      : `Edits ${imagePath} using ${modelLabel} (${providerLabel}), incurs image API cost, and saves the result to workspace artifacts/.`;

  return {
    imagePath,
    maskPath,
    referenceImageCount,
    prompt,
    filename,
    modelLabel,
    providerLabel,
    providerBaseUrl,
    costDisclosure,
  };
}

export function ImageEditApprovalPreview({
  preview,
}: {
  preview: ImageEditApprovalPreviewData;
}): JSX.Element {
  return (
    <div
      className="pa-nb-approval-preview pa-sticker-gen-approval"
      data-testid="image-edit-approval-preview"
    >
      <div className="pa-nb-approval-head">
        <span className="pa-nb-approval-badge">AI Image Edit</span>
        <span className="pa-nb-approval-path">
          {preview.modelLabel} · {preview.providerLabel}
        </span>
      </div>
      {preview.imagePath && (
        <div className="pa-sticker-gen-approval-meta">
          Source: <code>{preview.imagePath}</code>
          {preview.maskPath ? (
            <>
              {' '}· Mask: <code>{preview.maskPath}</code>
            </>
          ) : null}
          {preview.referenceImageCount > 0 ? (
            <> · {preview.referenceImageCount} ref image{preview.referenceImageCount === 1 ? '' : 's'}</>
          ) : null}
        </div>
      )}
      <blockquote className="pa-nb-approval-tb-quote">{preview.prompt}</blockquote>
      {preview.filename && (
        <div className="pa-sticker-gen-approval-meta">
          Output: <code>artifacts/{preview.filename}</code>
        </div>
      )}
      <div className="pa-sticker-gen-approval-cost" role="note">
        {preview.costDisclosure}
      </div>
    </div>
  );
}
