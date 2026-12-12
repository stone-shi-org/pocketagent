import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  NoteAnnotation,
  NoteAnnotationCalloutStyle,
  NoteAnnotationColor,
  NoteAnnotationDisplayMode,
  NoteSelectionAnchor,
} from '@pocketagent/protocol';
import type { ApiClient } from '../../api/client.js';
import { useHostApi } from '../../hosts/HostContext.js';
import { Icon } from '../Icon.js';
import {
  ANNOTATION_CALLOUT_STYLES,
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_META,
  CALLOUT_STYLE_META,
  computeAnchoredCardPosition,
  formatExcerpt,
  type AnchoredRect,
} from './helpers.js';
import {
  buildAskAiAnnotationPayload,
  computeAskAiPopoverDefaults,
  stripAssistantSuggestions,
} from './ask-ai-helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-284 (Notes Annotations 4/5, ported from IQB IN-107 `AskAiAnnotatePopover.tsx`):
 * Popover opened from the "Annotate" button on an assistant reply in VaultChatPanel.
 * Defaults to Callout (with Remark toggle), prefills the reply body with trailing
 * suggestion blocks stripped, saves with `source: 'ask_ai'`, `chatId`, and `aiModel`,
 * and triggers live repaint on the open note.
 */

export interface AskAiAnnotatePopoverProps {
  /** Optional API override for unit tests; defaults to `useHostApi()`. */
  api?: Pick<ApiClient, 'listNoteAnnotations' | 'createNoteAnnotation'>;
  anchor: NoteSelectionAnchor;
  isFollowUp?: boolean;
  initialBody: string;
  chatId?: string | null;
  aiModel?: string | null;
  anchorRect?: AnchoredRect | null;
  onAnnotationsChanged?: () => void;
  onSaved: (annotation: NoteAnnotation) => void;
  onClose: () => void;
}

export function AskAiAnnotatePopover({
  api: apiOverride,
  anchor,
  isFollowUp = false,
  initialBody,
  chatId = null,
  aiModel = null,
  anchorRect,
  onAnnotationsChanged,
  onSaved,
  onClose,
}: AskAiAnnotatePopoverProps): JSX.Element {
  const hostApi = useHostApi();
  const api = apiOverride ?? hostApi;
  const defaults = useMemo(() => computeAskAiPopoverDefaults(anchor.exact), [anchor.exact]);
  useVisualViewportInset(true);

  const [kind, setKind] = useState<'callout' | 'remark'>('callout');
  const [color, setColor] = useState<NoteAnnotationColor>(defaults.defaultCalloutColor);
  const [colorTouched, setColorTouched] = useState(false);
  const [calloutStyle, setCalloutStyle] = useState<NoteAnnotationCalloutStyle>(defaults.calloutStyle);
  const [displayMode, setDisplayMode] = useState<NoteAnnotationDisplayMode>(defaults.displayMode);
  const [matchAll, setMatchAll] = useState(false);
  const [title, setTitle] = useState<string>(defaults.title);
  const [body, setBody] = useState<string>(() => stripAssistantSuggestions(initialBody));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const handleKindChange = (nextKind: 'callout' | 'remark'): void => {
    setKind(nextKind);
    setError(null);
    if (!colorTouched) {
      setColor(
        nextKind === 'callout' ? defaults.defaultCalloutColor : defaults.defaultRemarkColor,
      );
    }
    if (nextKind === 'callout' && !title.trim() && defaults.title) {
      setTitle(defaults.title);
    }
  };

  const handleStyleSelect = (nextStyle: NoteAnnotationCalloutStyle): void => {
    setCalloutStyle(nextStyle);
    if (nextStyle === 'definition' && !title.trim() && defaults.title) {
      setTitle(defaults.title);
    }
  };

  const handleSubmit = async (e?: FormEvent): Promise<void> => {
    if (e) e.preventDefault();
    if (busy) return;
    if (!body.trim()) {
      setError(`Please enter ${kind === 'callout' ? 'callout' : 'remark'} text before saving.`);
      textareaRef.current?.focus();
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const current = await api.listNoteAnnotations(anchor.vaultId, anchor.notePath);
      if (current.state === 'invalid') {
        throw new Error(current.error || 'Annotation sidecar is invalid and read-only.');
      }
      const payload = buildAskAiAnnotationPayload({
        anchor,
        baseVersion: current.version,
        kind,
        color,
        calloutStyle,
        displayMode,
        matchAll,
        title,
        body,
        chatId,
        aiModel,
      });
      const res = await api.createNoteAnnotation(anchor.vaultId, payload);
      onAnnotationsChanged?.();
      onSaved(res.annotation);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save annotation.');
    } finally {
      setBusy(false);
    }
  };

  const pos = useMemo(() => {
    if (typeof window === 'undefined') return { top: 120, left: 200 };
    return computeAnchoredCardPosition(
      anchorRect,
      380,
      kind === 'callout' ? 430 : 350,
      window.innerWidth,
      window.innerHeight,
    );
  }, [anchorRect, kind]);

  const noteLabel = anchor.noteTitle || anchor.notePath;

  return (
    <div
      className="pa-ann-composer-backdrop"
      data-annotation-ui="true"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className="pa-ann-composer pa-ask-ai-popover"
        data-annotation-ui="true"
        data-testid="ask-ai-annotate-popover"
        role="dialog"
        aria-modal="true"
        aria-label="Annotate note from AI reply"
        style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div className="pa-ann-composer-head">
          <span className="pa-ann-composer-title">
            <Icon name="sparkles" size={14} />
            <span>Annotate note</span>
          </span>
          <button
            type="button"
            className="pa-ann-icon-btn"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="pa-ann-quote-chip" title={anchor.exact}>
          {isFollowUp && (
            <div className="pa-ask-ai-followup-hint" data-testid="ask-ai-followup-hint">
              Attach to “{formatExcerpt(anchor.exact, 60)}” from earlier
            </div>
          )}
          <div className="pa-ask-ai-quote-line">“{formatExcerpt(anchor.exact, 140)}”</div>
          <div className="pa-ask-ai-target-meta">
            {noteLabel}
            {anchor.headingLabel ? ` · ${anchor.headingLabel}` : anchor.headingAnchor ? ` · #${anchor.headingAnchor}` : ''}
          </div>
        </div>

        <div className="pa-ann-composer-row">
          <div className="pa-ann-segmented" role="group" aria-label="Annotation type">
            <button
              type="button"
              aria-pressed={kind === 'callout'}
              data-testid="ask-ai-kind-callout"
              className={kind === 'callout' ? 'active' : undefined}
              disabled={busy}
              onClick={() => handleKindChange('callout')}
            >
              Callout
            </button>
            <button
              type="button"
              aria-pressed={kind === 'remark'}
              data-testid="ask-ai-kind-remark"
              className={kind === 'remark' ? 'active' : undefined}
              disabled={busy}
              onClick={() => handleKindChange('remark')}
            >
              Remark
            </button>
          </div>

          <div className="pa-ann-color-row" role="group" aria-label="Highlight color">
            {ANNOTATION_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-pressed={color === c}
                aria-label={`Color ${ANNOTATION_COLOR_META[c].label}`}
                data-testid={`ask-ai-color-${c}`}
                className={`pa-ann-color-dot${color === c ? ' is-selected' : ''}`}
                style={{ backgroundColor: ANNOTATION_COLOR_META[c].dot }}
                disabled={busy}
                onClick={() => {
                  setColor(c);
                  setColorTouched(true);
                }}
              />
            ))}
          </div>
        </div>

        {kind === 'callout' && (
          <div className="pa-ann-callout-opts">
            <div className="pa-ann-composer-row">
              <label className="pa-ann-field-label" htmlFor="pa-ask-ai-callout-style">
                Style
              </label>
              <select
                id="pa-ask-ai-callout-style"
                className="pa-ann-input pa-ann-select"
                data-testid="ask-ai-style-select"
                value={calloutStyle}
                disabled={busy}
                onChange={(e) => handleStyleSelect(e.target.value as NoteAnnotationCalloutStyle)}
              >
                {ANNOTATION_CALLOUT_STYLES.map((st) => (
                  <option key={st} value={st}>
                    {CALLOUT_STYLE_META[st].label}
                  </option>
                ))}
              </select>

              <div className="pa-ann-segmented" role="group" aria-label="Display mode">
                <button
                  type="button"
                  aria-pressed={displayMode === 'popover'}
                  data-testid="ask-ai-display-popover"
                  className={displayMode === 'popover' ? 'active' : undefined}
                  disabled={busy}
                  onClick={() => setDisplayMode('popover')}
                >
                  Popover
                </button>
                <button
                  type="button"
                  aria-pressed={displayMode === 'inline'}
                  data-testid="ask-ai-display-inline"
                  className={displayMode === 'inline' ? 'active' : undefined}
                  disabled={busy}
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
              data-testid="ask-ai-title-input"
              placeholder="Term or heading (optional)"
              maxLength={160}
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />

            {defaults.canMatchAll && (
              <label className="pa-ann-checkbox-row">
                <input
                  type="checkbox"
                  data-testid="ask-ai-match-all"
                  checked={matchAll}
                  disabled={busy}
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
          data-testid="ask-ai-body-input"
          rows={5}
          placeholder={kind === 'callout' ? 'Callout body (Markdown supported)…' : 'Remark note…'}
          value={body}
          disabled={busy}
          onChange={(e) => {
            setBody(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        {error && (
          <div className="pa-ann-error" role="alert">
            {error}
          </div>
        )}

        <div className="pa-ann-composer-foot">
          <span className="pa-ann-kbd-hint">Cmd/Ctrl+Enter to save</span>
          <span className="pa-ann-spacer" />
          <button type="button" className="notes-btn small" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="notes-btn small primary"
            data-testid="ask-ai-save-btn"
            disabled={busy}
          >
            {busy ? 'Saving…' : 'Save annotation'}
          </button>
        </div>
      </form>
    </div>
  );
}
