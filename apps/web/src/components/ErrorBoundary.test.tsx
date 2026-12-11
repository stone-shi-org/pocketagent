import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { isChunkLoadError } from '../api/client-errors.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { ClientErrorsSection } from './ClientErrorsSection.js';

describe('isChunkLoadError', () => {
  it('recognizes Chrome, Safari, Firefox, and Vite dynamic import / preload failures', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/a.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(new Error('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of null'))).toBe(false);
  });
});

describe('ErrorBoundary', () => {
  it('renders children when healthy and resets error state when resetKey changes', () => {
    const html = renderToStaticMarkup(
      <ErrorBoundary boundary="test-pane" resetKey="tab-1" variant="inline">
        <div>Healthy view</div>
      </ErrorBoundary>,
    );
    expect(html).toContain('Healthy view');

    const derived = ErrorBoundary.getDerivedStateFromError(new Error('Boom during render'));
    expect(derived.error?.message).toBe('Boom during render');

    const boundary = new ErrorBoundary({
      boundary: 'test-pane',
      resetKey: 'tab-1',
      children: null,
    });
    boundary.state = {
      error: new Error('Boom during render'),
      componentStack: '\n    at BrokenView',
      lastResetKey: 'tab-1',
    };

    const sameKey = ErrorBoundary.getDerivedStateFromProps(
      { boundary: 'test-pane', resetKey: 'tab-1', children: null },
      boundary.state,
    );
    expect(sameKey).toBeNull();

    const changedKey = ErrorBoundary.getDerivedStateFromProps(
      { boundary: 'test-pane', resetKey: 'tab-2', children: null },
      boundary.state,
    );
    expect(changedKey).toEqual({
      error: null,
      componentStack: null,
      lastResetKey: 'tab-2',
    });
  });

  it('renders fallback UI instead of blanking out when in error state', () => {
    const boundary = new ErrorBoundary({
      boundary: 'desktop-tab:settings',
      variant: 'inline',
      onBack: () => undefined,
      backLabel: 'Close tab',
      children: null,
    });
    boundary.state = {
      error: new TypeError('Importing a module script failed.'),
      componentStack: '\n    at SettingsPage',
      lastResetKey: undefined,
    };
    const html = renderToStaticMarkup(boundary.render());
    expect(html).toContain('App update detected');
    expect(html).toContain('Reload page');
    expect(html).toContain('Close tab');
    expect(html).toContain('Importing a module script failed.');
  });
});

describe('ClientErrorsSection', () => {
  it('renders initial shell cleanly', () => {
    const html = renderToStaticMarkup(
      <ClientErrorsSection onApiError={() => undefined} scope="hub" />,
    );
    expect(html).toContain('All devices');
    expect(html).toContain('Export JSONL');
    expect(html).toContain('Loading…');
  });
});
