import { INK_COLOR_PALETTE, type InkWidthPreset } from '../../notes/ink-engine.js';
import { Icon } from '../Icon.js';

/**
 * PA-285 (ported from IQB IN-109 `PencilPalette.tsx` using PocketAgent tokens & `Icon.tsx`):
 * Floating Apple Pencil & Freehand Ink toolbar for Read mode.
 */

export type PencilPaletteTool = 'text_highlighter' | 'pen' | 'ink_highlighter' | 'eraser';

export interface PencilPaletteProps {
  open: boolean;
  tool: PencilPaletteTool;
  color: string;
  widthPreset: InkWidthPreset;
  pencilOnly: boolean;
  pageInkActive: boolean;
  canUndo: boolean;
  canRedo: boolean;
  readOnly?: boolean;
  onSelectTool: (tool: PencilPaletteTool) => void;
  onSelectColor: (hex: string) => void;
  onSelectWidth: (preset: InkWidthPreset) => void;
  onTogglePencilOnly: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onInsertSketchCard: () => void;
  onTogglePageInk: () => void;
  onClose: () => void;
}

const WIDTH_PRESETS: InkWidthPreset[] = ['S', 'M', 'L'];

export function PencilPalette({
  open,
  tool,
  color,
  widthPreset,
  pencilOnly,
  pageInkActive,
  canUndo,
  canRedo,
  readOnly = false,
  onSelectTool,
  onSelectColor,
  onSelectWidth,
  onTogglePencilOnly,
  onUndo,
  onRedo,
  onInsertSketchCard,
  onTogglePageInk,
  onClose,
}: PencilPaletteProps): JSX.Element | null {
  if (!open) return null;

  return (
    <div
      className="pa-pencil-palette"
      role="toolbar"
      aria-label="Apple Pencil and Ink tools"
      data-annotation-ui="true"
      data-tts-skip="true"
      data-testid="pa-pencil-palette"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="pa-pencil-palette-row">
        <div className="pa-pencil-palette-group" role="group" aria-label="Drawing tools">
          <button
            type="button"
            className={`pa-palette-btn${tool === 'text_highlighter' ? ' active' : ''}`}
            aria-pressed={tool === 'text_highlighter'}
            title="Text Highlighter (swipe prose with Pencil)"
            aria-label="Text Highlighter"
            disabled={readOnly}
            onClick={() => onSelectTool('text_highlighter')}
          >
            <Icon name="highlighter" size={14} />
            <span className="pa-palette-btn-label">Text</span>
          </button>
          <button
            type="button"
            className={`pa-palette-btn${tool === 'pen' ? ' active' : ''}`}
            aria-pressed={tool === 'pen'}
            title="Pen"
            aria-label="Pen"
            disabled={readOnly}
            onClick={() => onSelectTool('pen')}
          >
            <Icon name="pen" size={14} />
            <span className="pa-palette-btn-label">Pen</span>
          </button>
          <button
            type="button"
            className={`pa-palette-btn${tool === 'ink_highlighter' ? ' active' : ''}`}
            aria-pressed={tool === 'ink_highlighter'}
            title="Ink Highlighter"
            aria-label="Ink Highlighter"
            disabled={readOnly}
            onClick={() => onSelectTool('ink_highlighter')}
          >
            <Icon name="pen-tool" size={14} />
            <span className="pa-palette-btn-label">Marker</span>
          </button>
          <button
            type="button"
            className={`pa-palette-btn${tool === 'eraser' ? ' active' : ''}`}
            aria-pressed={tool === 'eraser'}
            title="Stroke Eraser"
            aria-label="Eraser"
            disabled={readOnly}
            onClick={() => onSelectTool('eraser')}
          >
            <Icon name="eraser" size={14} />
            <span className="pa-palette-btn-label">Eraser</span>
          </button>
        </div>

        <span className="pa-selection-sep" aria-hidden="true" />

        <div className="pa-pencil-palette-group" role="group" aria-label="History">
          <button
            type="button"
            className="pa-palette-icon-btn"
            aria-label="Undo"
            title="Undo"
            disabled={readOnly || !canUndo}
            onClick={onUndo}
          >
            <Icon name="undo" size={14} />
          </button>
          <button
            type="button"
            className="pa-palette-icon-btn"
            aria-label="Redo"
            title="Redo"
            disabled={readOnly || !canRedo}
            onClick={onRedo}
          >
            <Icon name="redo" size={14} />
          </button>
        </div>

        <button
          type="button"
          className="pa-palette-icon-btn pa-palette-close"
          aria-label="Close Pencil palette"
          title="Close palette"
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      <div className="pa-pencil-palette-row">
        <div className="pa-pencil-palette-colors" role="group" aria-label="Ink color">
          {INK_COLOR_PALETTE.map((c) => {
            const selected = color.toLowerCase() === c.hex.toLowerCase();
            return (
              <button
                key={c.id}
                type="button"
                className={`pa-ann-color-dot${selected ? ' is-selected' : ''}`}
                style={{ backgroundColor: c.hex }}
                aria-label={c.label}
                title={c.label}
                aria-pressed={selected}
                onClick={() => onSelectColor(c.hex)}
              />
            );
          })}
        </div>

        <span className="pa-selection-sep" aria-hidden="true" />

        <div className="pa-pencil-palette-widths" role="group" aria-label="Stroke width">
          {WIDTH_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`pa-palette-width-btn${widthPreset === preset ? ' active' : ''}`}
              aria-pressed={widthPreset === preset}
              aria-label={`Stroke width ${preset}`}
              onClick={() => onSelectWidth(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      </div>

      <div className="pa-pencil-palette-row pa-pencil-palette-actions">
        <button
          type="button"
          className={`pa-palette-chip${pencilOnly ? ' active' : ''}`}
          aria-pressed={pencilOnly}
          title={
            pencilOnly
              ? 'Pencil Only (palm rejection ON — fingers scroll natively)'
              : 'Touch + Pen (draw with finger, mouse, or Apple Pencil)'
          }
          onClick={onTogglePencilOnly}
        >
          {pencilOnly ? 'Pencil Only' : 'Touch + Pen'}
        </button>

        <button
          type="button"
          className="pa-palette-chip"
          disabled={readOnly}
          onClick={onInsertSketchCard}
          title="Insert a handwritten sketch callout card below the current paragraph"
        >
          <Icon name="sketch" size={13} />
          <span>Insert Sketch Card</span>
        </button>

        <button
          type="button"
          className={`pa-palette-chip${pageInkActive ? ' active' : ''}`}
          aria-pressed={pageInkActive}
          disabled={readOnly}
          onClick={onTogglePageInk}
          title="Draw freehand ink directly over note paragraphs"
        >
          <Icon name="page-ink" size={13} />
          <span>Page Ink</span>
        </button>
      </div>
    </div>
  );
}
