import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { NoteAnnotation } from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../../agent/markdown.js';
import { Icon } from '../Icon.js';
import { CALLOUT_STYLE_META, formatExcerpt } from './helpers.js';

/**
 * PA-282 (ported from IQB `InlineCalloutCard.tsx`):
 * Renders an inline personal callout card portaled into a
 * `.pa-ann-inline-host[data-annotation-ui="true"]` element immediately below
 * its anchored paragraph/block. Reuses Obsidian `.callout` CSS styles with a
 * "Personal" badge.
 */

export interface InlineCalloutCardProps {
  annotation: NoteAnnotation;
  hostEl?: HTMLElement | null;
  busy?: boolean;
  readOnly?: boolean;
  noteRenderContext?: NoteRenderContext | null;
  onSwitchToPopover: (annotation: NoteAnnotation) => void;
  onEdit: (annotation: NoteAnnotation) => void;
  onDelete: (annotation: NoteAnnotation) => void;
}

export function InlineCalloutCard({
  annotation,
  hostEl,
  busy = false,
  readOnly = false,
  noteRenderContext = null,
  onSwitchToPopover,
  onEdit,
  onDelete,
}: InlineCalloutCardProps): JSX.Element {
  const [collapsed, setCollapsed] = useState(false);

  const styleKey =
    annotation.calloutStyle && CALLOUT_STYLE_META[annotation.calloutStyle]
      ? annotation.calloutStyle
      : 'note';
  const styleMeta = CALLOUT_STYLE_META[styleKey];
  const headingText = annotation.title?.trim() || styleMeta.label;
  const bodyHtml = useMemo(
    () => (annotation.body ? renderMarkdown(annotation.body, null, noteRenderContext) : ''),
    [annotation.body, noteRenderContext],
  );
  const mutationsDisabled = busy || readOnly;

  const card = (
    <div
      className={`callout pa-ann-inline-card pa-ann-color-${annotation.color}${collapsed ? ' is-collapsed' : ''}`}
      data-callout={styleMeta.calloutType}
      data-annotation-ui="true"
      data-tts-skip="true"
      data-ann-inline-id={annotation.id}
    >
      <div className="callout-title pa-ann-inline-head">
        <button
          type="button"
          className="pa-ann-inline-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((c) => !c)}
        >
          <Icon
            name={collapsed ? 'chevron-right' : 'chevron-down'}
            size={15}
            className="pa-ann-inline-chevron"
          />
          <span className="callout-title-inner">{headingText}</span>
        </button>

        <div className="pa-ann-inline-meta">
          {annotation.source === 'ask_ai' ? (
            <span className="pa-ann-ai-badge">
              <Icon name="sparkles" size={11} />
              <span>Ask AI</span>
            </span>
          ) : annotation.source === 'agent' ? (
            <span className="pa-ann-ai-badge">
              <Icon name="agents" size={11} />
              <span>Agent</span>
            </span>
          ) : (
            <span className="pa-ann-badge pa-ann-personal-badge">Personal</span>
          )}
          {annotation.matchAll && (
            <span className="pa-ann-badge pa-ann-match-badge">Match all</span>
          )}
        </div>

        <div className="pa-ann-inline-actions">
          <button
            type="button"
            className="pa-ann-icon-btn"
            title="Switch to popover"
            aria-label="Switch to popover"
            disabled={mutationsDisabled}
            onClick={() => onSwitchToPopover(annotation)}
          >
            <Icon name="message-square" size={14} />
          </button>
          <button
            type="button"
            className="pa-ann-icon-btn"
            title="Edit callout"
            aria-label="Edit callout"
            disabled={mutationsDisabled}
            onClick={() => onEdit(annotation)}
          >
            <Icon name="edit" size={14} />
          </button>
          <button
            type="button"
            className="pa-ann-icon-btn danger"
            title="Delete callout"
            aria-label="Delete callout"
            disabled={mutationsDisabled}
            onClick={() => onDelete(annotation)}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="callout-content pa-ann-inline-content">
          {annotation.quote.exact &&
            annotation.title?.trim().toLowerCase() !==
              annotation.quote.exact.trim().toLowerCase() && (
              <div className="pa-ann-inline-quote">
                “{formatExcerpt(annotation.quote.exact, 100)}”
              </div>
            )}
          {bodyHtml && (
            <div
              className="answer pa-ann-inline-md"
              dangerouslySetInnerHTML={{ __html: bodyHtml }}
            />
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
