import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import {
  isChunkLoadError,
  reportClientError,
  tryAutoReloadForChunkError,
} from './api/client-errors.js';

/**
 * Wraps `React.lazy(...)` so stale hashed chunks (left open across a server or
 * Hub rebuild/restart) are reported and trigger a single loop-guarded reload
 * instead of unmounting the React tree into a blank page.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
  label: string,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await loader();
    } catch (err) {
      if (isChunkLoadError(err)) {
        const message = err instanceof Error ? err.message : String(err);
        reportClientError({
          kind: 'chunk_load_error',
          message: message || `Failed to load chunk (${label})`,
          name: err instanceof Error ? err.name : null,
          stack: err instanceof Error ? err.stack ?? null : null,
          boundary: `lazy:${label}`,
        });
        if (tryAutoReloadForChunkError()) {
          // Keep Suspense showing its spinner while the browser reloads.
          return await new Promise<{ default: T }>(() => {});
        }
      }
      throw err;
    }
  });
}
