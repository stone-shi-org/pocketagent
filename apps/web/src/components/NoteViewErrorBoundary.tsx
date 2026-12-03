import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * PA-203 (Notes v2 Foundation): Per-view React error boundary.
 *
 * Wraps every custom note view and every custom fenced-block view so a parse
 * failure or runtime exception in one view or block never crashes the page —
 * it falls back to plain Markdown (or raw text) with a concise notice.
 */

export interface NoteViewErrorBoundaryProps {
  viewLabel: string;
  /** Changing this key (e.g. path + content version) resets a previously caught error. */
  resetKey: string;
  /** Pre-sanitized HTML from `renderMarkdown(...)` to display on fallback. */
  fallbackMarkdownHtml?: string;
  /** Plain raw fallback when no Markdown HTML is available (e.g. non-Markdown file). */
  fallbackRaw?: string;
  compact?: boolean;
  onShowSource?: () => void;
  onError?: (error: Error, info: ErrorInfo) => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
  lastResetKey: string;
}

export class NoteViewErrorBoundary extends Component<NoteViewErrorBoundaryProps, State> {
  override state: State = { error: null, lastResetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: NoteViewErrorBoundaryProps,
    state: State,
  ): Partial<State> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { error: null, lastResetKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  override render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    const { viewLabel, fallbackMarkdownHtml, fallbackRaw, compact, onShowSource } = this.props;
    const message = this.state.error.message || 'Unexpected render error.';

    return (
      <div
        className={`notes-view-fallback${compact ? ' compact' : ''}`}
        data-view-fallback="true"
        role="region"
        aria-label={`${viewLabel} fallback`}
      >
        <div className="notes-view-fallback-notice" role="status">
          <span>
            <strong>{viewLabel}</strong> could not be rendered ({message}); showing Markdown instead.
          </span>
          {onShowSource && (
            <button type="button" className="notes-btn small" onClick={onShowSource}>
              Source
            </button>
          )}
        </div>
        {fallbackMarkdownHtml !== undefined ? (
          <div
            className="notes-reader answer"
            dangerouslySetInnerHTML={{ __html: fallbackMarkdownHtml }}
          />
        ) : fallbackRaw !== undefined ? (
          <pre className="notes-format-refuse-raw">
            <code>{fallbackRaw}</code>
          </pre>
        ) : null}
      </div>
    );
  }
}
