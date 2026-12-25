import { useEffect, useRef } from 'react';
import type { NoteVaultEvent } from '@pocketagent/protocol';
import { ApiError, type ApiClient } from '../api/client.js';
import { nativeBridge } from '../native-bridge.js';

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000] as const;

export interface UseVaultEventsOptions {
  api: ApiClient;
  vaultId: string;
  onEvent: (event: NoteVaultEvent) => void;
  /** Called when the stream reconnects after an earlier disconnect, so missed changes can be synced. */
  onReconnect?: () => void;
  onApiError?: (error: unknown) => void;
}

/**
 * PA-189 (Notes 2): Subscribes to `GET /api/notes/vaults/:id/events` with
 * automatic exponential-backoff reconnection and wake-up on `online` /
 * `visibilitychange`.
 */
export function useVaultEvents({
  api,
  vaultId,
  onEvent,
  onReconnect,
  onApiError,
}: UseVaultEventsOptions): void {
  const onEventRef = useRef(onEvent);
  const onReconnectRef = useRef(onReconnect);
  const onApiErrorRef = useRef(onApiError);
  onEventRef.current = onEvent;
  onReconnectRef.current = onReconnect;
  onApiErrorRef.current = onApiError;

  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let connectCount = 0;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRetry = (): void => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleReconnect = (): void => {
      if (disposed) return;
      clearRetry();
      const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 10_000;
      attempt++;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (disposed) return;
      clearRetry();
      controller?.abort();
      const ac = new AbortController();
      controller = ac;

      try {
        await api.subscribeVaultEvents(
          vaultId,
          (event) => {
            if (disposed || ac.signal.aborted) return;
            if (event.type === 'connected') {
              attempt = 0;
              connectCount++;
              if (connectCount > 1) {
                onReconnectRef.current?.();
              }
            }
            onEventRef.current(event);
          },
          ac.signal,
        );
        // Clean EOF (e.g. server restart or proxy idle close): reconnect.
        if (!disposed && !ac.signal.aborted) {
          scheduleReconnect();
        }
      } catch (err) {
        if (disposed || ac.signal.aborted) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          onApiErrorRef.current?.(err);
          return;
        }
        scheduleReconnect();
      }
    };

    const wakeUp = (): void => {
      if (disposed) return;
      if (retryTimer !== null) {
        attempt = 0;
        void connect();
      }
    };

    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        wakeUp();
      }
    };

    // PA-350: On native iOS/iPadOS network path recovery/switch, reset backoff
    // and abort any stale SSE read immediately instead of waiting for TCP timeout.
    const unsubNetworkChange = nativeBridge.onNetworkChange((detail) => {
      if (disposed || !detail.online) return;
      attempt = 0;
      clearRetry();
      controller?.abort();
      void connect();
    });

    window.addEventListener('online', wakeUp);
    document.addEventListener('visibilitychange', onVisibility);
    void connect();

    return () => {
      disposed = true;
      unsubNetworkChange();
      clearRetry();
      controller?.abort();
      window.removeEventListener('online', wakeUp);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [api, vaultId]);
}
