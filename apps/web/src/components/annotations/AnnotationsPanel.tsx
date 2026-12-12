import { useEffect, useMemo, useState } from 'react';
import type {
  NoteAnnotation,
  NoteAnnotationSidecarState,
  ResolvedAnnotationEntry,
} from '@pocketagent/protocol';
import { Icon } from '../Icon.js';
import { buildInkStrokeSvgPath } from '../../notes/ink-engine.js';
import {
  ANNOTATION_COLOR_META,
  formatAnnotationKindLabel,
  formatExcerpt,
  matchesAnnotationFilter,
  orderResolvedForPanel,
  type AnnotationFilterKind,
} from './helpers.js';
import { useVisualViewportInset } from './useVisualViewportInset.js';

/**
 * PA-282 (ported from IQB `AnnotationsPanel.tsx` and aligned with `NoteOutlinePanel.tsx`):
 * Annotations inspector panel rendered either:
 * - `variant="docked"` inside `NotesRightDock` (standalone or tabbed alongside Outline & Backlinks), or
 * - `variant="sheet"` as a phone bottom sheet matching `NoteOutlinePanel`.
 */

const FILTER_OPTIONS: Array<{ key: AnnotationFilterKind; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'callout', label: 'Callouts' },
  { key: 'remark', label: 'Remarks' },
  { key: 'highlight', label: 'Highlights' },
  { key: 'ink', label: 'Ink' },
];

export interface AnnotationsPanelProps {
  variant: 'docked' | 'sheet';
  /** When docked inside a tabbed right-side dock, omit the redundant top title. */
  inTabbedDock?: boolean;
  annotations: readonly NoteAnnotation[];
  resolved: readonly ResolvedAnnotationEntry[];
  orphaned: readonly NoteAnnotation[];
  annotationsVisible: boolean;
  sidecarState: NoteAnnotationSidecarState;
  sidecarError?: string | null;
  error?: string | null;
  loading?: boolean;
  busy?: boolean;
  /** Currently selected orphaned annotation waiting for a new text selection to re-attach. */
  reattachingAnnotation?: NoteAnnotation | null;
  /** Initial filter override (useful for deterministic SSR tests). */
  initialFilter?: AnnotationFilterKind;
  /** Initial search query override (useful for deterministic SSR tests). */
  initialSearchQuery?: string;
  onToggleAnnotationsVisible: () => void;
  onFocusAnnotation: (annotation: NoteAnnotation) => void;
  onEditAnnotation: (annotation: NoteAnnotation) => void;
  onDeleteAnnotation: (annotation: NoteAnnotation) => void;
  onStartReattach: (annotation: NoteAnnotation) => void;
  onCancelReattach?: () => void;
  onDismissError?: () => void;
  onClose: () => void;
}

export function AnnotationsPanel({
  variant,
  inTabbedDock = false,
  annotations,
  resolved,
  orphaned,
  annotationsVisible,
  sidecarState,
  sidecarError = null,
  error = null,
  loading = false,
  busy = false,
  reattachingAnnotation = null,
  initialFilter = 'all',
  initialSearchQuery = '',
  onToggleAnnotationsVisible,
  onFocusAnnotation,
  onEditAnnotation,
  onDeleteAnnotation,
  onStartReattach,
  onCancelReattach,
  onDismissError,
  onClose,
}: AnnotationsPanelProps): JSX.Element {
  useVisualViewportInset(variant === 'sheet');
  const [filterKind, setFilterKind] = useState<AnnotationFilterKind>(initialFilter);
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  const [orphanedExpanded, setOrphanedExpanded] = useState(true);

  useEffect(() => {
    if (variant !== 'sheet') return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [variant, onClose]);

  const liveAnnotations = useMemo(
    () => annotations.filter((a) => a.deleted !== true),
    [annotations],
  );

  const orphanedIds = useMemo(() => new Set(orphaned.map((a) => a.id)), [orphaned]);

  const orderedAnchored = useMemo(() => {
    const anchored =
      resolved.length > 0 || orphaned.length > 0
        ? orderResolvedForPanel(resolved, liveAnnotations, orphanedIds)
        : orderResolvedForPanel([], liveAnnotations, orphanedIds);
    return anchored.filter((ann) => matchesAnnotationFilter(ann, filterKind, searchQuery));
  }, [resolved, orphaned.length, orphanedIds, liveAnnotations, filterKind, searchQuery]);

  const filteredOrphaned = useMemo(
    () => orphaned.filter((ann) => matchesAnnotationFilter(ann, filterKind, searchQuery)),
    [orphaned, filterKind, searchQuery],
  );

  const counts = useMemo(() => {
    const c = { all: liveAnnotations.length, callout: 0, remark: 0, highlight: 0, ink: 0 };
    for (const a of liveAnnotations) {
      if (a.kind === 'callout') c.callout++;
      else if (a.kind === 'remark') c.remark++;
      else if (a.kind === 'highlight') c.highlight++;
      else if (a.kind === 'ink') c.ink++;
    }
    return c;
  }, [liveAnnotations]);

  const isInvalid = sidecarState === 'invalid';
  const mutationsDisabled = busy || isInvalid;

  const renderBody = (): JSX.Element => (
    <div className="pa-ann-panel-body">
      {isInvalid && (
        <div
          className="pa-ann-invalid-banner"
          role="alert"
          data-testid="pa-ann-invalid-banner"
        >
          <Icon name="alert-triangle" size={14} />
          <div className="pa-ann-invalid-banner-text">
            <strong>Annotations file can&apos;t be read; not modified.</strong>
            {sidecarError && <span>{sidecarError}</span>}
          </div>
        </div>
      )}

      {error && (
        <div className="pa-ann-error-banner" role="alert" data-testid="pa-ann-error-banner">
          <span>{error}</span>
          {onDismissError && (
            <button
              type="button"
              className="pa-ann-icon-btn"
              aria-label="Dismiss error"
              onClick={onDismissError}
            >
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      )}

      {reattachingAnnotation && (
        <div className="pa-ann-reattach-banner" role="status" data-testid="pa-ann-reattach-banner">
          <span>Select text in the note to re-attach this annotation.</span>
          {onCancelReattach && (
            <button type="button" className="pa-ann-link-btn" onClick={onCancelReattach}>
              Cancel
            </button>
          )}
        </div>
      )}

      {!annotationsVisible && (
        <div className="pa-ann-hidden-banner" role="status">
          <span>Highlights are hidden on this note.</span>
          <button
            type="button"
            className="pa-ann-link-btn"
            onClick={onToggleAnnotationsVisible}
          >
            Show
          </button>
        </div>
      )}

      <div className="pa-ann-filter-chips" role="tablist" aria-label="Filter annotations">
        {FILTER_OPTIONS.map((opt) => (
          <button
            key={opt.key}
            type="button"
            role="tab"
            aria-selected={filterKind === opt.key}
            className={`pa-ann-filter-chip${filterKind === opt.key ? ' active' : ''}`}
            onClick={() => setFilterKind(opt.key)}
          >
            <span>{opt.label}</span>
            <span className="pa-ann-filter-count">{counts[opt.key]}</span>
          </button>
        ))}
      </div>

      <div className="pa-ann-panel-search">
        <Icon name="search" size={13} className="pa-ann-search-icon" />
        <input
          type="search"
          className="pa-ann-input pa-ann-search-input"
          aria-label="Search annotations"
          placeholder="Search quotes or notes…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        {searchQuery && (
          <button
            type="button"
            className="pa-ann-search-clear"
            aria-label="Clear search"
            onClick={() => setSearchQuery('')}
          >
            <Icon name="close" size={13} />
          </button>
        )}
      </div>

      <div className="pa-ann-panel-list">
        {loading && liveAnnotations.length === 0 && (
          <div className="pa-ann-empty">Loading annotations…</div>
        )}

        {!loading && !isInvalid && liveAnnotations.length === 0 && (
          <div className="pa-ann-empty">
            Select any text in Read mode to add a highlight, remark, callout, or sketch, or open Ink tools.
          </div>
        )}

        {!loading &&
          liveAnnotations.length > 0 &&
          orderedAnchored.length === 0 &&
          filteredOrphaned.length === 0 && (
            <div className="pa-ann-empty">No annotations match this filter.</div>
          )}

        {orderedAnchored.map((ann) => (
          <div
            key={ann.id}
            className="pa-ann-card"
            data-ann-card-id={ann.id}
            style={{ borderLeftColor: ANNOTATION_COLOR_META[ann.color].dot }}
          >
            <button
              type="button"
              className="pa-ann-card-main"
              onClick={() => onFocusAnnotation(ann)}
            >
              <div className="pa-ann-card-top">
                <span className={`pa-ann-badge pa-ann-kind-badge kind-${ann.kind}`}>
                  {formatAnnotationKindLabel(ann)}
                </span>
                {ann.source === 'ask_ai' && (
                  <span className="pa-ann-ai-badge">
                    <Icon name="sparkles" size={10} />
                    <span>Ask AI</span>
                  </span>
                )}
                {ann.source === 'agent' && (
                  <span className="pa-ann-ai-badge">
                    <Icon name="agents" size={10} />
                    <span>Agent</span>
                  </span>
                )}
                {ann.matchAll && (
                  <span className="pa-ann-badge pa-ann-match-badge">Match all</span>
                )}
              </div>
              {ann.title && <div className="pa-ann-card-title">{ann.title}</div>}
              {ann.quote.exact ? (
                <div className="pa-ann-card-quote">“{formatExcerpt(ann.quote.exact, 95)}”</div>
              ) : ann.kind === 'ink' && ann.inkData ? (
                <div className="pa-ann-card-quote">
                  {ann.inkData.strokes.length}{' '}
                  {ann.inkData.strokes.length === 1 ? 'stroke' : 'strokes'}
                  {ann.targetRef ? ` · ${formatExcerpt(ann.targetRef, 56)}` : ''}
                </div>
              ) : null}
              {ann.kind === 'ink' && ann.inkData && ann.inkData.strokes.length > 0 && (
                <div className="pa-ann-card-ink-thumb" aria-hidden="true">
                  <svg
                    viewBox="0 0 1 1"
                    preserveAspectRatio="none"
                    style={{ width: '100%', height: 42 }}
                  >
                    {ann.inkData.strokes.slice(0, 30).map((st) => {
                      const d = buildInkStrokeSvgPath(
                        st,
                        ann.inkData!.refWidth,
                        ann.inkData!.refHeight,
                        'normalized',
                      );
                      return d ? (
                        <path
                          key={st.id}
                          d={d}
                          fill={st.color}
                          fillOpacity={st.opacity}
                        />
                      ) : null;
                    })}
                  </svg>
                </div>
              )}
              {ann.body && (
                <div className="pa-ann-card-body">{formatExcerpt(ann.body, 140)}</div>
              )}
            </button>
            <div className="pa-ann-card-actions">
              <button
                type="button"
                className="pa-ann-icon-btn"
                aria-label="Edit annotation"
                title="Edit"
                disabled={mutationsDisabled}
                onClick={() => onEditAnnotation(ann)}
              >
                <Icon name="edit" size={13} />
              </button>
              <button
                type="button"
                className="pa-ann-icon-btn danger"
                aria-label="Delete annotation"
                title="Delete"
                disabled={mutationsDisabled}
                onClick={() => onDeleteAnnotation(ann)}
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          </div>
        ))}

        {filteredOrphaned.length > 0 && (
          <div
            className="pa-ann-unanchored-bucket"
            data-testid="pa-ann-unanchored-bucket"
          >
            <button
              type="button"
              className="pa-ann-unanchored-toggle"
              aria-expanded={orphanedExpanded}
              onClick={() => setOrphanedExpanded((v) => !v)}
            >
              <Icon name={orphanedExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
              <Icon name="alert-triangle" size={13} />
              <span>Unanchored (note edited)</span>
              <span className="pa-ann-filter-count">{filteredOrphaned.length}</span>
            </button>

            {orphanedExpanded && (
              <div className="pa-ann-unanchored-list">
                {filteredOrphaned.map((ann) => {
                  const isReattaching = reattachingAnnotation?.id === ann.id;
                  return (
                    <div
                      key={ann.id}
                      className={`pa-ann-card is-unanchored${isReattaching ? ' is-reattaching' : ''}`}
                      data-ann-unanchored-id={ann.id}
                      style={{ borderLeftColor: ANNOTATION_COLOR_META[ann.color].dot }}
                    >
                      <div className="pa-ann-card-main">
                        <div className="pa-ann-card-top">
                          <span className={`pa-ann-badge pa-ann-kind-badge kind-${ann.kind}`}>
                            {formatAnnotationKindLabel(ann)}
                          </span>
                          {ann.source === 'ask_ai' && (
                            <span className="pa-ann-ai-badge">
                              <Icon name="sparkles" size={10} />
                              <span>Ask AI</span>
                            </span>
                          )}
                        </div>
                        {ann.title && <div className="pa-ann-card-title">{ann.title}</div>}
                        {ann.quote.exact ? (
                          <div className="pa-ann-card-quote">
                            “{formatExcerpt(ann.quote.exact, 95)}”
                          </div>
                        ) : ann.kind === 'ink' && ann.targetRef ? (
                          <div className="pa-ann-card-quote">
                            {formatExcerpt(ann.targetRef, 64)}
                          </div>
                        ) : null}
                        {ann.body && (
                          <div className="pa-ann-card-body">{formatExcerpt(ann.body, 140)}</div>
                        )}
                        {ann.anchorType === 'text' && (
                          <div className="pa-ann-unanchored-actions">
                            <button
                              type="button"
                              className={`pa-ann-reattach-btn${isReattaching ? ' active' : ''}`}
                              disabled={mutationsDisabled}
                              onClick={() =>
                                isReattaching && onCancelReattach
                                  ? onCancelReattach()
                                  : onStartReattach(ann)
                              }
                            >
                              <Icon name="link" size={12} />
                              <span>{isReattaching ? 'Selecting…' : 'Re-attach'}</span>
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="pa-ann-card-actions">
                        <button
                          type="button"
                          className="pa-ann-icon-btn"
                          aria-label="Edit unanchored annotation"
                          title="Edit"
                          disabled={mutationsDisabled}
                          onClick={() => onEditAnnotation(ann)}
                        >
                          <Icon name="edit" size={13} />
                        </button>
                        <button
                          type="button"
                          className="pa-ann-icon-btn danger"
                          aria-label="Delete unanchored annotation"
                          title="Delete"
                          disabled={mutationsDisabled}
                          onClick={() => onDeleteAnnotation(ann)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const headerControls = (
    <div className="notes-outline-actions">
      <button
        type="button"
        className={`notes-outline-icon-btn${annotationsVisible ? ' active' : ''}`}
        onClick={onToggleAnnotationsVisible}
        aria-pressed={!annotationsVisible}
        aria-label={annotationsVisible ? 'Hide annotations in note' : 'Show annotations in note'}
        title={annotationsVisible ? 'Hide annotations in note' : 'Show annotations in note'}
      >
        <Icon name={annotationsVisible ? 'eye' : 'eye-off'} size={14} />
      </button>
      <button
        type="button"
        className="notes-outline-icon-btn"
        onClick={onClose}
        aria-label="Close annotations panel"
        title="Close annotations"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );

  if (variant === 'sheet') {
    return (
      <div className="notes-outline-sheet-wrap" data-annotation-ui="true">
        <div
          className="notes-outline-sheet-backdrop"
          role="presentation"
          onClick={onClose}
        />
        <div
          className="notes-outline-sheet pa-ann-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Note annotations"
          data-testid="pa-ann-sheet"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="notes-outline-header">
            <div className="notes-outline-title">
              <Icon name="highlighter" size={14} />
              <strong>Annotations</strong>
              <span className="project-count">{liveAnnotations.length}</span>
            </div>
            {headerControls}
          </div>
          {renderBody()}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`pa-ann-panel notes-outline-panel notes-outline-docked${inTabbedDock ? ' in-tabbed-dock' : ''}`}
      role="region"
      aria-label="Note annotations"
      data-testid="pa-ann-docked"
      data-annotation-ui="true"
    >
      <div className="notes-outline-header">
        <div className="notes-outline-title">
          {!inTabbedDock ? (
            <>
              <Icon name="highlighter" size={14} />
              <strong>Annotations</strong>
              <span className="project-count">{liveAnnotations.length}</span>
            </>
          ) : (
            <span className="notes-outline-subtitle">
              {liveAnnotations.length} {liveAnnotations.length === 1 ? 'annotation' : 'annotations'}
            </span>
          )}
        </div>
        {headerControls}
      </div>
      {renderBody()}
    </div>
  );
}
