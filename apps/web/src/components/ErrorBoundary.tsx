import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isChunkLoadError, reportClientError } from '../api/client-errors.js';

export interface ErrorBoundaryProps {
  /** Identifies which shell/tab/route caught the crash in backend error logs. */
  boundary: string;
  /** Changing this key resets a previously caught error (e.g. route or tab id). */
  resetKey?: string;
  /** `'page'` fills the viewport (root/phone); `'inline'` fits inside a desktop pane. */
  variant?: 'page' | 'inline';
  /** Optional navigation recovery button (e.g. "Close tab" or "Home"). */
  onBack?: () => void;
  backLabel?: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
  componentStack: string | null;
  lastResetKey: string | undefined;
}

/**
 * Resilient React error boundary preventing an uncaught render or lazy-chunk
 * error from unmounting the React tree into a blank white page.
 *
 * Uses inline fallback styles in addition to class names so the recovery UI
 * stays readable even if stylesheet state is disrupted.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  override state: State = {
    error: null,
    componentStack: null,
    lastResetKey: this.props.resetKey,
  };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: State,
  ): Partial<State> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { error: null, componentStack: null, lastResetKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = info.componentStack ?? null;
    this.setState({ componentStack });
    reportClientError({
      kind: isChunkLoadError(error) ? 'chunk_load_error' : 'react_error',
      message: error.message || error.name || 'Unexpected React render error',
      name: error.name || 'Error',
      stack: error.stack ?? null,
      componentStack,
      boundary: this.props.boundary,
    });
  }

  private readonly handleRetry = (): void => {
    this.setState({ error: null, componentStack: null });
  };

  private readonly handleReload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;

    const chunkError = isChunkLoadError(error);
    const isPage = (this.props.variant ?? 'inline') === 'page';
    const message = error.message || 'An unexpected error occurred while rendering this view.';

    return (
      <div
        className={`client-error-boundary client-error-boundary-${isPage ? 'page' : 'inline'}`}
        role="alert"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          minHeight: isPage ? '100dvh' : '240px',
          height: isPage ? undefined : '100%',
          boxSizing: 'border-box',
          background: 'var(--bg, #ffffff)',
          color: 'var(--text, #111827)',
        }}
      >
        <div
          className="client-error-card"
          style={{
            maxWidth: '540px',
            width: '100%',
            border: '1px solid var(--border, #e5e7eb)',
            borderRadius: '12px',
            padding: '20px',
            background: 'var(--surface, #f9fafb)',
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.06)',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '17px', fontWeight: 650 }}>
            {chunkError ? 'App update detected — reload needed' : 'This view crashed'}
          </h2>
          <p style={{ margin: '0 0 12px', fontSize: '13.5px', color: 'var(--text-dim, #4b5563)' }}>
            {chunkError
              ? 'PocketAgent was updated on the server while this tab was open. Reloading will fetch the latest bundle.'
              : 'The crash details have been logged for review so we can diagnose it.'}
          </p>
          <div
            style={{
              margin: '0 0 14px',
              padding: '10px 12px',
              borderRadius: '8px',
              background: 'var(--bg, #ffffff)',
              border: '1px solid var(--border, #e5e7eb)',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '12px',
              wordBreak: 'break-word',
            }}
          >
            <strong>{error.name || 'Error'}:</strong> {message}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
            <button
              type="button"
              className="primary"
              onClick={this.handleReload}
              style={{ cursor: 'pointer' }}
            >
              Reload page
            </button>
            {!chunkError && (
              <button type="button" onClick={this.handleRetry} style={{ cursor: 'pointer' }}>
                Try again
              </button>
            )}
            {this.props.onBack && (
              <button type="button" onClick={this.props.onBack} style={{ cursor: 'pointer' }}>
                {this.props.backLabel ?? 'Back'}
              </button>
            )}
          </div>

          {(error.stack || componentStack) && (
            <details style={{ fontSize: '12px', color: 'var(--text-dim, #4b5563)' }}>
              <summary style={{ cursor: 'pointer', userSelect: 'none' }}>Technical details</summary>
              <pre
                style={{
                  marginTop: '8px',
                  padding: '10px',
                  maxHeight: '220px',
                  overflow: 'auto',
                  borderRadius: '8px',
                  background: 'var(--bg, #ffffff)',
                  border: '1px solid var(--border, #e5e7eb)',
                  fontSize: '11px',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {[
                  `Boundary: ${this.props.boundary}`,
                  error.stack ? `\nStack:\n${error.stack}` : '',
                  componentStack ? `\nComponent stack:${componentStack}` : '',
                ]
                  .filter(Boolean)
                  .join('\n')}
              </pre>
            </details>
          )}
        </div>
      </div>
    );
  }
}
