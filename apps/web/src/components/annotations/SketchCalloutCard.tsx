import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  NoteAnnotation,
  NoteAnnotationInkData,
  NoteAnnotationInkStroke,
} from '@pocketagent/protocol';
import {
  INK_WIDTH_PRESETS,
  createEmptyInkData,
  rasterizeSketchCardToPng,
  type InkWidthPreset,
} from '../../notes/ink-engine.js';
import { Icon } from '../Icon.js';
import { formatExcerpt } from './helpers.js';
import {
  InkCanvas,
  type InkCanvasHandle,
  type InkCanvasHistoryState,
  type InkCanvasTool,
} from './InkCanvas.js';

/**
 * PA-285 (ported from IQB IN-109 `SketchCalloutCard.tsx`):
 * Inline dot-grid sketch pad mounted below an anchored paragraph or term in Read mode,
 * with optional title, pen/marker/eraser/undo/redo, height toggle, and
 * "Ask AI about this sketch" PNG export (PA-136 inline image path).
 */

export interface SketchCalloutCardProps {
  annotation: NoteAnnotation;
  hostEl?: HTMLElement | null;
  busy?: boolean;
  readOnly?: boolean;
  focused?: boolean;
  tool?: InkCanvasTool;
  color?: string;
  widthPreset?: InkWidthPreset;
  pencilOnly?: boolean;
  onSelectTool?: (tool: InkCanvasTool) => void;
  onPenDetected?: () => void;
  onChangeInkData: (annotation: NoteAnnotation, nextInk: NoteAnnotationInkData) => void;
  onChangeTitle: (annotation: NoteAnnotation, title: string | null) => void;
  onDelete: (annotation: NoteAnnotation) => void;
  onAskAiWithImage: (file: File, promptHint: string) => void;
}

const COMPACT_HEIGHT = 220;
const EXPANDED_HEIGHT = 380;
const SKETCH_REF_WIDTH = 640;

export function SketchCalloutCard({
  annotation,
  hostEl,
  busy = false,
  readOnly = false,
  focused = false,
  tool = 'pen',
  color = '#0f172a',
  widthPreset = 'M',
  pencilOnly = false,
  onSelectTool,
  onPenDetected,
  onChangeInkData,
  onChangeTitle,
  onDelete,
  onAskAiWithImage,
}: SketchCalloutCardProps): JSX.Element {
  const [collapsed, setCollapsed] = useState(false);
  const [expandedHeight, setExpandedHeight] = useState(false);
  const [localTool, setLocalTool] = useState<InkCanvasTool>(tool);
  const [titleDraft, setTitleDraft] = useState(annotation.title ?? '');
  const [history, setHistory] = useState<InkCanvasHistoryState>({
    canUndo: false,
    canRedo: false,
  });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const canvasRef = useRef<InkCanvasHandle | null>(null);

  useEffect(() => {
    setLocalTool(tool);
  }, [tool]);

  useEffect(() => {
    setTitleDraft(annotation.title ?? '');
  }, [annotation.title]);

  const activeTool = onSelectTool ? tool : localTool;
  const setTool = (next: InkCanvasTool) => {
    if (onSelectTool) onSelectTool(next);
    else setLocalTool(next);
  };

  const padHeight = expandedHeight ? EXPANDED_HEIGHT : COMPACT_HEIGHT;
  const inkData: NoteAnnotationInkData =
    annotation.inkData && annotation.inkData.mode === 'sketch_card'
      ? annotation.inkData
      : createEmptyInkData('sketch_card', SKETCH_REF_WIDTH, padHeight);

  const strokeWidth =
    activeTool === 'ink_highlighter'
      ? INK_WIDTH_PRESETS.highlighter[widthPreset]
      : INK_WIDTH_PRESETS.pen[widthPreset];

  const handleStrokesChange = (nextStrokes: NoteAnnotationInkStroke[]) => {
    if (readOnly) return;
    const nextInk: NoteAnnotationInkData = {
      version: 1,
      mode: 'sketch_card',
      refWidth: inkData.refWidth || SKETCH_REF_WIDTH,
      refHeight: inkData.refHeight || padHeight,
      strokes: nextStrokes,
    };
    onChangeInkData(annotation, nextInk);
  };

  const commitTitle = () => {
    if (readOnly) return;
    const trimmed = titleDraft.trim();
    const normalized = trimmed ? trimmed.slice(0, 160) : null;
    if (normalized !== annotation.title) {
      onChangeTitle(annotation, normalized);
    }
  };

  const handleAskAi = async () => {
    if (exporting) return;
    setExporting(true);
    setExportError(null);
    const trimmedTitle = titleDraft.trim();
    const promptHint = trimmedTitle
      ? `Review my handwritten sketch "${trimmedTitle}" and explain or verify it.`
      : annotation.quote.exact
        ? `Review my handwritten sketch related to "${formatExcerpt(annotation.quote.exact, 80)}".`
        : 'Review my handwritten sketch and explain or verify it.';
    try {
      const file = await rasterizeSketchCardToPng(inkData, {
        title: trimmedTitle || null,
        fileName: 'sketch-note.png',
      });
      onAskAiWithImage(file, promptHint);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Could not export sketch.');
    } finally {
      setExporting(false);
    }
  };

  const card = (
    <div
      className={`callout pa-ann-inline-card pa-sketch-card${focused ? ' pa-ann-pulse' : ''}`}
      data-callout="note"
      data-annotation-ui="true"
      data-tts-skip="true"
      data-ann-inline-id={annotation.id}
      data-ann-sketch-id={annotation.id}
      data-ann-ink-id={annotation.id}
    >
      <div className="pa-ann-inline-head pa-sketch-head">
        <button
          type="button"
          className="pa-ann-inline-toggle pa-sketch-collapse-btn"
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand sketch card' : 'Collapse sketch card'}
          onClick={() => setCollapsed((c) => !c)}
        >
          <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={14} />
        </button>

        <input
          type="text"
          className="pa-ann-input pa-sketch-title-input"
          aria-label="Sketch title"
          placeholder="Sketch title (optional)…"
          maxLength={160}
          disabled={readOnly}
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            }
          }}
        />

        <span className="pa-ann-badge pa-ann-kind-badge kind-ink">Sketch</span>

        <div className="pa-ann-inline-actions pa-sketch-tools">
          {!readOnly && (
            <>
              <button
                type="button"
                className={`pa-ann-icon-btn${activeTool === 'pen' ? ' active' : ''}`}
                aria-label="Pen"
                title="Pen"
                aria-pressed={activeTool === 'pen'}
                onClick={() => setTool('pen')}
              >
                <Icon name="pen" size={13} />
              </button>
              <button
                type="button"
                className={`pa-ann-icon-btn${activeTool === 'ink_highlighter' ? ' active' : ''}`}
                aria-label="Ink Highlighter"
                title="Ink Highlighter"
                aria-pressed={activeTool === 'ink_highlighter'}
                onClick={() => setTool('ink_highlighter')}
              >
                <Icon name="pen-tool" size={13} />
              </button>
              <button
                type="button"
                className={`pa-ann-icon-btn${activeTool === 'eraser' ? ' active' : ''}`}
                aria-label="Eraser"
                title="Stroke Eraser"
                aria-pressed={activeTool === 'eraser'}
                onClick={() => setTool('eraser')}
              >
                <Icon name="eraser" size={13} />
              </button>
              <button
                type="button"
                className="pa-ann-icon-btn"
                aria-label="Undo sketch stroke"
                title="Undo"
                disabled={!history.canUndo}
                onClick={() => canvasRef.current?.undo()}
              >
                <Icon name="undo" size={13} />
              </button>
              <button
                type="button"
                className="pa-ann-icon-btn"
                aria-label="Redo sketch stroke"
                title="Redo"
                disabled={!history.canRedo}
                onClick={() => canvasRef.current?.redo()}
              >
                <Icon name="redo" size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            className="pa-ann-icon-btn"
            aria-label={expandedHeight ? 'Compact sketch height' : 'Expand sketch height'}
            title={expandedHeight ? 'Compact height' : 'Expand height'}
            onClick={() => setExpandedHeight((v) => !v)}
          >
            <Icon name={expandedHeight ? 'minimize' : 'maximize'} size={13} />
          </button>
          <button
            type="button"
            className="pa-ann-action-btn pa-sketch-ai-btn"
            disabled={exporting}
            onClick={() => void handleAskAi()}
            title="Export sketch as PNG and attach to Vault AI Chat"
          >
            <Icon name="sparkles" size={12} />
            <span>{exporting ? 'Exporting…' : 'Ask AI about this sketch'}</span>
          </button>
          {!readOnly && (
            <button
              type="button"
              className="pa-ann-icon-btn danger"
              aria-label="Delete sketch card"
              title="Delete sketch card"
              disabled={busy}
              onClick={() => onDelete(annotation)}
            >
              <Icon name="trash" size={13} />
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="pa-sketch-body">
          {annotation.quote.exact && (
            <div className="pa-ann-inline-quote">
              “{formatExcerpt(annotation.quote.exact, 100)}”
            </div>
          )}
          <div className="pa-sketch-pad-wrap" style={{ height: padHeight }}>
            <InkCanvas
              ref={canvasRef}
              strokes={inkData.strokes}
              refWidth={inkData.refWidth || SKETCH_REF_WIDTH}
              refHeight={inkData.refHeight || padHeight}
              onChangeStrokes={handleStrokesChange}
              interactive={!readOnly}
              tool={activeTool}
              color={color}
              strokeWidth={strokeWidth}
              pencilOnly={pencilOnly}
              allowMarginBleed={false}
              onPenDetected={onPenDetected}
              onHistoryStateChange={setHistory}
              ariaLabel={titleDraft.trim() ? `Sketch pad: ${titleDraft.trim()}` : 'Handwritten sketch pad'}
            />
            {inkData.strokes.length === 0 && (
              <div className="pa-sketch-empty-hint" aria-hidden="true">
                {pencilOnly
                  ? 'Draw here with Apple Pencil (fingers scroll)'
                  : 'Draw or sketch here with Pen, Mouse, or Touch'}
              </div>
            )}
          </div>
          {exportError && (
            <div className="pa-ann-error-banner" role="alert" style={{ marginTop: 6 }}>
              <span>{exportError}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (hostEl) {
    return createPortal(card, hostEl);
  }
  return card;
}
