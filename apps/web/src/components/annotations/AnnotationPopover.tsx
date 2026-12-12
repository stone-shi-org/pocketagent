import { useEffect, useMemo } from 'react';
import type { NoteAnnotation, NoteAnnotationColor } from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../../agent/markdown.js';
import { Icon } from '../Icon.js';
import {
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  computeAnchoredCardPosition,
  formatAnnotationKindLabel,
  formatExcerpt,
  type AnchoredRect,
} from './helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-282 (ported from IQB `AnnotationPopover.tsx`):
 * Hover/pinned popover for inspecting, recoloring, editing, switching
 * Inline<->Popover, asking AI about, or deleting an annotation (with tabs
 * when multiple annotations overlap the same span).
 */

export const ANNOTATION_HOVER_DELAY_MS = 180;
export const ANNOTATION_HOVER_CLOSE_DELAY_MS = 160;

/**
 * Hover previews run for desktop mouse and stylus hover (`mouse` | `pen`),
 * never for finger `touch` (which uses tap to open).
 */
export function shouldTriggerAnnotationHover(pointerType: string | undefined | null): boolean {
  return pointerType === 'mouse' || pointerType === 'pen';
}

export interface AnnotationPopoverProps {
  annotations: NoteAnnotation[];
  activeId: string;
  mode: 'hover' | 'pinned';
  isSecondary?: boolean;
  anchorRect?: AnchoredRect | null;
  busy?: boolean;
  readOnly?: boolean;
  noteRenderContext?: NoteRenderContext | null;
  onSelectAnnotation: (id: string) => void;
  onRecolor: (annotation: NoteAnnotation, color: NoteAnnotationColor) => void;
  onToggleDisplayMode: (annotation: NoteAnnotation) => void;
  onEdit: (annotation: NoteAnnotation) => void;
  onAskAi?: (annotation: NoteAnnotation) => void;
  onDelete: (annotation: NoteAnnotation) => void;
  onClose: () => void;
  onPointerEnterPopover?: () => void;
  onPointerLeavePopover?: () => void;
}

export function AnnotationPopover({
  annotations,
  activeId,
  mode,
  isSecondary = false,
  anchorRect,
  busy = false,
  readOnly = false,
  noteRenderContext = null,
  onSelectAnnotation,
  onRecolor,
  onToggleDisplayMode,
  onEdit,
  onAskAi,
  onDelete,
  onClose,
  onPointerEnterPopover,
  onPointerLeavePopover,
}: AnnotationPopoverProps): JSX.Element | null {
  useVisualViewportInset(mode === 'pinned');

  const active = useMemo(
    () => annotations.find((a) => a.id === activeId) ?? annotations[0] ?? null,
    [annotations, activeId],
  );

  const renderedBodyHtml = useMemo(() => {
    if (!active?.body) return '';
    return renderMarkdown(active.body, null, noteRenderContext);
  }, [active?.body, noteRenderContext]);

  useEffect(() => {
    if (mode !== 'pinned') return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, onClose]);

  const pos = useMemo(() => {
    if (typeof window === 'undefined') return { top: 120, left: 200 };
    return computeAnchoredCardPosition(
      anchorRect,
      340,
      260,
      window.innerWidth,
      window.innerHeight,
    );
  }, [anchorRect]);

  if (!active) return null;

  const mutationsDisabled = busy || readOnly;

  return (
    <div
      className={`pa-ann-popover-wrap${mode === 'pinned' ? ' is-pinned' : ' is-hover'}`}
      data-annotation-ui="true"
      onPointerDown={(e) => {
        if (mode === 'pinned' && e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`pa-ann-popover${mode === 'pinned' ? ' is-pinned' : ' is-hover'}`}
        role={mode === 'pinned' ? 'dialog' : 'tooltip'}
        aria-label="Annotation details"
        data-annotation-ui="true"
        data-ann-popover-id={active.id}
        style={{ top: pos.top, left: pos.left }}
        onPointerEnter={onPointerEnterPopover}
        onPointerLeave={onPointerLeavePopover}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="pa-ann-sheet-handle" aria-hidden="true" />

        {annotations.length > 1 && (
          <div className="pa-ann-overlap-tabs" role="tablist" aria-label="Overlapping annotations">
            {annotations.map((ann) => {
              const selected = ann.id === active.id;
              return (
                <button
                  key={ann.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`pa-ann-overlap-tab${selected ? ' active' : ''}`}
                  onClick={() => onSelectAnnotation(ann.id)}
                >
                  <span
                    className="pa-ann-tab-dot"
                    style={{ backgroundColor: ANNOTATION_COLOR_META[ann.color].dot }}
                  />
                  <span>{ann.title ? formatExcerpt(ann.title, 20) : formatAnnotationKindLabel(ann)}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="pa-ann-popover-head">
          <div className="pa-ann-popover-badges">
            <span className={`pa-ann-badge pa-ann-kind-badge kind-${active.kind}`}>
              {formatAnnotationKindLabel(active)}
            </span>
            {active.source === 'ask_ai' && (
              <span className="pa-ann-ai-badge">
                <Icon name="sparkles" size={11} />
                <span>Ask AI</span>
              </span>
            )}
            {active.source === 'agent' && (
              <span className="pa-ann-ai-badge">
                <Icon name="agents" size={11} />
                <span>Agent</span>
              </span>
            )}
            {(active.matchAll || isSecondary) && (
              <span className="pa-ann-badge pa-ann-match-badge">Matched across note</span>
            )}
          </div>
          {mode === 'pinned' && (
            <button
              type="button"
              className="pa-ann-icon-btn"
              aria-label="Close popover"
              onClick={onClose}
            >
              <Icon name="close" size={15} />
            </button>
          )}
        </div>

        <div className="pa-ann-popover-colors" role="group" aria-label="Recolor annotation">
          {ANNOTATION_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={`pa-ann-color-dot${active.color === c ? ' is-selected' : ''}`}
              style={{ backgroundColor: ANNOTATION_COLOR_META[c].dot }}
              aria-label={`Recolor ${ANNOTATION_COLOR_META[c].label}`}
              aria-pressed={active.color === c}
              disabled={mutationsDisabled}
              onClick={() => onRecolor(active, c)}
            />
          ))}
        </div>

        {active.title && <div className="pa-ann-popover-title">{active.title}</div>}

        {renderedBodyHtml ? (
          <div
            className="answer pa-ann-popover-md"
            dangerouslySetInnerHTML={{ __html: renderedBodyHtml }}
          />
        ) : (
          <div className="pa-ann-popover-empty">
            <span>“{formatExcerpt(active.quote.exact, 140)}”</span>
          </div>
        )}

        <div className="pa-ann-popover-actions">
          <button
            type="button"
            className="pa-ann-action-btn"
            disabled={mutationsDisabled}
            onClick={() => onEdit(active)}
          >
            <Icon name="edit" size={13} />
            <span>{active.kind === 'highlight' ? 'Add note' : 'Edit'}</span>
          </button>
          {active.kind === 'callout' && (
            <button
              type="button"
              className="pa-ann-action-btn"
              disabled={mutationsDisabled}
              onClick={() => onToggleDisplayMode(active)}
              title={
                active.displayMode === 'inline'
                  ? 'Switch to popover only'
                  : 'Show as inline card below paragraph'
              }
            >
              {active.displayMode === 'inline' ? (
                <>
                  <Icon name="message-square" size={13} />
                  <span>Popover</span>
                </>
              ) : (
                <>
                  <Icon name="layers" size={13} />
                  <span>Inline</span>
                </>
              )}
            </button>
          )}
          {onAskAi && (
            <button
              type="button"
              className="pa-ann-action-btn"
              disabled={busy}
              onClick={() => onAskAi(active)}
            >
              <Icon name="sparkles" size={13} />
              <span>Ask AI</span>
            </button>
          )}
          <button
            type="button"
            className="pa-ann-action-btn danger"
            disabled={mutationsDisabled}
            onClick={() => onDelete(active)}
          >
            <Icon name="trash" size={13} />
            <span>Delete</span>
          </button>
        </div>
      </div>
    </div>
  );
}
