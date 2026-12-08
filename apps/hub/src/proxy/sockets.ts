export interface DestroyableHandle {
  destroy(): void;
}

/**
 * Live spliced connections (and in-flight dials), indexed by host id and
 * optionally by Hub browser login session id (PA-238).
 *
 * This is the **only** per-connection state the Hub keeps, and it is
 * deliberately destroyable handles and nothing else — no buffer, no counter of
 * bytes, no last-frame timestamp. Anything richer would be a foothold for
 * exactly the inspection the dumb-pipe constraint forbids, and there is no
 * feature here that wants it.
 *
 * It exists because both "removing/disabling a host stops all proxying to it
 * immediately" and "Hub logout, per-session revocation, or idle/absolute
 * session expiry immediately closes open `/h/<id>/code/*` WebSockets" cannot
 * be satisfied by the DB alone: a spliced WebSocket outlives the request that
 * created it.
 */
export class SocketRegistry {
  private readonly byHost = new Map<string, Set<DestroyableHandle>>();
  private readonly bySession = new Map<string, Set<DestroyableHandle>>();
  private readonly handleMeta = new Map<
    DestroyableHandle,
    { readonly hostId: string; readonly sessionId?: string }
  >();

  /** Track one or more destroyable handles for one proxied host connection. Returns a detach fn. */
  track(hostId: string, ...handles: DestroyableHandle[]): () => void {
    return this.trackInternal(hostId, undefined, handles);
  }

  /**
   * PA-238: track one or more destroyable handles under BOTH `hostId` and
   * `sessionId` so either host removal/disabling or browser-session logout /
   * revocation / expiry tears them down immediately without disturbing sibling
   * sessions or sibling hosts.
   */
  trackForSession(hostId: string, sessionId: string, ...handles: DestroyableHandle[]): () => void {
    return this.trackInternal(hostId, sessionId, handles);
  }

  private trackInternal(
    hostId: string,
    sessionId: string | undefined,
    handles: DestroyableHandle[],
  ): () => void {
    let hostSet = this.byHost.get(hostId);
    if (hostSet === undefined) {
      hostSet = new Set();
      this.byHost.set(hostId, hostSet);
    }
    let sessionSet: Set<DestroyableHandle> | undefined;
    if (sessionId !== undefined) {
      sessionSet = this.bySession.get(sessionId);
      if (sessionSet === undefined) {
        sessionSet = new Set();
        this.bySession.set(sessionId, sessionSet);
      }
    }
    for (const handle of handles) {
      hostSet.add(handle);
      sessionSet?.add(handle);
      this.handleMeta.set(
        handle,
        sessionId === undefined ? { hostId } : { hostId, sessionId },
      );
    }
    return () => {
      for (const handle of handles) {
        this.removeHandle(handle);
      }
    };
  }

  private removeHandle(handle: DestroyableHandle): void {
    const meta = this.handleMeta.get(handle);
    if (meta === undefined) return;
    this.handleMeta.delete(handle);
    const hostSet = this.byHost.get(meta.hostId);
    if (hostSet !== undefined) {
      hostSet.delete(handle);
      if (hostSet.size === 0) this.byHost.delete(meta.hostId);
    }
    if (meta.sessionId !== undefined) {
      const sessionSet = this.bySession.get(meta.sessionId);
      if (sessionSet !== undefined) {
        sessionSet.delete(handle);
        if (sessionSet.size === 0) this.bySession.delete(meta.sessionId);
      }
    }
  }

  countFor(hostId: string): number {
    return this.byHost.get(hostId)?.size ?? 0;
  }

  countForSession(sessionId: string): number {
    return this.bySession.get(sessionId)?.size ?? 0;
  }

  /**
   * Destroy every live connection to one host.
   *
   * `destroy()` rather than a graceful WebSocket close frame, because sending
   * one would mean composing a frame — the Hub does not have, and must not
   * acquire, a frame encoder.
   */
  closeHost(hostId: string): number {
    const set = this.byHost.get(hostId);
    if (set === undefined) return 0;
    const handles = [...set];
    for (const handle of handles) {
      this.removeHandle(handle);
      try {
        handle.destroy();
      } catch {
        // Socket may already be torn down.
      }
    }
    return handles.length;
  }

  /**
   * PA-238: destroy every live session-tracked connection (e.g. `/h/<id>/code/*`
   * WebSockets) owned by one Hub browser login session, without disturbing
   * sibling sessions.
   */
  closeSession(sessionId: string): number {
    const set = this.bySession.get(sessionId);
    if (set === undefined) return 0;
    const handles = [...set];
    for (const handle of handles) {
      this.removeHandle(handle);
      try {
        handle.destroy();
      } catch {
        // Socket may already be torn down.
      }
    }
    return handles.length;
  }

  closeAllSessions(): void {
    for (const sessionId of [...this.bySession.keys()]) this.closeSession(sessionId);
  }

  closeAll(): void {
    for (const hostId of [...this.byHost.keys()]) this.closeHost(hostId);
  }
}
