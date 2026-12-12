import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  NoteAnnotation,
  NoteAnnotationCalloutStyle,
  NoteAnnotationColor,
  NoteAnnotationDisplayMode,
} from '@pocketagent/protocol';
import { Icon } from '../Icon.js';
import {
  ANNOTATION_CALLOUT_STYLES,
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  CALLOUT_STYLE_META,
  computeAnchoredCardPosition,
  computeComposerDefaults,
  formatExcerpt,
  type AnchoredRect,
  type NoteSelectionAnchor,
} from './helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-282 (ported from IQB `AnnotationComposer.tsx`):
 * Modal/anchored composer for creating or editing a Remark or Callout annotation.
 *
 * Smart callout defaults:
 * - <= 4 words single-line -> definition + popover + prefilled title + match-all checkbox
 * - longer spans -> note + popover + Popover / Inline card toggle
 */

export interface AnnotationComposerSubmitPayload {
  kind: 'remark' | 'callout';
  color: NoteAnnotationColor;
  calloutStyle: NoteAnnotationCalloutStyle | null;
  displayMode: NoteAnnotationDisplayMode;
  matchAll: boolean;
  title: string | null;
  body: string;
}

export interface AnnotationComposerProps {
  mode: 'create' | 'edit';
  initialKind: 'remark' | 'callout';
  quoteExact: string;
  anchor?: NoteSelectionAnchor | null;
  existing?: NoteAnnotation | null;
  initialColor?: NoteAnnotationColor;
  initialBody?: string;
  anchorRect?: AnchoredRect | null;
  busy?: boolean;
  error?: string | null;
  onSubmit: (payload: AnnotationComposerSubmitPayload) => Promise<void> | void;
  onCancel: () => void;
}

export function AnnotationComposer({
  mode,
  initialKind,
  quoteExact,
  existing,
  initialColor,
  initialBody,
  anchorRect,
  busy = false,
  error = null,
  onSubmit,
  onCancel,
}: AnnotationComposerProps): JSX.Element {
  const defaults = useMemo(() => computeComposerDefaults(quoteExact), [quoteExact]);
  useVisualViewportInset(true);

  const [kind, setKind] = useState<'remark' | 'callout'>(() => {
    if (existing) {
      return existing.kind === 'callout' ? 'callout' : 'remark';
    }
    return initialKind;
  });
  const [color, setColor] = useState<NoteAnnotationColor>(
    () => existing?.color ?? initialColor ?? 'yellow',
  );
  const [calloutStyle, setCalloutStyle] = useState<NoteAnnotationCalloutStyle>(
    () => existing?.calloutStyle ?? defaults.calloutStyle,
  );
  const [displayMode, setDisplayMode] = useState<NoteAnnotationDisplayMode>(
    () => existing?.displayMode ?? defaults.displayMode,
  );
  const [matchAll, setMatchAll] = useState<boolean>(
    () => existing?.matchAll ?? defaults.matchAll,
  );
  const [title, setTitle] = useState<string>(() => {
    if (existing) return existing.title ?? '';
    return initialKind === 'callout' ? defaults.title : '';
  });
  const [body, setBody] = useState<string>(() => existing?.body ?? initialBody ?? '');
  const [localError, setLocalError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const id = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onCancel]);

  const handleKindChange = (nextKind: 'remark' | 'callout'): void => {
    setKind(nextKind);
    setLocalError(null);
    if (nextKind === 'callout' && !title.trim() && defaults.title) {
      setTitle(defaults.title);
    }
  };

  const handleSubmit = async (e?: FormEvent): Promise<void> => {
    if (e) e.preventDefault();
    if (busy) return;
    const trimmedBody = body.trim();
    if (!trimmedBody) {
      setLocalError(`Please enter a ${kind === 'callout' ? 'callout' : 'remark'} note.`);
      textareaRef.current?.focus();
      return;
    }
    setLocalError(null);
    await onSubmit({
      kind,
      color,
      calloutStyle: kind === 'callout' ? calloutStyle : null,
      displayMode: kind === 'callout' ? displayMode : 'popover',
      matchAll: kind === 'callout' && defaults.canMatchAll ? matchAll : false,
      title: title.trim() ? title.trim().slice(0, 160) : null,
      body,
    });
  };

  const pos = useMemo(() => {
    if (typeof window === 'undefined') return { top: 120, left: 200 };
    return computeAnchoredCardPosition(
      anchorRect,
      360,
      kind === 'callout' ? 390 : 300,
      window.innerWidth,
      window.innerHeight,
    );
  }, [anchorRect, kind]);

  const displayedError = error || localError;
  const headingLabel =
    mode === 'edit'
      ? existing?.kind === 'highlight'
        ? 'Add note to highlight'
        : `Edit ${kind === 'callout' ? 'callout' : 'remark'}`
      : kind === 'callout'
        ? 'New callout'
        : 'New remark';

  return (
    <div
      className="pa-ann-composer-backdrop"
      data-annotation-ui="true"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <form
        className="pa-ann-composer"
        role="dialog"
        aria-modal="true"
        aria-label={headingLabel}
        data-annotation-ui="true"
        style={{ top: pos.top, left: pos.left }}
        onSubmit={(e) => void handleSubmit(e)}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="pa-ann-sheet-handle" aria-hidden="true" />
        <div className="pa-ann-composer-head">
          <div className="pa-ann-composer-title">
            <span>{headingLabel}</span>
            {existing?.source === 'ask_ai' && (
              <span className="pa-ann-ai-badge">
                <Icon name="sparkles" size={11} />
                <span>Ask AI</span>
              </span>
            )}
          </div>
          <button
            type="button"
            className="pa-ann-icon-btn"
            aria-label="Close"
            onClick={onCancel}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="pa-ann-quote-chip" title={quoteExact}>
          “{formatExcerpt(quoteExact, 120)}”
        </div>

        <div className="pa-ann-composer-row">
          <div className="pa-ann-segmented" role="group" aria-label="Annotation kind">
            <button
              type="button"
              className={kind === 'remark' ? 'active' : undefined}
              aria-pressed={kind === 'remark'}
              onClick={() => handleKindChange('remark')}
            >
              Remark
            </button>
            <button
              type="button"
              className={kind === 'callout' ? 'active' : undefined}
              aria-pressed={kind === 'callout'}
              onClick={() => handleKindChange('callout')}
            >
              Callout
            </button>
          </div>

          <div className="pa-ann-color-row" role="group" aria-label="Highlight color">
            {ANNOTATION_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`pa-ann-color-dot${color === c ? ' is-selected' : ''}`}
                style={{ backgroundColor: ANNOTATION_COLOR_META[c].dot }}
                aria-label={`Color ${ANNOTATION_COLOR_META[c].label}`}
                aria-pressed={color === c}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>

        {kind === 'callout' && (
          <div className="pa-ann-callout-opts">
            <div className="pa-ann-composer-row">
              <label className="pa-ann-field-label" htmlFor="pa-ann-callout-style">
                Style
              </label>
              <select
                id="pa-ann-callout-style"
                className="pa-ann-input pa-ann-select"
                value={calloutStyle}
                onChange={(e) => setCalloutStyle(e.target.value as NoteAnnotationCalloutStyle)}
              >
                {ANNOTATION_CALLOUT_STYLES.map((s) => (
                  <option key={s} value={s}>
                    {CALLOUT_STYLE_META[s].label}
                  </option>
                ))}
              </select>

              <div className="pa-ann-segmented" role="group" aria-label="Display mode">
                <button
                  type="button"
                  className={displayMode === 'popover' ? 'active' : undefined}
                  aria-pressed={displayMode === 'popover'}
                  onClick={() => setDisplayMode('popover')}
                >
                  Popover
                </button>
                <button
                  type="button"
                  className={displayMode === 'inline' ? 'active' : undefined}
                  aria-pressed={displayMode === 'inline'}
                  onClick={() => setDisplayMode('inline')}
                >
                  Inline card
                </button>
              </div>
            </div>

            <input
              type="text"
              className="pa-ann-input pa-ann-title-input"
              aria-label="Callout title"
              placeholder="Term or heading (optional)"
              maxLength={160}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />

            {defaults.isShortTerm && defaults.canMatchAll && (
              <label className="pa-ann-checkbox-row">
                <input
                  type="checkbox"
                  checked={matchAll}
                  onChange={(e) => setMatchAll(e.target.checked)}
                />
                <span>Highlight all occurrences in this note</span>
              </label>
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="pa-ann-input pa-ann-textarea"
          aria-label="Annotation text"
          placeholder={
            kind === 'callout'
              ? 'Write a definition, takeaway, or personal callout (Markdown supported)…'
              : 'Write a personal remark (Markdown supported)…'
          }
          value={body}
          onChange={(e) => {
            setBody(e.target.value);
            if (localError) setLocalError(null);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        {displayedError && (
          <div className="pa-ann-error" role="alert">
            {displayedError}
          </div>
        )}

        <div className="pa-ann-composer-foot">
          <span className="pa-ann-kbd-hint">Cmd/Ctrl+Enter to save</span>
          <span className="pa-ann-spacer" />
          <button type="button" className="notes-btn small" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="notes-btn small primary" disabled={busy}>
            {busy ? 'Saving…' : mode === 'edit' ? 'Save' : 'Add'}
          </button>
        </div>
      </form>
    </div>
  );
}
