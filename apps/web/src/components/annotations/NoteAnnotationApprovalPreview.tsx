import type { NoteAnnotationColor } from '@pocketagent/protocol';
import { ANNOTATION_COLOR_META, CALLOUT_STYLE_META } from './helpers.js';

export interface NoteAnnotationPreviewData {
  vaultName?: string;
  path?: string;
  kind: string;
  calloutStyle: string | null;
  displayMode: string | null;
  color: NoteAnnotationColor;
  matchAll: boolean;
  title: string | null;
  body: string;
  quote: string;
  headingAnchor: string | null;
  headingLabel: string | null;
}

const VALID_COLORS = new Set<string>(['yellow', 'green', 'blue', 'pink', 'purple']);

/**
 * PA-284: Extracts structured annotation preview fields from a
 * `create_note_annotation` tool input (preferring server-verified
 * `_annotationPreview`, falling back to raw tool args).
 */
export function annotationPreviewFromToolInput(
  toolName: string,
  input: Record<string, unknown>,
): NoteAnnotationPreviewData | null {
  if (toolName !== 'create_note_annotation') return null;
  const raw =
    input._annotationPreview && typeof input._annotationPreview === 'object' && !Array.isArray(input._annotationPreview)
      ? (input._annotationPreview as Record<string, unknown>)
      : input;
  const kind = typeof raw.kind === 'string' && raw.kind ? raw.kind : 'annotation';
  const calloutStyle = typeof raw.calloutStyle === 'string' && raw.calloutStyle ? raw.calloutStyle : null;
  const displayMode = typeof raw.displayMode === 'string' && raw.displayMode ? raw.displayMode : null;
  const rawColor = typeof raw.color === 'string' && VALID_COLORS.has(raw.color) ? raw.color : kind === 'callout' ? 'blue' : 'yellow';
  const color = rawColor as NoteAnnotationColor;
  const matchAll = raw.matchAll === true;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null;
  const body = typeof raw.body === 'string' ? raw.body : '';
  const quote = typeof raw.quote === 'string' ? raw.quote : '';
  const path = typeof raw.path === 'string' && raw.path ? raw.path : undefined;
  const vaultName = typeof raw.vaultName === 'string' && raw.vaultName ? raw.vaultName : undefined;
  const headingAnchor = typeof raw.headingAnchor === 'string' && raw.headingAnchor ? raw.headingAnchor : null;
  const headingLabel = typeof raw.headingLabel === 'string' && raw.headingLabel ? raw.headingLabel : null;

  return {
    vaultName,
    path,
    kind,
    calloutStyle,
    displayMode,
    color,
    matchAll,
    title,
    body,
    quote,
    headingAnchor,
    headingLabel,
  };
}

export function NoteAnnotationApprovalPreview({
  preview,
}: {
  preview: NoteAnnotationPreviewData;
}): JSX.Element {
  const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : '');
  const styleLabel =
    preview.calloutStyle && preview.calloutStyle in CALLOUT_STYLE_META
      ? CALLOUT_STYLE_META[preview.calloutStyle as keyof typeof CALLOUT_STYLE_META].label
      : preview.calloutStyle
        ? cap(preview.calloutStyle)
        : null;
  const kindBadge =
    preview.kind === 'callout' && styleLabel ? `${styleLabel} Callout` : cap(preview.kind);
  const dot = ANNOTATION_COLOR_META[preview.color]?.dot ?? '#eab308';
  const headingDisplay = preview.headingLabel || (preview.headingAnchor ? `#${preview.headingAnchor}` : null);

  return (
    <div className="pa-ann-approval-preview" data-testid="note-annotation-approval-preview">
      <div className="pa-ann-approval-meta">
        <span className="pa-ann-approval-dot" style={{ background: dot }} aria-hidden="true" />
        <span className="pa-ann-approval-kind">{kindBadge}</span>
        {preview.kind === 'callout' && preview.displayMode === 'inline' && (
          <span className="pa-ann-approval-tag">Inline</span>
        )}
        {preview.matchAll && <span className="pa-ann-approval-tag">Match all</span>}
        {(preview.path || headingDisplay) && (
          <span className="pa-ann-approval-loc">
            {preview.path}
            {headingDisplay ? ` · ${headingDisplay}` : ''}
          </span>
        )}
      </div>
      {preview.quote && (
        <blockquote className="pa-ann-approval-quote" style={{ borderLeftColor: dot }}>
          “{preview.quote.length > 260 ? `${preview.quote.slice(0, 259)}…` : preview.quote}”
        </blockquote>
      )}
      {preview.title && <div className="pa-ann-approval-title">{preview.title}</div>}
      {preview.body && (
        <div className="pa-ann-approval-body">
          {preview.body.length > 500 ? `${preview.body.slice(0, 499)}…` : preview.body}
        </div>
      )}
    </div>
  );
}
