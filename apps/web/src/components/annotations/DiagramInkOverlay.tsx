import { useState } from 'react';
import type {
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationInkStroke,
} from '@pocketagent/protocol';
import {
  createEmptyInkData,
  rasterizeDiagramInkToPng,
  rasterizeSketchCardToPng,
} from '../../notes/ink-engine.js';
import { Icon } from '../Icon.js';
import {
  InkCanvas,
  type InkCanvasHistoryState,
  type InkCanvasTool,
} from './InkCanvas.js';

/**
 * PA-285 (ported from IQB IN-109 `DiagramInkOverlay.tsx`):
 * Normalized `viewBox="0 0 1 1"` SVG overlay positioned over a vault image
 * (`![[image]]` or Markdown image) in Read mode, with a Markup/Done badge
 * and "Ask AI about marked-up diagram" PNG compositor (PA-136 inline image path).
 */

export interface DiagramInkBoxRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface DiagramInkOverlayProps {
  targetRef: string;
  alt?: string;
  headingAnchor?: string | null;
  rect?: DiagramInkBoxRect | null;
  imgEl?: HTMLImageElement | null;
  annotation: NoteAnnotation | null;
  editing: boolean;
  readOnly?: boolean;
  annotationsVisible?: boolean;
  focused?: boolean;
  tool?: InkCanvasTool;
  color?: string;
  strokeWidth?: number;
  pencilOnly?: boolean;
  undoRedoSignal?: { type: 'undo' | 'redo'; seq: number } | null;
  onActivateMarkup: (targetRef: string) => void;
  onDeactivateMarkup: () => void;
  onChangeInkData: (
    targetRef: string,
    nextInk: NoteAnnotationInkData,
    meta: { alt: string; headingAnchor: string | null },
  ) => void;
  onDeleteAnnotation?: (annotation: NoteAnnotation) => void;
  onAskAiWithImage: (file: File, promptHint: string) => void;
  onPenDetected?: () => void;
  onHistoryStateChange?: (state: InkCanvasHistoryState) => void;
}

export function DiagramInkOverlay({
  targetRef,
  alt = '',
  headingAnchor = null,
  rect,
  imgEl = null,
  annotation,
  editing,
  readOnly = false,
  annotationsVisible = true,
  focused = false,
  tool = 'pen',
  color = '#2563eb',
  strokeWidth = 3.5,
  pencilOnly = false,
  undoRedoSignal = null,
  onActivateMarkup,
  onDeactivateMarkup,
  onChangeInkData,
  onDeleteAnnotation,
  onAskAiWithImage,
  onPenDetected,
  onHistoryStateChange,
}: DiagramInkOverlayProps): JSX.Element | null {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  if (!annotationsVisible && !editing) return null;

  const inkData: NoteAnnotationInkData =
    annotation?.inkData && annotation.inkData.mode === 'diagram_overlay'
      ? annotation.inkData
      : createEmptyInkData(
          'diagram_overlay',
          rect?.width && rect.width > 0 ? rect.width : 800,
          rect?.height && rect.height > 0 ? rect.height : 450,
        );

  const strokes = inkData.strokes;
  const refWidth = inkData.refWidth || rect?.width || 800;
  const refHeight = inkData.refHeight || rect?.height || 450;

  const handleStrokesChange = (nextStrokes: NoteAnnotationInkStroke[]) => {
    if (readOnly) return;
    const nextInk: NoteAnnotationInkData = {
      version: 1,
      mode: 'diagram_overlay',
      refWidth: Math.max(1, Math.round(rect?.width || refWidth)),
      refHeight: Math.max(1, Math.round(rect?.height || refHeight)),
      strokes: nextStrokes,
    };
    onChangeInkData(targetRef, nextInk, { alt, headingAnchor });
  };

  const handleAskAi = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    const promptHint = alt
      ? `Explain the marked-up parts of this diagram (${alt}).`
      : 'Explain the marked-up parts of this diagram.';
    try {
      const file = imgEl
        ? await rasterizeDiagramInkToPng(imgEl, inkData, { fileName: 'diagram-markup.png' })
        : await rasterizeSketchCardToPng(inkData, { fileName: 'diagram-markup.png' });
      onAskAiWithImage(file, promptHint);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Could not export marked-up diagram.');
    } finally {
      setExporting(false);
    }
  };

  const boxStyle = rect
    ? {
        position: 'absolute' as const,
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      }
    : undefined;

  return (
    <div
      className={`pa-diagram-ink-box${editing ? ' is-editing' : ''}${strokes.length > 0 ? ' has-strokes' : ''}${focused ? ' pa-ann-pulse' : ''}`}
      style={boxStyle}
      data-annotation-ui="true"
      data-tts-skip="true"
      data-diagram-target={targetRef}
      data-ann-ink-id={annotation ? annotation.id : undefined}
    >
      <InkCanvas
        strokes={strokes}
        refWidth={refWidth}
        refHeight={refHeight}
        onChangeStrokes={handleStrokesChange}
        interactive={editing && !readOnly}
        tool={tool}
        color={color}
        strokeWidth={strokeWidth}
        pencilOnly={pencilOnly}
        allowMarginBleed={false}
        onPenDetected={onPenDetected}
        onHistoryStateChange={onHistoryStateChange}
        undoRedoSignal={editing ? undoRedoSignal : null}
        ariaLabel={alt ? `Ink markup over ${alt}` : 'Ink markup over diagram'}
      />

      <div className="pa-diagram-ink-bar" onPointerDown={(e) => e.stopPropagation()}>
        {!readOnly && (
          <button
            type="button"
            className={`pa-diagram-ink-btn${editing ? ' active' : ''}`}
            aria-pressed={editing}
            onClick={() => (editing ? onDeactivateMarkup() : onActivateMarkup(targetRef))}
            title={editing ? 'Finish diagram markup' : 'Mark up this diagram with Apple Pencil or pen'}
          >
            <Icon name={editing ? 'check' : 'pen-tool'} size={12} />
            <span>{editing ? 'Done' : 'Markup'}</span>
          </button>
        )}

        {(strokes.length > 0 || editing) && (
          <button
            type="button"
            className="pa-diagram-ink-btn pa-diagram-ink-ai-btn"
            disabled={exporting}
            onClick={() => void handleAskAi()}
            title="Composite image and ink to PNG and attach to Vault AI Chat"
          >
            <Icon name="sparkles" size={12} />
            <span>{exporting ? 'Exporting…' : 'Ask AI about marked-up diagram'}</span>
          </button>
        )}

        {editing && !readOnly && annotation && onDeleteAnnotation && (
          <button
            type="button"
            className="pa-diagram-ink-btn danger"
            aria-label="Delete diagram markup"
            title="Delete diagram markup"
            onClick={() => onDeleteAnnotation(annotation)}
          >
            <Icon name="trash" size={12} />
          </button>
        )}
      </div>

      {exportError && (
        <div className="pa-diagram-ink-err" role="alert">
          {exportError}
        </div>
      )}
    </div>
  );
}
