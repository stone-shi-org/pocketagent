import type { NoteAnnotationColor } from '@pocketagent/protocol';
import { Icon } from '../Icon.js';
import { ANNOTATION_COLORS, ANNOTATION_COLOR_META } from './helpers.js';
import type { PostPencilHighlight, PreviewRect } from './usePencilHighlight.js';

/**
 * PA-285 (ported from IQB IN-106 `PencilHighlightOverlay.tsx`):
 * Live swipe preview rectangles + post-highlight quick pill
 * (colors · + Remark · + Callout · Ask AI · Undo · dismiss).
 */

export interface PencilHighlightOverlayProps {
  previewRects: PreviewRect[];
  activeColor: NoteAnnotationColor;
  postHighlight: PostPencilHighlight | null;
  onRecolor: (color: NoteAnnotationColor) => void;
  onConvertToRemark: () => void;
  onConvertToCallout: () => void;
  onAskAi: () => void;
  onTranslate?: () => void;
  onUndo: () => void;
  onDismiss: () => void;
}

export function PencilHighlightOverlay({
  previewRects,
  activeColor,
  postHighlight,
  onRecolor,
  onConvertToRemark,
  onConvertToCallout,
  onAskAi,
  onTranslate,
  onUndo,
  onDismiss,
}: PencilHighlightOverlayProps): JSX.Element {
  return (
    <>
      {previewRects.length > 0 && (
        <div className="pa-pencil-preview-layer" aria-hidden="true" data-annotation-ui="true">
          {previewRects.map((r, i) => (
            <div
              key={i}
              className={`pa-pencil-preview-rect pa-ann-color-${activeColor}`}
              style={{ top: r.top, left: r.left, width: r.width, height: r.height }}
            />
          ))}
        </div>
      )}
      {postHighlight && (
        <div
          className="pa-pencil-quick-pill"
          role="toolbar"
          aria-label="Highlight actions"
          data-annotation-ui="true"
          data-testid="pa-pencil-quick-pill"
          style={{ top: postHighlight.top, left: postHighlight.left }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="pa-pencil-colors" role="group" aria-label="Highlight color">
            {ANNOTATION_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`pa-ann-color-dot${postHighlight.color === c ? ' is-selected' : ''}`}
                style={{ backgroundColor: ANNOTATION_COLOR_META[c].dot }}
                aria-label={`Color ${ANNOTATION_COLOR_META[c].label}`}
                aria-pressed={postHighlight.color === c}
                onClick={() => onRecolor(c)}
              />
            ))}
          </span>
          <span className="pa-selection-sep" aria-hidden="true" />
          <button type="button" className="pa-selection-btn" onClick={onConvertToRemark}>
            <Icon name="message-square" size={12} />
            <span>+ Remark</span>
          </button>
          <button type="button" className="pa-selection-btn" onClick={onConvertToCallout}>
            <Icon name="callout" size={12} />
            <span>+ Callout</span>
          </button>
          <button type="button" className="pa-selection-btn" onClick={onAskAi}>
            <Icon name="sparkles" size={12} />
            <span>Ask AI</span>
          </button>
          {onTranslate && (
            <button type="button" className="pa-selection-btn" onClick={onTranslate}>
              <Icon name="languages" size={12} />
              <span>Translate</span>
            </button>
          )}
          <button type="button" className="pa-selection-btn" onClick={onUndo}>
            <Icon name="undo" size={12} />
            <span>Undo</span>
          </button>
          <button
            type="button"
            className="pa-selection-btn pa-pencil-close"
            aria-label="Dismiss"
            onClick={onDismiss}
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
    </>
  );
}
